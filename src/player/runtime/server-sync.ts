import * as devicesApi from '@/api/devices';
import * as playerApi from '@/api/player';
import { debugLog } from '@/lib/debug-log';
import { sameQueue, sortQueue } from '@/player/core/queue';
import { snapshotKey } from '@/player/core/transitions';
import { dispatchPlayerCommand } from '@/player/runtime/dispatcher';
import {
  clearOfflineSession,
  isOfflinePlayback,
  isOfflineSession,
  shouldResumeWaveAfterCurrent,
} from '@/player/runtime/session';
import { useDevicesStore } from '@/stores/devices';
import { useFavoritesStore } from '@/stores/favorites';
import type { AnySnapshot, EchoFields, PlaySource, PlayerDevice, PlayerStatePayload, PlayerStateView, QueueItem } from '@/types';

/**
 * Серверное зеркало плеера (runtime): применение серверного стейта
 * (version-gate, слияние по владению), resync/reconnect, активация
 * устройств. Переехало из stores/player.ts (шаг 4 рефактора) — это
 * самая багоопасная логика плеера (баги 10/11/14/36), тела перенесены
 * дословно, менялись только обращения к стейту (теперь через мост).
 *
 * Правила владения (коротко): активное устройство — источник истины
 * воспроизведения (трек/позиция/is_playing локальные), координацию
 * (версия, очередь, режимы, активное устройство) берём с сервера;
 * пульт и холодный старт — полная подмена зеркала.
 */

/** Обратная связь со стором: состояние и локальные помощники. */
export interface ServerSyncBridge {
  getState(): PlayerStateView;
  replaceState(next: PlayerStateView): void;
  getQueue(): QueueItem[];
  setQueue(items: QueueItem[]): void;
  setQueueLoaded(value: boolean): void;
  setContextItems(items: AnySnapshot[]): void;
  isAudioPlaying(): boolean;
  isActiveDevice(): boolean;
  canCommand(): boolean;
  anchorPosition(): void;
  writeLocalPosition(): void;
  applyServerDevices(devices: PlayerDevice[]): void;
  applyClipsEnabled(enabled: boolean): void;
  /** Перезапуск резолва контекста по новому серверному указателю. */
  syncContextWithSource(): void;
  toastError(cause: unknown, fallback: string): void;
  toastUnregistered(): void;
  withDevice<T>(run: (fields: EchoFields) => Promise<T>): Promise<T | null>;
}

let bridge: ServerSyncBridge | null = null;

/**
 * Передача моста: вызывается из стора плеера при создании. Заодно
 * сбрасываем состояние модуля: жизнь зеркала привязана к жизни стора
 * (в приложении он один; в тестах новый стор = новая сессия).
 */
export function initServerSync(next: ServerSyncBridge): void {
  bridge = next;
  resetServerSync();
}

function requireBridge(): ServerSyncBridge {
  if (!bridge) throw new Error('server-sync: initServerSync не вызван');
  return bridge;
}

// --- Состояние модуля.

/**
 * Серверный стейт уже применялся. До этого version-gate не работает:
 * первый приходящий стейт (холодный GET /player или гидратация) встаёт
 * как есть, ему нечего отсекать.
 */
let serverStateApplied = false;

/** Серверный стейт применён: внешний доступ (гидратация, persist). */
export function isServerStateApplied(): boolean {
  return serverStateApplied;
}

/** Полный сброс модуля (logout): зеркало снова «не применялось». */
export function resetServerSync(): void {
  serverStateApplied = false;
  applyingServer = false;
  lastPositionPushSeconds = null;
}

/** Пока применяем серверный стейт, скачок позиции не считается прослушиванием волны. */
let applyingServer = false;

export function isApplyingServer(): boolean {
  return applyingServer;
}

/**
 * Последняя позиция, которую мы сами отправили на сервер (периодический
 * репорт, seek, пауза с позицией, /play). Штампа свежести у стейта нет
 * (api.md §5), а позиция в нём — последний наш репорт: по одной позиции
 * такой ивент не отличить от чужой команды. Отличник — совпадение с
 * нашей последней отправкой.
 */
let lastPositionPushSeconds: number | null = null;

export function getLastPositionPushSeconds(): number | null {
  return lastPositionPushSeconds;
}

export function setLastPositionPushSeconds(seconds: number | null): void {
  lastPositionPushSeconds = seconds;
}

// --- Применение состояния.

/** Совпадение снапшотов по ключу (каждый ответ сервера создаёт новый объект). */
function sameSnapshot(a: AnySnapshot | null, b: AnySnapshot | null): boolean {
  return (a ? snapshotKey(a) : '') === (b ? snapshotKey(b) : '');
}

/**
 * Reconnect активного устройства: координация (version, active_device_id,
 * очередь, контекст-указатели, presence) — из сервера; трек, позиция и
 * is_playing — локальные (мы истина воспроизведения, сервер отстаёт на
 * интервал репорта; команды пульта из мёртвой зоны догонятся следующими
 * ивентами — «последняя команда побеждает»).
 */
export async function resync(): Promise<void> {
  const b = requireBridge();
  if (isOfflinePlayback()) return;
  try {
    const payload = await playerApi.fetchPlayerState();
    // Слияние по владению (frontend.md §5): reconnect АКТИВНОГО устройства —
    // воспроизведение остаётся локальным, иначе позиция откатывалась бы к
    // последнему репорту. Пульт и холодный старт — полная подмена зеркала.
    const mine = useDevicesStore().myDeviceUuid;
    const stillActive = serverStateApplied && mine != null && payload.state?.active_device_id === mine;
    // Звук уже идёт на этом устройстве: транспорт локальный. Серверный
    // замер, в том числе автопауза после потери presence, не отматывает
    // играющий элемент.
    const playingHere = mine != null && b.isAudioPlaying() && b.canCommand();
    // Офлайн-сессия (играли/паузили без сети): локальный транспорт —
    // правда, серверный стейт протух ещё до офлайна (баг 10).
    const offlineLocal = isOfflineSession() && mine != null && b.canCommand();
    debugLog('server-sync', 'resync: выбор пути', {
      stillActive, playingHere, offlineLocal,
      version: payload.state?.version,
    });
    // До слияния: локальный источник реального воспроизведения. После
    // merge play_source перезапишется серверным, если не стоит флаг
    // возврата в волну — решение о пуше принимаем здесь.
    const prevChoice = b.getState();
    if (stillActive || playingHere || offlineLocal) applyServerStateMerged(payload);
    else applyServerState(payload, { force: true });
    // Офлайн-фолбэк (волна оборвалась → играет скачанное избранное)
    // доигрывает текущий трек, но контекст у него — скачанное
    // подмножество. Сеть вернулась: пересобираем контекст по полному
    // избранному, иначе дальше играло бы только скачанное и нескачанное
    // не вернулось бы в плеер. Текущий трек не трогаем (баг 36).
    if (shouldResumeWaveAfterCurrent() && !isOfflinePlayback() && b.getState().play_source === 'favorites') {
      const full = useFavoritesStore().tracks;
      if (full.length) b.setContextItems(full);
    }
    // Ручной офлайн-выбор (флаг возврата снят): сервер всё ещё на волне
    // и не знает, что мы играем другое. Отдаём ему реальное состояние —
    // иначе пульт и плитка жили бы протухшей волной (баг 74). Решение —
    // по пред-слиянному состоянию: merge мог уже перезаписать
    // play_source серверным.
    if (
      offlineLocal &&
      !shouldResumeWaveAfterCurrent() &&
      payload.state.play_source === 'wave' &&
      prevChoice.play_source !== 'wave' &&
      prevChoice.current_snapshot &&
      !sameSnapshot(prevChoice.current_snapshot, payload.state.current_snapshot)
    ) {
      void pushActualState(prevChoice.play_source);
    }
  } catch {
    /* resync — лучшее, что могли */
  }
}

/**
 * Офлайн-выбор взамен волны дошёл до reconnect: пушим серверу то, что
 * реально играем — /play текущего снапшота с реальным источником и сидом,
 * затем seek на реальную позицию (/play стартует с 0, api.md §5). Пауза
 * добирается паузой с позицией. Очередь не пушим: локальные pending-
 * элементы сервер не знает. Тихий best-effort: не вышло — повторит
 * следующий resync. Трек/is_playing/позиция — из живого стейта (merge
 * их хранит локальными), источник — из пред-слиянного выбора.
 */
async function pushActualState(playSource: PlaySource): Promise<void> {
  const b = requireBridge();
  const state = b.getState();
  const snap = state.current_snapshot;
  if (!snap || playSource === 'queue') return;
  try {
    const payload = await b.withDevice((fields) =>
      playerApi.playSnapshot(snap, playSource, fields, {
        context_ref: state.context_ref ?? undefined,
        shuffle_seed: state.shuffle_seed ?? undefined,
      }),
    );
    if (!payload) return;
    applyServerStateMerged(payload);
    const position = Math.round(b.getState().position_seconds);
    if (state.is_playing) {
      if (position > 3) {
        const seekPayload = await b.withDevice((fields) => playerApi.seekTo(position, fields));
        if (seekPayload) applyServerStateMerged(seekPayload);
      }
    } else {
      const pausePayload = await b.withDevice((fields) => playerApi.pausePlayback(fields, position));
      if (pausePayload) applyServerStateMerged(pausePayload);
    }
  } catch {
    /* следующий resync повторит */
  }
}

/**
 * Слияние по владению: координация из сервера, транспорт локальный.
 * Позицию НЕ пересаживаем из стейта и якорь не двигаем: у активного
 * устройства элемент — источник правды (timeupdate), обрывать плавный
 * ход экстраполяции каждый репорт — прогресс дёргался бы раз в 10 с.
 */
export function applyServerStateMerged(payload: PlayerStatePayload): void {
  const b = requireBridge();
  if (!payload?.state) return;
  debugLog('server-sync', 'применение: слияние по владению', {
    version: payload.state.version,
    is_playing: payload.state.is_playing,
    position: payload.state.position_seconds,
  });
  serverStateApplied = true;
  applyingServer = true;
  const prev = b.getState();
  b.replaceState({
    ...payload.state,
    current_snapshot: prev.current_snapshot,
    is_playing: prev.is_playing,
    // Источник реального воспроизведения: серверный снапшот не совпал
    // с локальным (офлайн-выбор/фолбэк — сервер протух, баги 14/74) —
    // держим локальный play_source, иначе ручные шаги пошли бы по
    // чужому контексту. Совпал — серверный свежее.
    ...(!sameSnapshot(prev.current_snapshot, payload.state.current_snapshot) ? { play_source: prev.play_source } : {}),
  });
  b.writeLocalPosition();
  b.applyClipsEnabled(payload.state.clips_enabled);
  b.setQueue(sortQueue(payload.queue ?? []));
  b.setQueueLoaded(true);
  b.applyServerDevices(payload.state.devices);
  queueMicrotask(() => {
    applyingServer = false;
  });
  b.syncContextWithSource();
}

// --- Активное устройство: ручной activate (api.md §4).
// play/resume назначают сами, если активного нет или оно офлайн.

/**
 * Активация устройства (api.md §4). Ответ — полный стейт плеера: применяем
 * сразу, своё эхо playback.device.changed роутер глушит. Активное в стейте
 * переключаем оптимистично, при ошибке — откат.
 */
export async function activateDevice(deviceUuid: string): Promise<boolean> {
  const b = requireBridge();
  const prevActive = b.getState().active_device_id;
  applyActiveDevice(deviceUuid);
  try {
    const payload = await b.withDevice((fields) => devicesApi.activateDevice(deviceUuid, fields));
    if (!payload) {
      applyActiveDevice(prevActive);
      b.toastUnregistered();
      return false;
    }
    // Само-реактивация посреди воспроизведения: серверная позиция в ответе
    // — последний репорт (до 10 с отстаёт), force-подмена отматывала бы
    // играющий элемент. Факт воспроизведения остаётся локальным. То же для
    // офлайн-сессии: старт скачанного мог ещё не заиграть (audioPlaying
    // false), но локальный трек уже выбран и подменять его нельзя (баг 14).
    const mine = useDevicesStore().myDeviceUuid;
    if (mine != null && deviceUuid === mine && (b.isAudioPlaying() || isOfflineSession())) {
      applyServerStateMerged(payload);
    } else {
      applyServerState(payload, { force: true });
    }
    return true;
  } catch (cause) {
    applyActiveDevice(prevActive);
    b.toastError(cause, 'Не удалось переключить устройство');
    return false;
  }
}

/**
 * Сокет playback.device.changed: ручная смена активного через activate.
 * Патчим стейт, версию не трогаем (ближайший стейт с бэка перезапишет).
 * Аудио-движок отреагирует вотчером isActiveDevice.
 */
export function applyActiveDevice(deviceUuid: string | null): void {
  const b = requireBridge();
  if (b.getState().active_device_id === deviceUuid) return;
  debugLog('server-sync', 'активное устройство сменилось', { deviceUuid });
  b.replaceState({ ...b.getState(), active_device_id: deviceUuid });
}

// --- Полная подмена: version-gate, ответы команд, сокеты.

/**
 * Полная подмена зеркала. Версии монотонны (бэк-фикс 2026-11-25):
 * устаревшие и дубли отсекаем, если не force.
 */
export function applyServerState(payload: PlayerStatePayload, opts: { force?: boolean } = {}): void {
  const b = requireBridge();
  if (!payload?.state) return;
  if (!opts.force && serverStateApplied && payload.state.version <= b.getState().version) {
    debugLog('server-sync', 'применение: отсёк по версии', {
      incoming: payload.state.version,
      current: b.getState().version,
    });
    return;
  }
  debugLog('server-sync', 'применение: полная подмена', {
    version: payload.state.version,
    is_playing: payload.state.is_playing,
    position: payload.state.position_seconds,
    key: payload.state.current_snapshot ? snapshotKey(payload.state.current_snapshot) : null,
  });
  const prev = b.getState();
  const wasApplied = serverStateApplied;
  serverStateApplied = true;
  applyingServer = true;
  b.replaceState(payload.state);
  // Подмена поменяла транспорт/позицию на активном устройстве (холодный
  // старт из кеша с is_playing=true против серверной паузы, чужой seek):
  // приказ идёт через ядро — параллельных вотчеров is_playing в драйверах
  // больше нет (8e). Свои ответы уже синхронизированы оптимистичной веткой,
  // поэтому диффа по ним нет и повторных эффектов не возникает.
  if (b.isActiveDevice()) {
    if (
      wasApplied &&
      sameSnapshot(prev.current_snapshot, payload.state.current_snapshot) &&
      prev.position_seconds !== payload.state.position_seconds
    ) {
      dispatchPlayerCommand({ type: 'seek', seconds: payload.state.position_seconds });
    }
    if (prev.is_playing !== payload.state.is_playing) {
      dispatchPlayerCommand({ type: payload.state.is_playing ? 'resume' : 'pause' });
    }
  }
  b.applyServerDevices(payload.state.devices);
  // Полная подмена — серверный стейт теперь локальная правда: офлайн-
  // расхождение (если было) закрыто, resync снова может подменять.
  clearOfflineSession();
  // Полная подмена — результат чужой команды (или холодного старта):
  // позиция сервера теперь такая, следующие broadcast'ы будут нести её же.
  lastPositionPushSeconds = payload.state.position_seconds;
  b.applyClipsEnabled(payload.state.clips_enabled);
  // Сокет-репорты позиции несут ту же очередь — не пересоздаём массив,
  // чтобы список очереди не перерисовывался на каждый репорт.
  const nextQueue = sortQueue(payload.queue ?? []);
  if (!sameQueue(nextQueue, b.getQueue())) b.setQueue(nextQueue);
  b.setQueueLoaded(true);
  b.anchorPosition();
  queueMicrotask(() => {
    applyingServer = false;
  });
  b.syncContextWithSource();
}

/**
 * Ответ своей команды, не меняющей транспорт (repeat/shuffle/clips), на
 * активном устройстве: координация (версия, режимы, очередь) — из сервера,
 * а трек/позиция/is_playing — локальные. Force-подмена пересаживала якорь
 * на серверный замер позиции (последний репорт, до 10 с назад) — движок
 * отматывал элемент, и каждый клик shuffle дёргал звук (баг 11). Свои
 * команды по сокету и так глушатся эхо-фильтром роутера. Пульт — зеркало:
 * полная подмена.
 */
export function applyCommandState(payload: PlayerStatePayload): void {
  const b = requireBridge();
  if (serverStateApplied && b.isActiveDevice()) applyServerStateMerged(payload);
  else applyServerState(payload, { force: true });
}

/**
 * Сокет-ивент playback.state.updated (эхо и дедуп уже отсеял роутер):
 * пейлоад — тот же JSON, что GET /player (state + queue, api.md §17).
 * Активное устройство — источник истины воспроизведения: координацию
 * (версию, очередь, режимы, активное устройство) берём с сервера, а свой
 * трек/позицию/is_playing протухшим замером не подменяем — ивент шлётся
 * и по регистрации устройства, с позицией последнего репорта, и её
 * применение дёргало бы звук назад. Транспорт совпал и позиция в стейте —
 * та, что мы сами отправляли (последний репорт/seek), — слияние. Позиция
 * чужая (пульт seek'нул/поставил паузу) или транспорт не совпал — целиком
 * через applyServerState, который и нормализует дифф транспорта/позиции
 * в команды ядру (8e): драйвер исполняет эффекты ядра, без вотчеров стора.
 */
export function applySocketState(payload: PlayerStatePayload): void {
  const b = requireBridge();
  if (!payload?.state) return;
  if (serverStateApplied && payload.state.version <= b.getState().version) return;
  if (serverStateApplied && b.isActiveDevice()) {
    // Офлайн-сессия (баг 78): серверный стейт протух ещё до офлайна — ни
    // один broadcast в микро-онлайн (автопауза по потере presence, чужой
    // репорт, смена трека) не подменяет локальный транспорт и не сжигает
    // расхождение: текущим становился волновой (нескачанный) трек, а
    // clearOfflineSession в полной подмене снимал защиту resync. Та же
    // вилка, что в resync (offlineLocal).
    if (isOfflineSession()) {
      applyServerStateMerged(payload);
      return;
    }
    const mine = b.getState();
    const theirs = payload.state;
    const sameTrack = sameSnapshot(theirs.current_snapshot, mine.current_snapshot);
    const sameTransport = theirs.is_playing === mine.is_playing && sameTrack;
    // Позиция, которую мы сами отправляли (репорт/seek), а штамп сервер
    // свежит при любом broadcast'е: по штампу такой ивент не отличить
    // от чужой команды, а force-применение отматывало играющий элемент
    // к округлённому репорту («буксование»). Вычисляем ДО applyServerState:
    // полная подмена перезаписывает lastPositionPushSeconds серверной позицией.
    const ownPosition =
      lastPositionPushSeconds == null || Math.abs(theirs.position_seconds - lastPositionPushSeconds) <= 1.5;
    debugLog('server-sync', `socket: ${sameTransport && ownPosition ? 'merged' : 'force + команды ядру'}`, {
      sameTrack,
      sameTransport,
      ownPosition,
      position: theirs.position_seconds,
      push: lastPositionPushSeconds,
      version: theirs.version,
    });
    if (sameTransport && ownPosition) {
      applyServerStateMerged(payload);
      return;
    }
  }
  applyServerState(payload);
}
