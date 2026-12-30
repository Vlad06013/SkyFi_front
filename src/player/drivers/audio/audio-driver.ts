import { watch } from 'vue';
import { isServerUnreachableError } from '@/api/http';
import { bufferAheadSeconds } from '@/lib/buffer-ranges';
import { isLocalPlaybackUrl } from '@/lib/download-files';
import { registerNetActivity } from '@/lib/net-log';
import { afterMediaUnlock, isAutoplayBlocked, markAutoplayBlocked } from '@/player/adapters/media-unlock';
import { snapshotKey } from '@/player/core/transitions';
import { invalidateStream } from '@/lib/stream-url-cache';
import { useOnlineStore } from '@/stores/online';
import { noteExternalTransport, runOwned, runOwnedAsync } from '@/player/adapters/media-keys';
import { isOwnedBlobUrl, releaseOwnedBlob, resolveAudioSource } from '@/player/runtime/source-resolver';
import { armStallWatch, bufferDeadOffline, noteOfflineBufferEnd } from '@/player/drivers/audio/audio-buffer';
import {
  createNextAudio,
  ensureAudio,
  getAudioElement,
  promoteAudio,
  releaseAudio,
} from '@/player/drivers/elements';
import { usePlayerStore } from '@/player/runtime/store';
import { debugLog } from '@/lib/debug-log';
import type { DriverEvent, PlaybackDriver } from '@/player/drivers/types';
import type { AnySnapshot } from '@/types';

/**
 * Аудио-драйвер (src/player/drivers/audio): политика трека — что поставить
 * в элемент, когда играть, когда молчать. Источник получает готовым от
 * резолвера (runtime/source-resolver): локальный файл, кеш или get-url —
 * драйверу всё равно, он играет то, что дали. Смена трека бесшовная:
 * текущий элемент играет, пока свежий (WebView не отпускает декодер
 * старым) буферизует новый источник; обмен — пауза старого и старт
 * нового одним стеком по canplay. В фоне буферизующийся элемент
 * кикается muted-play — иначе WebView откладывает его загрузку до
 * разворота и автопереход встаёт. Здесь слушатели элемента,
 * автоплей-гейты, снятие потока при подмене клипом и офлайн-глушение.
 * Звучит только активное устройство; пульт синхронизирует UI и молчит.
 */

/** Ключ трека, для которого уже поднят поток — сравнение по snapshotKey,
 *  а не по идентичности объекта (каждый ответ сервера создаёт новый). */
let loadedKey: string | null = null;
/** Ключ трека, чей поток реально стоит в элементе (loadedKey — лишь бронь до ответа). */
let appliedKey: string | null = null;
/** Летящий запрос: следующий запуск его отменяет — при быстром скипе на бэк
 *  уходит только последний запрос, а не вся пролистанная очередь. */
let loadAbort: AbortController | null = null;
/** Локальный файл один раз не открылся — дальше этот трек идёт через поток. */
const localFailed = new Set<string>();

/** Какая попытка play() ещё актуальна: опоздавший отказ не гасит новый прогрев. */
let playAttempt = 0;

/** Трек, для которого уже был один ретрай get-url после error элемента. */
let streamRetriedKey: string | null = null;

/** Позиция старта для ближайшего load(): диспетчер ядра передаёт её явно. */
let pendingStartPosition: number | null = null;

/** Приёмник фактов элемента (DriverEvent): по умолчанию тишина. */
let eventSink: (event: DriverEvent) => void = () => undefined;

/** Подписка диспетчера ядра на факты элемента; повторный вызов сменяет приёмник. */
export function setAudioDriverEvents(sink: (event: DriverEvent) => void): void {
  eventSink = sink;
}

/** Элементы с навешанными слушателями: биндинг одноразовый на элемент. */
const boundElements = new WeakSet<HTMLAudioElement>();

/** Громкость элемента из стора, 0..1. */
function mediaVolume(): number {
  return Math.min(1, Math.max(0, usePlayerStore().volume / 100));
}

/**
 * Бесшовная смена трека: старый элемент играет, пока новый не готов.
 * Клик «следующий» → текущий НЕ трогаем; параллельно создаём свежий
 * <audio> (WebView не отпускает декодер старым элементом), ставим src
 * и ждём canplay. Новый готов → атомарный обмен одним стеком: пауза
 * старого, play() нового. Ссылка упала или смену перебил новый клик —
 * старый просто продолжает играть, неудачная смена ничего не трогает
 * (бывшие утечки mute/0/fade с липкими флагами удалены, баги 37/69/74).
 */
/** Новый элемент, буферизующийся в фоне до обмена. */
let pendingEl: HTMLAudioElement | null = null;

/**
 * Fade-in нового трека: обмен рубит PCM посреди волны, и старт нового
 * на полной громкости щёлкает. Наращиваем от нуля по событию playing.
 * Опаздавший fade безвреден (трек просто позже набирает громкость) —
 * в отличие от fade-out, поэтому тут таймеры допустимы. Драйвер двойной:
 * rAF ведёт кадры на видимой странице, setTimeout — бэкстоп в фоне,
 * где rAF стоит: таймеры душатся до ~1 c, но рамп считается по
 * прошедшему времени и завершается с первого же тика.
 */
const FADE_IN_MS = import.meta.env.VITEST ? 0 : 60;
const pendingFadeIn = new WeakSet<HTMLAudioElement>();
let fadeInEl: HTMLAudioElement | null = null;
let fadeInRaf = 0;
let fadeTimer: number | null = null;

function clearFadeHandles(): void {
  if (fadeInRaf) cancelAnimationFrame(fadeInRaf);
  if (fadeTimer != null) window.clearTimeout(fadeTimer);
  fadeInRaf = 0;
  fadeTimer = null;
}

function cancelFadeIn(): void {
  clearFadeHandles();
  fadeInEl = null;
}

function rampFadeIn(el: HTMLAudioElement): void {
  if (FADE_IN_MS <= 0) {
    el.volume = mediaVolume();
    return;
  }
  cancelFadeIn();
  const t0 = performance.now();
  fadeInEl = el;
  const step = () => {
    if (fadeInEl !== el || getAudioElement() !== el) return;
    clearFadeHandles();
    const k = Math.min(1, (performance.now() - t0) / FADE_IN_MS);
    el.volume = mediaVolume() * k;
    if (k < 1) {
      fadeInRaf = requestAnimationFrame(step);
      fadeTimer = window.setTimeout(step, FADE_IN_MS);
    } else {
      fadeInEl = null;
    }
  };
  fadeInRaf = requestAnimationFrame(step);
  fadeTimer = window.setTimeout(step, FADE_IN_MS);
}

function dropPending(): void {
  const pending = pendingEl;
  if (!pending) return;
  pendingEl = null;
  // Несыгравший элемент: пауза не нужна — снимаем ресурс и выходим из DOM.
  pending.removeAttribute('src');
  pending.load();
  pending.remove();
}

/**
 * Ссылка готова: создаём новый элемент и ждём canplay. Старый звучит.
 */
function prepareSwap(key: string, url: string, startPosition: number, signal: AbortSignal): void {
  const player = usePlayerStore();
  if (signal.aborted) return;
  if (!player.effectiveCurrent || snapshotKey(player.effectiveCurrent) !== key) {
    if (loadedKey === key) loadedKey = null;
    return;
  }
  dropPending();
  const next = createNextAudio(mediaVolume());
  pendingEl = next;
  if (!url.startsWith('blob:')) releaseOwnedBlob();
  if (startPosition > 0.5) {
    // Общая позиция после клипа: seek до старта, loadedmetadata гарантированно
    // позже присвоения src (слушатель вешаем до него).
    next.addEventListener(
      'loadedmetadata',
      () => {
        next.currentTime = startPosition;
      },
      { once: true },
    );
  }
  const cleanup = () => {
    next.removeEventListener('canplay', onReady);
    next.removeEventListener('error', onError);
  };
  const onReady = () => {
    cleanup();
    if (pendingEl !== next) return;
    pendingEl = null;
    swapToCurrent(next, key, startPosition);
  };
  const onError = () => {
    cleanup();
    if (pendingEl !== next) return;
    pendingEl = null;
    releaseAudio(next);
    debugLog('audio', 'pending: ошибка буфера нового трека', { key });
    // Старый играет дальше; протухший поток инвалидируем — следующая
    // попытка пойдёт за свежей ссылкой. Офлайн добирает скачанное.
    const store = usePlayerStore();
    if (store.effectiveCurrent) invalidateStream(store.effectiveCurrent);
    if (loadedKey === key) loadedKey = null;
    if (useOnlineStore().isOnline === false) store.continueOfflineDownloads({ force: true });
  };
  next.addEventListener('canplay', onReady);
  next.addEventListener('error', onError);
  next.src = url;
  // Фон: WebView откладывает загрузку неиграющего элемента до разворота
  // приложения — canplay на pending не придёт, и автопереход встанет
  // (на заблокированном экране шторка уже новый трек, а звука нет).
  // Кикаем muted-play: muted автополитика разрешает без жеста, звука
  // нет (старый играет дальше или уже доиграл), загрузка идёт.
  if (document.hidden && player.isActiveDevice && player.state.is_playing) {
    next.muted = true;
    next.volume = 0;
    void next.play().catch(() => undefined);
  }
}

/**
 * Обмен: новый элемент становится текущим, прежний — пауза и выход.
 * Один стек: пауза старого и старт нового без таймеров; из буфера ОС
 * доиграет ~20–40 мс уже отданного старого — предел платформы. Новый
 * стартует с fade-in громкости (от нуля по playing) — обмен рубит PCM
 * посреди волны, без нарастания слышен щелчок. Фоновый кик уже гонял
 * элемент (muted) с позиции старта: садимся на startPosition,
 * размучиваем и доводим факты звучания (playing на элементе уже было,
 * повторно не придёт). Пауза влетела, пока буферизовался (шторка) —
 * подогретый элемент глушим, стор доведёт свои эффекты.
 */
function swapToCurrent(next: HTMLAudioElement, key: string, startPosition: number): void {
  const player = usePlayerStore();
  if (!player.effectiveCurrent || snapshotKey(player.effectiveCurrent) !== key) {
    releaseAudio(next);
    return;
  }
  if (!next.paused && !(player.isActiveDevice && player.state.is_playing)) {
    releaseAudio(next);
    return;
  }
  const prev = promoteAudio(next);
  appliedKey = key;
  bindAudioEvents(next);
  // Паузу ставит releaseAudio — отпускаем прежний целиком.
  if (prev) releaseAudio(prev);
  // Кик глушил буферизацию в mute. Флаг не должен пережить обмен ни
  // по одной из веток: canplay приходит раньше playing, своп уходит по
  // «паузному» пути — и элемент играет с прогрессом, но в тишине.
  next.muted = false;
  if (next.paused) {
    if (FADE_IN_MS > 0) {
      next.volume = 0;
      pendingFadeIn.add(next);
    }
    tryPlay(next);
    return;
  }
  // Элемент уже звучит (muted-кик в фоне): Опоздавшие tryPlay-прогоны
  // старого элемента не должны его перезапускать.
  playAttempt += 1;
  next.currentTime = startPosition;
  next.muted = false;
  next.volume = 0;
  rampFadeIn(next);
  debugLog('audio', 'swap: фоновый старт, посадка на стартовую позицию', { key, startPosition });
  const store = usePlayerStore();
  const snap = store.effectiveCurrent;
  if (snap?.type === 'track') {
    eventSink({ type: 'playing', snapshot: snap });
    store.setAudioPlaying(true);
  }
  streamRetriedKey = null;
  store.setStreamWarming(false);
  store.setPlaybackStalled(false);
  armStallWatch(next);
}

/**
 * Прогрев до playing: canplay на медленной ссылке раньше звука.
 * Отказ play() (перезагрузка без жеста, автоплей) — это не загрузка:
 * спиннер снимаем, иначе он крутится при уже отвеченных запросах.
 */
function tryPlay(el: HTMLAudioElement) {
  const player = usePlayerStore();
  if (!player.isActiveDevice || !player.state.is_playing) return;
  if (player.effectiveCurrent?.type !== 'track') return;
  if (!el.paused && !el.ended) return;
  if (isAutoplayBlocked()) return;
  const attempt = ++playAttempt;
  // Локальный файл (скачанное) стартует мгновенно: прогрев-спиннер на нём —
  // миллисекундная вспышка, не отражающая никакой загрузки (баг 17).
  const localFile = isLocalPlaybackUrl(el.src);
  if (!localFile) player.setStreamWarming(true);
  afterMediaUnlock(() => {
    const store = usePlayerStore();
    const stale = () => attempt !== playAttempt;
    if (stale()) return;
    if (!store.isActiveDevice || !store.state.is_playing || store.effectiveCurrent?.type !== 'track' || el.ended) {
      store.setStreamWarming(false);
      return;
    }
    if (!el.paused) return;
    void runOwnedAsync(() =>
      el.play().catch((error: unknown) => {
        if (stale()) return;
        if (error instanceof DOMException && error.name === 'AbortError') return;
        if (error instanceof DOMException && error.name === 'NotAllowedError') markAutoplayBlocked();
        store.setStreamWarming(false);
      }),
    );
  });
}

/**
 * Исполнение эффекта driver-play (от ядра): мёртвая ссылка (протухший
 * поток) перезагружается через резолвер, пока летит ссылка на новый трек
 * (appliedKey ещё старый) — прежний элемент не запускаем, иначе прозвучал
 * бы кусок старого трека до подмены src. Сам старт доводит loadSnapshot.
 */
function playCurrentAudio(): void {
  const player = usePlayerStore();
  if (!player.isActiveDevice || player.effectiveCurrent?.type !== 'track') return;
  const el = currentAudio();
  if (el.error) {
    if (isLocalPlaybackUrl(el.currentSrc) || isLocalPlaybackUrl(el.src)) {
      localFailed.add(snapshotKey(player.effectiveCurrent));
    }
    loadedKey = null;
    appliedKey = null;
    invalidateStream(player.effectiveCurrent);
    void loadSnapshot(player.effectiveCurrent);
    return;
  }
  if (appliedKey !== snapshotKey(player.effectiveCurrent)) return;
  tryPlay(el);
}

/**
 * Слушатели аудио-элемента — источник фактов о звучании. Одноразовые на
 * элемент: старый элемент ещё шлёт ended/pause/error после замены — живым
 * считается только текущий singleton из elements.
 */
function bindAudioEvents(el: HTMLAudioElement) {
  if (boundElements.has(el)) return;
  boundElements.add(el);
  // После смены трека старый элемент ещё шлёт ended/pause/error.
  // Это уже не текущий плеер: ended дал бы лишний скип, pause снял
  // бы флаг звучания нового трека.
  const live = () => el === getAudioElement();
  el.addEventListener('ended', () => {
    if (!live()) return;
    const store = usePlayerStore();
    // Клип активен — переходом управляет видео-элемент, аудио лишь замолчало.
    // Гейт по факту (appliedKey): 'ended' ещё старого трека во время
    // подгрузки нового не должен давать лишний скип (быстрое листание).
    if (
      store.isActiveDevice &&
      store.effectiveCurrent?.type === 'track' &&
      snapshotKey(store.effectiveCurrent) === appliedKey
    ) {
      debugLog('audio', 'факт ended', { key: appliedKey, at: el.currentTime.toFixed(2) });
      // Переход решает стор, до которого факт доходит через onCommand
      // диспетчера (main.ts): драйвер только эмитит, молча и по гейтам.
      eventSink({ type: 'ended', snapshot: store.effectiveCurrent });
    }
  });
  el.addEventListener('canplay', () => {
    if (!live()) return;
    // Ссылка доехала — play() после get-url мог быть отбракован, пробуем снова.
    tryPlay(el);
  });
  el.addEventListener('play', () => {
    if (!live()) return;
    const store = usePlayerStore();
    if (store.effectiveCurrent?.type !== 'track' || !store.isActiveDevice) return;
    // Упор в край буфера иногда шлёт play, не начиная звук. Это не
    // «пользователь нажал play» и не должно возвращать is_playing.
    if (bufferDeadOffline(el, store.positionSeconds) || bufferDeadOffline(el)) {
      noteOfflineBufferEnd(el, store.positionSeconds);
      return;
    }
    noteExternalTransport(true);
  });
  el.addEventListener('playing', () => {
    if (!live()) return;
    const store = usePlayerStore();
    if (store.effectiveCurrent?.type !== 'track') return;
    if (pendingFadeIn.has(el)) {
      pendingFadeIn.delete(el);
      rampFadeIn(el);
    }
    debugLog('audio', 'факт playing', { key: snapshotKey(store.effectiveCurrent), at: el.currentTime.toFixed(2) });
    eventSink({ type: 'playing', snapshot: store.effectiveCurrent });
    streamRetriedKey = null;
    store.setAudioPlaying(true);
    store.setStreamWarming(false);
    store.setPlaybackStalled(false);
    armStallWatch(el);
  });
  el.addEventListener('pause', () => {
    if (!live()) return;
    const store = usePlayerStore();
    debugLog('audio', 'факт pause', { ended: el.ended, at: el.currentTime.toFixed(2) });
    if (store.effectiveCurrent?.type === 'track') {
      eventSink({ type: 'paused', snapshot: store.effectiveCurrent });
      store.setAudioPlaying(false);
    }
    // Конец файла тоже шлёт pause. Это не пауза пользователя: иначе
    // она снимает is_playing раньше ended, и автопереход на скачанное
    // не стартует. Обрыв буфера — тот же случай: пауза элемента не
    // должна снимать is_playing и блокировать переход. Seek на край
    // буфера обновляет позицию стора раньше, чем currentTime элемента.
    if (el.ended) return;
    if (bufferDeadOffline(el, store.positionSeconds) || bufferDeadOffline(el)) {
      noteOfflineBufferEnd(el, store.positionSeconds);
      return;
    }
    if (store.effectiveCurrent?.type === 'track' && store.isActiveDevice) noteExternalTransport(false);
  });
  el.addEventListener('waiting', () => {
    if (!live()) return;
    const store = usePlayerStore();
    if (store.effectiveCurrent?.type === 'track' && bufferDeadOffline(el)) {
      eventSink({ type: 'stalled', snapshot: store.effectiveCurrent, positionSeconds: el.currentTime });
    }
    noteOfflineBufferEnd(el);
    armStallWatch(el);
  });
  el.addEventListener('stalled', () => {
    if (!live()) return;
    const store = usePlayerStore();
    if (store.effectiveCurrent?.type === 'track' && bufferDeadOffline(el)) {
      eventSink({ type: 'stalled', snapshot: store.effectiveCurrent, positionSeconds: el.currentTime });
    }
    noteOfflineBufferEnd(el);
    armStallWatch(el);
  });
  el.addEventListener('error', () => {
    if (!live()) return;
    const store = usePlayerStore();
    debugLog('audio', 'факт error', { code: el.error?.code, src: el.currentSrc.split('?')[0].slice(-60) });
    if (isOwnedBlobUrl(el.src) || isOwnedBlobUrl(el.currentSrc)) releaseOwnedBlob();
    const snap = store.effectiveCurrent;
    if (snap?.type === 'track') {
      eventSink({ type: 'error', snapshot: snap });
      store.setAudioPlaying(false);
      invalidateStream(snap);
      if (useOnlineStore().isOnline === false) {
        store.continueOfflineDownloads({ force: true });
        return;
      }
      // Сетевой сбой/протухшая подпись CDN онлайн: один повторный get-url
      // с текущей позиции (как у клипов). Код 3/4 (декодер/формат) — не
      // признак мёртвой сети, приложение в офлайн из-за него не гоним.
      const key = snapshotKey(snap);
      const networkError = el.error?.code === MediaError.MEDIA_ERR_NETWORK;
      if (store.isActiveDevice && store.state.is_playing && networkError && streamRetriedKey !== key) {
        streamRetriedKey = key;
        loadedKey = null;
        appliedKey = null;
        pendingStartPosition = el.currentTime;
        void loadSnapshot(snap);
        return;
      }
      if (store.isActiveDevice && store.state.is_playing && networkError) {
        useOnlineStore().noteServerUnreachable('ошибка аудиопотока');
        store.continueOfflineDownloads({ force: true });
      }
    }
  });
  el.addEventListener('timeupdate', () => {
    if (!live()) return;
    const store = usePlayerStore();
    if (!store.isActiveDevice || store.effectiveCurrent?.type !== 'track') return;
    // Гейт по факту (appliedKey): таймапдейты ещё играющего старого трека
    // во время подгрузки нового не должны пересаживать якорь.
    if (snapshotKey(store.effectiveCurrent) !== appliedKey) return;
    store.anchorFromAudio(el.currentTime);
    armStallWatch(el);
  });
}

/** Аудио-элемент с гарантированно навешанными слушателями. */
function currentAudio(): HTMLAudioElement {
  const el = ensureAudio();
  bindAudioEvents(el);
  return el;
}

// Диагностика запаса буфера трека — пара к пробе 'клип':
// в логе зондов видно, сколько секунд звука реально лежит впереди плейхеда.
registerNetActivity('звук', () => {
  const store = usePlayerStore();
  if (store.clipActive || store.effectiveCurrent?.type !== 'track') return null;
  const el = getAudioElement();
  if (!el || !el.hasAttribute('src')) return null;
  return `запас ${bufferAheadSeconds(el.buffered, el.currentTime).toFixed(0)}с`;
});

export async function loadSnapshot(snapshot: AnySnapshot | null) {
  const player = usePlayerStore();
  const el = currentAudio();
  const pendingKey = snapshot ? snapshotKey(snapshot) : null;
  // Клип-режим: звук трека не поднимаем, пока резолв не сказал «клипа нет»,
  // — иначе каждый скип играл бы трек, обрывал его и пересаживал на видео.
  // Уже играющий ЭТОТ трек (тогл режима посреди трека) не глушим: доигрывает
  // до подмены клипом.
  const clipHold = player.clipMode && snapshot?.type === 'track' && player.clipStatus !== 'unavailable';
  if (clipHold && pendingKey != null && (pendingKey === appliedKey || pendingKey === loadedKey)) {
    debugLog('audio', 'load: клип держит трек', { key: pendingKey, clipStatus: player.clipStatus });
    return;
  }
  // Клип подменяет трек / ждём резолв / мы пульт: аудио молчит. Поток
  // сбрасываем целиком: вернёмся за свежей ссылкой и общей позицией (за
  // время клипа позиция ушла вперёд — элемент с места остановки не продолжает).
  if (!player.isActiveDevice || !snapshot || snapshot.type !== 'track' || clipHold) {
    debugLog('audio', 'load: глушение элемента', {
      key: pendingKey,
      reason: !player.isActiveDevice ? 'пульт' : !snapshot ? 'стоп' : snapshot.type !== 'track' ? snapshot.type : 'clipHold',
    });
    // Флаг звучания гасим, только когда звучал сам аудио-элемент (трек под
    // клипом/пультом): его событие pause придёт, когда эффективный снапшот
    // уже видео, и слушатель тип трека пропустит. Чужой флаг не трогаем:
    // force-апдейты стейта несут снапшот новым объектом, вотчер
    // перезапускается на том же видео — иначе ответ resume гасил бы флаг
    // живого видео-элемента, и следующая пауза уходила бы в ветку
    // рассинхрона (пинок движка) без запроса на бэк.
    const owned = !el.paused || appliedKey != null;
    runOwned(() => el.pause());
    // Подмена/остановка: летящий запрос уже никому не нужен — отменяем.
    loadAbort?.abort();
    loadAbort = null;
    loadedKey = null;
    appliedKey = null;
    // Пауза не останавливает докачку (preload=auto): src снимаем совсем,
    // иначе файл трека тянется в никуда параллельно с HLS клипа.
    if (owned) player.setAudioPlaying(false);
    dropPending();
    if (el.hasAttribute('src')) {
      el.removeAttribute('src');
      el.load();
    }
    return;
  }
  const key = snapshotKey(snapshot);
  // Откат на трек, который уже стоит в элементе (неудачный next в мёртвой
  // зоне, баг 65): элемент мы не трогали — он звучит. Сбрасываем только
  // фоновую буферизацию ушедшего трека.
  if (key === appliedKey) {
    loadedKey = null;
    dropPending();
    return;
  }
  // Бронь до ответа: параллельные вспышки вотчера (несколько апдейтов
  // стейта подряд) с тем же треком не должны дёргать лишний fetch.
  if (key === loadedKey) return;
  loadedKey = key;
  loadAbort?.abort();
  // Быстрое листание: первый тап бесшовный (прежний играет до canplay
  // нового), а повторный тап, пока смена в полёте, отрывается от прежнего
  // трека сразу — иначе листание «не отвечает» нажатиям.
  if (pendingEl) runOwned(() => currentAudio().pause());
  dropPending();
  const controller = new AbortController();
  loadAbort = controller;
  // Позиция для старта — с момента ТЕКУЩЕГО снапшота: пока летит ссылка,
  // старый элемент ещё играет и его timeupdate пересаживает якорь стора на
  // позицию старого трека — читать позицию по окончании fetch нельзя.
  const startPosition = pendingStartPosition ?? player.positionSeconds;
  pendingStartPosition = null;
  // Источник звука решает резолвер (runtime/source-resolver): локальный
  // файл → кеш → get-url → blob своего потока. Драйвер получает готовую
  // ссылку и не знает, откуда она. Текущий элемент продолжает играть.
  try {
    const result = await resolveAudioSource(snapshot, {
      signal: controller.signal,
      localFailed: localFailed.has(key),
      setLoading: (loading) => player.setEngineLoading(loading),
    });
    if (controller.signal.aborted) return;
    // Пока летел запрос, эффективный снапшот мог смениться (клип,
    // другой трек) — не грузим старое.
    if (!player.effectiveCurrent || snapshotKey(player.effectiveCurrent) !== key) {
      if (loadedKey === key) loadedKey = null;
      return;
    }
    if (result.status === 'ready') {
      debugLog('audio', 'load: источник готов', { key, url: result.url.split('?')[0].slice(-60), startPosition });
      prepareSwap(key, result.url, startPosition, controller.signal);
      return;
    }
    if (loadedKey === key) loadedKey = null;
    if (result.status === 'offline-unplayable') {
      debugLog('audio', 'load: офлайн неиграбельно', { key });
      appliedKey = null;
      // После await элемент мог уже смениться — глушим тот, что звучит сейчас.
      const current = currentAudio();
      runOwned(() => current.pause());
      current.removeAttribute('src');
    }
    if (result.status === 'local-broken') {
      debugLog('audio', 'load: скачанный файл не открылся', { key });
    }
    // 'local-broken': скачан, но файл не открылся — движок больше не лезет.
  } catch (cause) {
    // Отменён следующим запросом — не ошибка, молча выходим.
    if (controller.signal.aborted) return;
    if (loadedKey === key) loadedKey = null;
    // get-url упал в мёртвой зоне раньше детекта сокета (баг 65): если /play
    // по какой-то причине не падал (таймаут длиннее), всё равно уходим в скачанное.
    if (isServerUnreachableError(cause) && player.isActiveDevice && player.state.is_playing) {
      useOnlineStore().noteServerUnreachable('get-url');
      player.continueOfflineDownloads({ force: true });
    }
  } finally {
    if (loadAbort === controller) loadAbort = null;
  }
}

/**
 * Вход драйвера: подписки на факты среды, а не на команды (8e).
 * Транспорт и seek исполняет PlaybackDriver по эффектам ядра; здесь
 * остаются только смена источника (трек/роль активного/подмена клипом),
 * громкость и возврат сети после офлайн-глушения.
 */
export function useAudioPlayback() {
  const player = usePlayerStore();

  // Смена эффективного снапшота (трек/клип), роли активного устройства или
  // исхода резолва клипа (клипа нет → играем аудио) — повод подгрузить поток
  // или замолчать. clipMode/clipStatus в зависимостях: удержание звука в
  // клип-режиме живёт в loadSnapshot.
  watch(
    [
      () => player.effectiveCurrent,
      () => player.isActiveDevice,
      () => player.clipMode,
      () => player.clipStatus,
    ],
    ([snapshot]) => loadSnapshot(snapshot),
    { immediate: true },
  );

  watch(
    () => player.volume,
    () => {
      const current = currentAudio();
      // Активный fade-in сам перечитывает mediaVolume() каждый кадр.
      if (fadeInEl === current) return;
      current.volume = mediaVolume();
    },
    { immediate: true },
  );

  // Возвращение сети после офлайн-периода: офлайн-ветка loadSnapshot глушит
  // элемент (пауза + снятый src), а вотчеры потока при этом не стреляют —
  // снапшот и роль не менялись. Без переподхвата плеер молчал бы до следующего
  // действия пользователя. Скачанный трек глушения не дождался (appliedKey
  // совпал) — его не трогаем. Уход в офлайн сам трек не обрывает: пока в
  // буфере есть звук, он доигрывает; пустой буфер сразу уходит в скачанное.
  watch(
    () => useOnlineStore().isOnline,
    (online, prev) => {
      if (online === false && prev !== false) {
        const el = getAudioElement();
        if (el) {
          noteOfflineBufferEnd(el);
          armStallWatch(el);
        }
        return;
      }
      if (online !== true || prev !== false) return;
      if (!player.isActiveDevice || !player.state.is_playing) return;
      const snap = player.effectiveCurrent;
      if (!snap || snap.type !== 'track') return;
      const el = currentAudio();
      if (appliedKey === snapshotKey(snap) && !el.error) return;
      loadedKey = null;
      appliedKey = null;
      void loadSnapshot(snap);
    },
  );
}

/**
 * PlaybackDriver (drivers/types) поверх аудио-машинерии: шов, через
 * который диспетчер ядра исполняет эффекты, не зная про стор и элементы.
 * Методы тонкие — политику несут loadSnapshot/tryPlay и слушатели;
 * факты элемента уходят в приёмник, заданный setAudioDriverEvents.
 */
export function createAudioDriver(): PlaybackDriver {
  return {
    load(snapshot, positionSeconds) {
      debugLog('audio', 'driver.load', { key: snapshot ? snapshotKey(snapshot) : null, position: positionSeconds });
      pendingStartPosition = positionSeconds;
      void loadSnapshot(snapshot);
    },
    play() {
      debugLog('audio', 'driver.play');
      playCurrentAudio();
    },
    pause() {
      debugLog('audio', 'driver.pause');
      const el = getAudioElement();
      if (el) runOwned(() => el.pause());
    },
    seek(seconds) {
      const el = getAudioElement();
      if (!el) {
        debugLog('audio', 'driver.seek: элемента нет', { seconds });
        return;
      }
      debugLog('audio', 'driver.seek', { seconds, at: el.currentTime.toFixed(2) });
      // Seek на край буфера офлайн: та же обвязка, что у вотчера подгонки
      // (переход на скачанное решает стор по событию stalled/ended).
      noteOfflineBufferEnd(el, seconds);
      el.currentTime = seconds;
    },
    stop() {
      debugLog('audio', 'driver.stop');
      void loadSnapshot(null);
    },
  };
}
