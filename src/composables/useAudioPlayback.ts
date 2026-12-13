import { watch } from 'vue';
import { fetchAudioUrl } from '@/api/audio';
import { bufferAheadSeconds } from '@/lib/buffer-ranges';
import { isLocalPlaybackUrl } from '@/lib/download-files';
import { registerNetActivity } from '@/lib/net-log';
import { afterMediaUnlock, isAutoplayBlocked, markAutoplayBlocked } from '@/lib/media-unlock';
import { resolveUrl } from '@/lib/endpoints';
import { isOwnApiStream } from '@/lib/own-stream';
import { snapshotKey } from '@/player/core/transitions';
import { getSession } from '@/lib/session';
import { cacheAudioUrl, getCachedStream, invalidateStream } from '@/lib/stream-url-cache';
import { useDownloadsStore } from '@/stores/downloads';
import { useOnlineStore } from '@/stores/online';
import { noteExternalTransport, runOwned, runOwnedAsync } from '@/lib/media-keys';
import { usePlayerStore } from '@/stores/player';
import type { AnySnapshot } from '@/types';

/**
 * Аудио-движок: поток через `/audio/get-url`,
 * `ended` → движок → `/play`. Звучит только активное устройство;
 * пульт синхронизирует UI и молчит.
 */

let audio: HTMLAudioElement | null = null;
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
/** Свой файл уже скачан с токеном: повторный клик не качает его заново. */
let ownedBlobKey: string | null = null;
let ownedBlobUrl: string | null = null;

function dropOwnedBlob() {
  if (ownedBlobUrl) URL.revokeObjectURL(ownedBlobUrl);
  ownedBlobUrl = null;
  ownedBlobKey = null;
}

/**
 * Ссылка Яндекса играется как есть. Свой поток требует токен — качаем
 * с Authorization и отдаём элементу blob, иначе он получает 401 и каждый
 * следующий клик заново просит get-url. Ссылки с бэка относительные
 * (api.md §1.7) — хост подставляем здесь, в момент использования.
 */
async function mediaSource(key: string, url: string, signal: AbortSignal): Promise<string> {
  const resolved = resolveUrl(url);
  if (!isOwnApiStream(resolved)) return resolved;
  if (ownedBlobKey === key && ownedBlobUrl) return ownedBlobUrl;
  const stored = await getSession();
  const response = await fetch(resolved, {
    signal,
    headers: stored?.token ? { Authorization: `Bearer ${stored.token}` } : {},
  });
  if (!response.ok) throw new Error(`stream HTTP ${response.status}`);
  dropOwnedBlob();
  ownedBlobKey = key;
  ownedBlobUrl = URL.createObjectURL(await response.blob());
  return ownedBlobUrl;
}

/** Какая попытка play() ещё актуальна: опоздавший отказ не гасит новый прогрев. */
let playAttempt = 0;

/**
 * Элемент уже держал ресурс. Следующий поток — только в новом `<audio>`:
 * на Android WebView тот же элемент не отпускает декодер, и пауза +
 * снятие src + load() этого не лечат. На старте нового трека первые
 * кадры вывода — хвост предыдущего (кваканье на миллисекунду).
 */
let elementHeldMedia = false;
const boundElements = new WeakSet<HTMLAudioElement>();

function mediaVolume(): number {
  return Math.min(1, Math.max(0, usePlayerStore().volume / 100));
}

/**
 * Конец файла реально лежит в буфере: `ended` придёт сам.
 * Дырка у края длительности (буфер кончился за секунду до файла)
 * `ended` не пришлёт — это обрыв, не конец трека.
 */
function playbackReachesFileEnd(el: HTMLAudioElement, position: number): boolean {
  if (!Number.isFinite(el.duration) || el.duration <= 0 || position <= 0.5) return false;
  if (el.duration - position >= 1.5 || !el.buffered.length) return false;
  return el.buffered.end(el.buffered.length - 1) >= el.duration - 0.25;
}

/**
 * Поток встал без сети: впереди плейхеда (или точки seek) буфера нет.
 * `waiting`/`stalled` на WebView при упоре в край буфера часто не приходят,
 * поэтому ту же проверку зовут seek и таймер после остановки timeupdate.
 */
function bufferDeadOffline(el: HTMLAudioElement, position = el.currentTime): boolean {
  const player = usePlayerStore();
  if (useOnlineStore().isOnline !== false) return false;
  if (!player.isActiveDevice || !player.state.is_playing) return false;
  const snap = player.effectiveCurrent;
  if (!snap || snap.type !== 'track') return false;
  if (isLocalPlaybackUrl(el.currentSrc) || isLocalPlaybackUrl(el.src)) return false;
  if (el.ended || playbackReachesFileEnd(el, position)) return false;
  return bufferAheadSeconds(el.buffered, position) <= 0.75;
}

function noteOfflineBufferEnd(el: HTMLAudioElement, position = el.currentTime) {
  if (!bufferDeadOffline(el, position)) return;
  const player = usePlayerStore();
  if (!player.playbackStalled) player.setPlaybackStalled(true, position);
  player.continueOfflineDownloads();
}

/** timeupdate замолчал — проверяем, не упёрлись ли в край буфера. */
const STALL_MS = 800;
let stallTimer: ReturnType<typeof setTimeout> | null = null;

function armStallWatch(el: HTMLAudioElement) {
  if (import.meta.env.VITEST) return;
  if (stallTimer != null) clearTimeout(stallTimer);
  stallTimer = setTimeout(() => {
    stallTimer = null;
    if (el !== audio) return;
    noteOfflineBufferEnd(el);
    if (el === audio && usePlayerStore().state.is_playing) armStallWatch(el);
  }, STALL_MS);
}

function bindAudioEvents(el: HTMLAudioElement) {
  if (boundElements.has(el)) return;
  boundElements.add(el);
  // После смены трека старый элемент ещё шлёт ended/pause/error.
  // Это уже не текущий плеер: ended дал бы лишний скип, pause снял
  // бы флаг звучания нового трека.
  const live = () => el === audio;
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
      store.handleTrackEnded();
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
    store.setAudioPlaying(true);
    store.setStreamWarming(false);
    store.setPlaybackStalled(false);
    armStallWatch(el);
  });
  el.addEventListener('pause', () => {
    if (!live()) return;
    const store = usePlayerStore();
    if (store.effectiveCurrent?.type === 'track') store.setAudioPlaying(false);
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
    noteOfflineBufferEnd(el);
    armStallWatch(el);
  });
  el.addEventListener('stalled', () => {
    if (!live()) return;
    noteOfflineBufferEnd(el);
    armStallWatch(el);
  });
  el.addEventListener('error', () => {
    if (!live()) return;
    const store = usePlayerStore();
    resumeAt = null;
    if (ownedBlobUrl && (el.src === ownedBlobUrl || el.currentSrc === ownedBlobUrl)) dropOwnedBlob();
    if (store.effectiveCurrent?.type === 'track') {
      store.setAudioPlaying(false);
      invalidateStream(store.effectiveCurrent);
    }
    if (useOnlineStore().isOnline === false) store.continueOfflineDownloads();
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

/**
 * Хвост сетевого потока уже лежит в AudioTrack, сведённый текущей
 * громкостью. Глушить элемент в тот же ход, что и play() следующего,
 * поздно: на волне (длинный буфер, LTE) в момент старта нового слышен
 * кусок предыдущего с той позиции, где переключили, и с той же
 * громкостью. Скачанный файл такого хвоста не держит — в избранном
 * этого нет. Глушим сразу на смене трека, до get-url, и не стартуем
 * следующий, пока устройство не приняло громкость 0.
 */
const DRAIN_MS = import.meta.env.VITEST ? 0 : 180;
let silencedAt: number | null = null;

function hasRemoteTail(el: HTMLAudioElement): boolean {
  if (!elementHeldMedia) return false;
  if (!el.currentSrc && !el.hasAttribute('src')) return false;
  return !isLocalPlaybackUrl(el.currentSrc) && !isLocalPlaybackUrl(el.src);
}

function silenceOutgoing(el: HTMLAudioElement) {
  if (!hasRemoteTail(el)) return;
  el.muted = true;
  el.volume = 0;
  if (silencedAt == null) silencedAt = performance.now();
}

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

function mountAudio(el: HTMLAudioElement) {
  if (typeof document === 'undefined' || el.isConnected) return;
  const body = document.body;
  if (!body) return;
  let host = document.getElementById('skyfi-audio');
  if (!host) {
    host = document.createElement('div');
    host.id = 'skyfi-audio';
    host.setAttribute('aria-hidden', 'true');
    // Не hidden: часть WebView не применяет громкость к элементу
    // вне дерева или со скрытием, которое выключает аудиовыход.
    host.style.cssText = 'position:fixed;width:0;height:0;overflow:hidden;pointer-events:none';
    body.appendChild(host);
  }
  host.appendChild(el);
}

function createAudio(): HTMLAudioElement {
  const el = new Audio();
  el.preload = 'auto';
  el.volume = mediaVolume();
  bindAudioEvents(el);
  mountAudio(el);
  return el;
}

function ensureAudio(): HTMLAudioElement {
  if (!audio) audio = createAudio();
  return audio;
}

/** Отпущенный элемент: пауза и снятие ресурса. Громкость уже 0 с момента смены трека. */
function releaseAudio(el: HTMLAudioElement) {
  el.muted = true;
  el.volume = 0;
  runOwned(() => el.pause());
  el.removeAttribute('src');
  el.load();
  el.remove();
}

function replaceAudioElement(): HTMLAudioElement {
  const prev = audio;
  const next = createAudio();
  // Указатель меняем до release: синхронный pause/error старого
  // элемента уже не должен считаться событием текущего плеера.
  audio = next;
  if (prev) releaseAudio(prev);
  return next;
}

/** Куда ставить новый src. Первый ресурс занимает созданный элемент,
 *  каждый следующий — свежий, прежний отпускаем. */
function takeElementForSource(): HTMLAudioElement {
  const current = ensureAudio();
  if (!elementHeldMedia) {
    elementHeldMedia = true;
    return current;
  }
  return replaceAudioElement();
}

async function commitSource(key: string, url: string, startPosition: number, signal: AbortSignal): Promise<void> {
  if (!(await drainOutgoing(signal))) return;
  const player = usePlayerStore();
  if (signal.aborted) return;
  if (!player.effectiveCurrent || snapshotKey(player.effectiveCurrent) !== key) {
    if (loadedKey === key) loadedKey = null;
    return;
  }
  // Раньше нового элемента: вотчер громкости не должен унаследовать ноль.
  silencedAt = null;
  const next = takeElementForSource();
  if (!url.startsWith('blob:')) dropOwnedBlob();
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

/** Текущий аудио-элемент — для чтения buffered в UI (шкала буфера).
 *  На каждом новом источнике это уже другой элемент. */
export function getAudioElement(): HTMLAudioElement | null {
  return audio;
}

// Диагностика запаса буфера трека — пара к пробе 'клип':
// в логе зондов видно, сколько секунд звука реально лежит впереди плейхеда.
registerNetActivity('звук', () => {
  const store = usePlayerStore();
  if (store.clipActive || store.effectiveCurrent?.type !== 'track') return null;
  if (!audio || !audio.hasAttribute('src')) return null;
  return `запас ${bufferAheadSeconds(audio.buffered, audio.currentTime).toFixed(0)}с`;
});

export function useAudioPlayback() {
  const player = usePlayerStore();

  async function loadSnapshot(snapshot: AnySnapshot | null) {
    const el = ensureAudio();
    const pendingKey = snapshot ? snapshotKey(snapshot) : null;
    // Клип-режим: звук трека не поднимаем, пока резолв не сказал «клипа нет»,
    // — иначе каждый скип играл бы трек, обрывал его и пересаживал на видео.
    // Уже играющий ЭТОТ трек (тогл режима посреди трека) не глушим: доигрывает
    // до подмены клипом.
    const clipHold = player.clipMode && snapshot?.type === 'track' && player.clipStatus !== 'unavailable';
    if (clipHold && pendingKey != null && (pendingKey === appliedKey || pendingKey === loadedKey)) return;
    // Клип подменяет трек / ждём резолв / мы пульт: аудио молчит. Поток
    // сбрасываем целиком: вернёмся за свежей ссылкой и общей позицией (за
    // время клипа позиция ушла вперёд — элемент с места остановки не продолжает).
    if (!player.isActiveDevice || !snapshot || snapshot.type !== 'track' || clipHold) {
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
      silencedAt = null;
      if (el.hasAttribute('src')) {
        el.removeAttribute('src');
        el.load();
      }
      return;
    }
    const key = snapshotKey(snapshot);
    // Бронь до ответа: параллельные вспышки вотчера (несколько апдейтов
    // стейта подряд) с тем же треком не должны дёргать лишний fetch.
    if (key === appliedKey || key === loadedKey) return;
    loadedKey = key;
    loadAbort?.abort();
    const controller = new AbortController();
    loadAbort = controller;
    // Позиция для старта — с момента ТЕКУЩЕГО снапшота: пока летит ссылка,
    // старый элемент ещё играет и его timeupdate пересаживает якорь стора на
    // позицию старого трека — читать позицию по окончании fetch нельзя.
    const startPosition = player.positionSeconds;
    // Сразу, ещё до сети: на волне get-url по LTE длиннее хвоста динамика.
    silenceOutgoing(el);
    const downloaded = useDownloadsStore().isDownloaded(snapshot);
    if (!localFailed.has(key)) {
      const local = await useDownloadsStore().localUrl(snapshot);
      if (controller.signal.aborted) return;
      if (!player.effectiveCurrent || snapshotKey(player.effectiveCurrent) !== key) {
        if (loadedKey === key) loadedKey = null;
        return;
      }
      if (local) {
        await commitSource(key, local, startPosition, controller.signal);
        return;
      }
    }
    // Файл уже в скачанном: get-url не просим, даже если локальный URL не открылся.
    if (downloaded) {
      if (loadedKey === key) loadedKey = null;
      return;
    }
    // Офлайн без файла молчит. Ссылка из SkyFiStreamUrls — адрес Яндекса,
    // браузер играет её из своего кеша и без нашего бэкенда.
    if (useOnlineStore().isOnline === false) {
      if (loadedKey === key) loadedKey = null;
      appliedKey = null;
      // После await элемент мог уже смениться — глушим тот, что звучит сейчас.
      const current = ensureAudio();
      runOwned(() => current.pause());
      current.removeAttribute('src');
      return;
    }
    // Тёплая ссылка из кеша (предзагрузка/повтор в пределах TTL) — без сети.
    const cached = getCachedStream(snapshot);
    player.setEngineLoading(true);
    try {
      let url = cached?.kind === 'audio' ? cached.url : null;
      if (!url) {
        const fresh = await fetchAudioUrl(snapshot, controller.signal);
        cacheAudioUrl(snapshot, fresh.url, fresh.ttlSec);
        url = fresh.url;
      }
      // Пока запрашивали ссылку, эффективный снапшот мог смениться (клип,
      // другой трек) — не грузим старое.
      if (!player.effectiveCurrent || snapshotKey(player.effectiveCurrent) !== key) {
        if (loadedKey === key) loadedKey = null;
        return;
      }
      const playUrl = await mediaSource(key, url, controller.signal);
      if (controller.signal.aborted) return;
      if (!player.effectiveCurrent || snapshotKey(player.effectiveCurrent) !== key) {
        if (loadedKey === key) loadedKey = null;
        return;
      }
      await commitSource(key, playUrl, startPosition, controller.signal);
    } catch {
      // Отменён следующим запросом — не ошибка, молча выходим.
      if (controller.signal.aborted) return;
      if (loadedKey === key) loadedKey = null;
      /* ошибку команды уже показал стор */
    } finally {
      if (loadAbort === controller) loadAbort = null;
      player.setEngineLoading(false);
    }
  }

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

  // is_playing с сервера: активное устройство подчиняется, пульт глушит звук.
  // Пока эффективный снапшот — клип, элемент не трогаем: src старый, иначе
  // воспроизведение пошло бы одновременно с видео.
  watch(
    () => player.isActiveDevice && player.state.is_playing,
    (shouldPlay) => {
      const el = ensureAudio();
      if (!player.isActiveDevice || player.effectiveCurrent?.type !== 'track') {
        runOwned(() => el.pause());
        return;
      }
      // Мёртвая ссылка (протухший поток): play() не оживит — перезагружаем.
      if (shouldPlay && el.error) {
        if (isLocalPlaybackUrl(el.currentSrc) || isLocalPlaybackUrl(el.src)) {
          localFailed.add(snapshotKey(player.effectiveCurrent));
        }
        loadedKey = null;
        appliedKey = null;
        invalidateStream(player.effectiveCurrent);
        void loadSnapshot(player.effectiveCurrent);
        return;
      }
      if (shouldPlay) {
        // Пока за новый трек ещё летит ссылка, элемент несёт прежний: play()
        // здесь дал бы секунду старого звука до подмены src — старт доводит
        // loadSnapshot, когда поток реально встал (appliedKey === key).
        if (appliedKey !== snapshotKey(player.effectiveCurrent)) return;
        tryPlay(el);
        return;
      }
      runOwned(() => el.pause());
    },
  );

  // Подгонка дрейфа к серверной позиции — только при большом расхождении
  // (иначе собственный периодический репорт позиции дёргал бы воспроизведение).
  // Только когда поток соответствует текущему треку: сразу после смены трека
  // позиция сервера — уже новая (0), а в элементе ещё играет старый трек.
  watch(
    () => [player.state.position_seconds, player.mediaSeek] as const,
    ([position, generation], previous) => {
      const el = audio;
      if (!el || !player.isActiveDevice) return;
      // Гейт по факту (appliedKey): пока летит ссылка, в элементе ещё старый
      // трек — seek'ать его по позиции нового нельзя.
      if (!player.effectiveCurrent || snapshotKey(player.effectiveCurrent) !== appliedKey) return;
      console.debug(
        `[audio] подгонка: стор ${position.toFixed(2)}, элемент ${el.currentTime.toFixed(2)}, ключ ${appliedKey}`,
      );
      const ended = el.ended;
      const forced = previous != null && generation !== previous[1];
      // Seek на край буфера: currentTime элемента ещё старый, а пауза
      // от неудачного seek уже выглядит как пауза пользователя.
      // Переход решаем по целевой позиции, до присваивания.
      if (forced) noteOfflineBufferEnd(el, position);
      if (
        Number.isFinite(el.duration) &&
        (forced || Math.abs(el.currentTime - position) > 2.5) &&
        Math.abs(el.currentTime - position) > 0.05
      ) {
        el.currentTime = position;
      }
      // repeat=one: бэк отвечает seek(0) без смены is_playing — элемент после
      // 'ended' остался на паузе, автоповтор должен его возобновить.
      if (ended && player.state.is_playing) tryPlay(el);
    },
  );

  // Тап при рассинхроне (сервер: играем, элемент молчит) — пинаем элемент.
  // Убитый поток (el.error) перезагружаем: play() мёртвой ссылке не поможет.
  watch(
    () => player.engineKick,
    () => {
      if (!player.isActiveDevice || !player.state.is_playing) return;
      if (player.effectiveCurrent?.type !== 'track') return;
      const el = ensureAudio();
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
      tryPlay(el);
    },
  );

  watch(
    () => player.volume,
    () => {
      const current = ensureAudio();
      // Пока исходящий поток слит — не возвращаем ему громкость:
      // иначе хвост снова выйдет тем уровнем, на котором переключили.
      if (silencedAt != null && current === audio) {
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
        const el = audio;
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
      const el = ensureAudio();
      if (appliedKey === snapshotKey(snap) && !el.error) return;
      loadedKey = null;
      appliedKey = null;
      void loadSnapshot(snap);
    },
  );

}
