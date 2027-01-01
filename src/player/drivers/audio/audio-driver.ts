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
  audioElementHeldMedia,
  ensureAudio,
  getAudioElement,
  takeElementForSource,
} from '@/player/drivers/elements';
import { usePlayerStore } from '@/player/runtime/store';
import { debugLog } from '@/lib/debug-log';
import type { DriverEvent, PlaybackDriver } from '@/player/drivers/types';
import type { AnySnapshot } from '@/types';

/**
 * Аудио-драйвер (src/player/drivers/audio): политика трека — что поставить
 * в элемент, когда играть, когда молчать. Источник получает готовым от
 * резолвера (runtime/source-resolver): локальный файл, кеш или get-url —
 * драйверу всё равно, он играет то, что дали. Здесь слушатели элемента,
 * автоплей-гейты, глушение исходящего хвоста, снятие потока при подмене
 * клипом и офлайн-глушение. Звучит только активное устройство; пульт
 * синхронизирует UI и молчит.
 */

/** Ключ трека, для которого уже поднят поток — сравнение по snapshotKey,
 *  а не по идентичности объекта (каждый ответ сервера создаёт новый). */
let loadedKey: string | null = null;
/** Ключ трека, чей поток реально стоит в элементе (loadedKey — лишь бронь до ответа). */
let appliedKey: string | null = null;
/** Летящий запрос: следующий запуск его отменяет — при быстром скипе на бэк
 *  уходит только последний запрос, а не вся пролистанная очередь. */
let loadAbort: AbortController | null = null;
/** Позиция для восстановления после подмены клипом: src пересоздаёт поток. */
let resumeAt: number | null = null;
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
 * Хвост потока уже лежит в AudioTrack, сведённый текущей громкостью.
 * Глушить элемент в тот же ход, что и play() следующего, поздно: в момент
 * старта нового слышен кусок предыдущего с той позиции, где переключили
 * (баг 37). То же и у локальных файлов скачанного/избранного: пауза и
 * remove() играющего на полной громкости элемента дают щелчок/кваканье
 * (баг 69). Глушим любой исходящий элемент сразу на смене трека, до
 * get-url, и не стартуем следующий, пока устройство не приняло тишину.
 */
const DRAIN_MS = import.meta.env.VITEST ? 0 : 180;
/** Короткое затухание перед нулём: резкий срез mid-peak сам по себе щёлкает. */
const FADE_MS = import.meta.env.VITEST ? 0 : 40;
let silencedAt: number | null = null;
let fadeTimer: number | null = null;

function clearFadeTimer(): void {
  if (fadeTimer != null) {
    window.clearTimeout(fadeTimer);
    fadeTimer = null;
  }
}

/** У исходящего элемента есть что доглушить: он держал любой источник (сеть или файл). */
function hasMediaTail(el: HTMLAudioElement): boolean {
  if (!audioElementHeldMedia()) return false;
  return Boolean(el.currentSrc || el.hasAttribute('src'));
}

/** Глушение исходящего элемента до подмены src (сеть и локальный файл). */
function silenceOutgoing(el: HTMLAudioElement) {
  if (!hasMediaTail(el)) return;
  if (silencedAt == null) silencedAt = performance.now();
  if (FADE_MS <= 0 || el.paused || el.volume <= 0) {
    el.muted = true;
    el.volume = 0;
    return;
  }
  el.volume = Math.max(0, el.volume * 0.4);
  clearFadeTimer();
  fadeTimer = window.setTimeout(() => {
    fadeTimer = null;
    el.muted = true;
    el.volume = 0;
  }, FADE_MS);
}

/** Отсрочка с отменой: drain обрывается скипом, не держим старт нового трека. */
function delay(ms: number, signal: AbortSignal): Promise<boolean> {
  if (ms <= 0 || signal.aborted) return Promise.resolve(!signal.aborted);
  return new Promise((resolve) => {
    const timer = window.setTimeout(() => resolve(true), ms);
    signal.addEventListener(
      'abort',
      () => {
        window.clearTimeout(timer);
        resolve(false);
      },
      { once: true },
    );
  });
}

/** Доигрываем паузу после глушения, если get-url вернулся быстрее хвоста. */
async function drainOutgoing(signal: AbortSignal): Promise<boolean> {
  if (silencedAt == null) return !signal.aborted;
  const rest = DRAIN_MS - (performance.now() - silencedAt);
  if (rest > 0 && !(await delay(rest, signal))) return false;
  return !signal.aborted;
}

/**
 * Поднять источник в элемент: свежий <audio> (WebView не отпускает
 * декодер), src, позиция для loadedmetadata, старт. Глушение снято только
 * после drain — иначе хвост выйдет в динамик на новой громкости.
 */
async function commitSource(key: string, url: string, startPosition: number, signal: AbortSignal): Promise<void> {
  if (!(await drainOutgoing(signal))) return;
  const player = usePlayerStore();
  if (signal.aborted) return;
  if (!player.effectiveCurrent || snapshotKey(player.effectiveCurrent) !== key) {
    if (loadedKey === key) loadedKey = null;
    return;
  }
  // Раньше нового элемента: вотчер громкости не должен унаследовать ноль.
  clearFadeTimer();
  silencedAt = null;
  const next = takeElementForSource(mediaVolume());
  bindAudioEvents(next);
  if (!url.startsWith('blob:')) releaseOwnedBlob();
  appliedKey = key;
  next.src = url;
  // Продолжаем с общей позиции: после клипа она ушла вперёд, при обычном
  // старте трека позиция ~0 и seek на 0 — безопасный no-op.
  resumeAt = startPosition;
  tryPlay(next);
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
  el.addEventListener('loadedmetadata', () => {
    if (!live()) return;
    if (resumeAt != null) {
      el.currentTime = resumeAt;
      resumeAt = null;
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
    resumeAt = null;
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
    clearFadeTimer();
    silencedAt = null;
    if (el.hasAttribute('src')) {
      el.removeAttribute('src');
      el.load();
    }
    return;
  }
  const key = snapshotKey(snapshot);
  // Откат на трек, который уже стоит в элементе (неудачный next в мёртвой
  // зоне, баг 65): silenceOutgoing успел его заглушить — возвращаем звук.
  if (key === appliedKey) {
    if (silencedAt != null) {
      clearFadeTimer();
      silencedAt = null;
      el.muted = false;
      el.volume = mediaVolume();
      tryPlay(el);
    }
    return;
  }
  // Бронь до ответа: параллельные вспышки вотчера (несколько апдейтов
  // стейта подряд) с тем же треком не должны дёргать лишний fetch.
  if (key === loadedKey) return;
  loadedKey = key;
  loadAbort?.abort();
  const controller = new AbortController();
  loadAbort = controller;
  // Позиция для старта — с момента ТЕКУЩЕГО снапшота: пока летит ссылка,
  // старый элемент ещё играет и его timeupdate пересаживает якорь стора на
  // позицию старого трека — читать позицию по окончании fetch нельзя.
  const startPosition = pendingStartPosition ?? player.positionSeconds;
  pendingStartPosition = null;
  // Сразу, ещё до сети: на волне get-url по LTE длиннее хвоста динамика.
  silenceOutgoing(el);
  // Источник звука решает резолвер (runtime/source-resolver): локальный
  // файл → кеш → get-url → blob своего потока. Драйвер получает готовую
  // ссылку и не знает, откуда она.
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
      await commitSource(key, result.url, startPosition, controller.signal);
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
      // Без автоухода здесь — тупик до ручного шага (баг 78): нескачанный
      // трек, ставший текущим под офлайном (сокетная подмена в микро-онлайн,
      // умершая сеть посреди оптимистичного старта), глушил элемент навсегда
      // — ended на элементе без src не приходит. Тот же фолбэк, что и по
      // факту смерти буфера.
      player.continueOfflineDownloads({ force: true });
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
      // Пока исходящий поток слит — не возвращаем ему громкость:
      // иначе хвост снова выйдет тем уровнем, на котором переключили.
      if (silencedAt != null && current === getAudioElement()) {
        current.muted = true;
        current.volume = 0;
        return;
      }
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
