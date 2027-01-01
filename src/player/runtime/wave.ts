import { watch } from 'vue';
import * as waveApi from '@/api/wave';
import { debugLog } from '@/lib/debug-log';
import { snapshotKey } from '@/player/core/transitions';
import { isApplyingServer } from '@/player/runtime/server-sync';
import type { AnySnapshot, EchoFields, PlaySource, PlayerStateView, WaveItem } from '@/types';

/**
 * Волна в рантайме плеера (шаг 9c): вход по окну, выбор и автопереход
 * станций, инвалидация окна по сокету и фидбек непрослушанного трека
 * (сердечко / 70% прогресса / скип при уходе). Чистые правила фидбека
 * переехали из lib/wave-feedback.ts, обвязка waveApi и учёт захода —
 * из stores/player.ts. Стор плеера модуль не импортирует (мост ниже).
 */

/** Доля трека, после которой непрослушанный заход считается лайком. */
export const WAVE_LIKE_RATIO = 0.7;

/**
 * Одно прослушивание трека волны. Фидбек только если на входе
 * трек был played=false: по уже звучавшим можно листать без реакций.
 */
export interface WaveListen {
  unplayed: boolean;
  /** Лайк в этом заходе. */
  liked: boolean;
  /** Дизлайк в этом заходе (убрали из избранного). */
  disliked: boolean;
  sent: 'like' | 'skip' | null;
  /** Звук реально шёл на этом устройстве. Серверный is_playing не считается. */
  heard: boolean;
  /** Прогресс (0..1) в момент, когда звук впервые пошёл. */
  heardRatio: number;
}

/** Лайк по сердечку или скип по дизлайку. Повтор того же типа не шлём. */
export function feedbackOnFavorite(listen: WaveListen, added: boolean): 'like' | 'skip' | null {
  if (!listen.unplayed) return null;
  if (added) return listen.sent === 'like' ? null : 'like';
  return listen.sent === 'skip' ? null : 'skip';
}

/**
 * Порог 70%, пока звук реально идёт и на старте звука порог ещё не был пройден.
 * Позиция из серверного «play» без нашего прослушивания лайк не шлёт.
 */
export function feedbackOnProgress(listen: WaveListen, ratio: number): 'like' | null {
  if (!listen.heard || !listen.unplayed || listen.sent || listen.disliked) return null;
  if (listen.heardRatio > WAVE_LIKE_RATIO) return null;
  return ratio > WAVE_LIKE_RATIO ? 'like' : null;
}

/**
 * Уход с трека. Уже отправленная реакция не дублируется.
 * Иначе лайк (сердечко или больше 70%), иначе скип (дизлайк или короче 70%).
 */
export function feedbackOnLeave(listen: WaveListen, ratio: number): 'like' | 'skip' | null {
  if (!listen.heard || !listen.unplayed || listen.sent) return null;
  if (listen.disliked) return 'skip';
  if (listen.liked || ratio > WAVE_LIKE_RATIO) return 'like';
  return 'skip';
}

/** Обратная связь со стором плеера: запуск треков, контекст и факты звука. */
export interface WaveRuntimeBridge {
  getState(): PlayerStateView;
  play(snapshot: AnySnapshot, source: PlaySource, opts?: { contextItems?: AnySnapshot[] }): Promise<void>;
  /** Сбросить ключ контекста волны и перечитать окно по указателю. */
  reloadWaveContext(): void;
  isActiveDevice(): boolean;
  isAudioPlaying(): boolean;
  /** Прогресс текущего трека, 0..1. */
  getProgressRatio(): number;
  getPositionSeconds(): number;
  withDevice<T>(run: (fields: EchoFields) => Promise<T>): Promise<T | null>;
  toastError(cause: unknown, fallback: string): void;
  toastUnregistered(): void;
}

let bridge: WaveRuntimeBridge | null = null;

function requireBridge(): WaveRuntimeBridge {
  if (!bridge) throw new Error('wave: initPlayerWave не вызван');
  return bridge;
}

// Фидбек волны только с непрослушанного захода. Прослушанные можно
// листать быстро — реакции на них нет.
let waveListen: (WaveListen & { key: string; trackId: string }) | null = null;
let stationAbort: AbortController | null = null;

/** Инициализация моста при создании стора; сбрасывает модульное состояние. */
export function initPlayerWave(next: WaveRuntimeBridge): void {
  bridge = next;
  resetPlayerWave();
}

/** Сброс захода и отмена летящего выбора станции (logout / новый стор). */
export function resetPlayerWave(): void {
  stationAbort?.abort();
  stationAbort = null;
  waveListen = null;
}

/** Ивент playback.wave.updated: окно выросло — заменяем копию, воспроизведение не трогаем. */
export function invalidateWave(): void {
  if (requireBridge().getState().play_source === 'wave') bridge?.reloadWaveContext();
}

/** Первый непрослушанный трек окна. Прослушанное в списке остаётся — назад только вручную. */
async function playWaveWindow(items: WaveItem[]): Promise<void> {
  const start = items.find((item) => !item.played);
  if (!start) return;
  await requireBridge().play(waveApi.waveSnapshot(start), 'wave', {
    contextItems: items.map(waveApi.waveSnapshot),
  });
}

/** Вход в волну с главной: окно на сервере, играем первый непрослушанный трек. true — волна встала. */
export async function joinWave(): Promise<boolean> {
  try {
    await playWaveWindow(await waveApi.fetchWaveWindow());
    return true;
  } catch (cause) {
    requireBridge().toastError(cause, 'Не удалось включить волну');
    return false;
  }
}

/**
 * Плитка или «Встряхнуть». Сервер заменяет цепочку; играем её так же,
 * как вход в волну. false — команда не прошла, подсветку плитки надо вернуть.
 * Каждый выбор обрывает ещё летящий POST прежнего: тап по следующей
 * станции не ждёт ответа текущей.
 */
export async function selectWaveStation(stationId: string): Promise<boolean> {
  const b = requireBridge();
  stationAbort?.abort();
  const controller = new AbortController();
  stationAbort = controller;
  try {
    const items = await b.withDevice((fields) => waveApi.postWaveStation(stationId, fields, controller.signal));
    if (stationAbort !== controller) return false;
    if (!items) {
      b.toastUnregistered();
      return false;
    }
    await playWaveWindow(items);
    return true;
  } catch (cause) {
    // Перебит более новым выбором — тихо: состоянием уже владеет он.
    if (controller.signal.aborted) return false;
    b.toastError(cause, 'Не удалось включить станцию');
    return false;
  }
}

/**
 * Конечная станция волны: окно выпрослушано целиком — автопереход на
 * следующую станцию списка плиток (по кругу), а не фолбэк в избранное.
 * false — переключиться не вышло, шаг достаётся обычному фолбэку.
 */
export async function advanceWaveStation(): Promise<boolean> {
  try {
    const catalog = await waveApi.fetchWaveStations();
    const nextId = waveApi.nextWaveStationId(catalog, waveApi.waveStationId.value || catalog.current_id);
    const next = waveApi.waveStationById(catalog, nextId);
    if (!next) return false;
    // Пилюля и спиннер — как при ручном выборе: переключение видно сразу.
    const epoch = waveApi.waveStationEpoch.value;
    const prevId = waveApi.waveStationId.value;
    const prevName = waveApi.waveStationName.value;
    waveApi.waveStationId.value = next.id;
    waveApi.waveStationName.value = next.name;
    waveApi.waveStationPending.value = next.id;
    const ok = await selectWaveStation(next.id);
    // Пока летел ответ, пользователь мог сам выбрать станцию —
    // состоянием владеет его выбор: чужой откат не делаем.
    if (waveApi.waveStationEpoch.value !== epoch) return ok;
    if (!ok) {
      waveApi.waveStationId.value = prevId;
      waveApi.waveStationName.value = prevName;
    }
    if (waveApi.waveStationPending.value === next.id) waveApi.waveStationPending.value = null;
    debugLog('wave', 'автопереход станции', { from: prevId, to: next.id, ok });
    return ok;
  } catch {
    return false;
  }
}

function noteWaveHeard(): void {
  const listen = waveListen;
  const b = requireBridge();
  if (!listen || listen.heard || !b.isAudioPlaying()) return;
  listen.heard = true;
  listen.heardRatio = b.getProgressRatio();
}

function postWaveFeedback(type: 'like' | 'skip'): void {
  const listen = waveListen;
  if (!listen) return;
  listen.sent = type;
  waveApi.markWaveTrackKey(listen.key);
  debugLog('wave', 'фидбек', { key: listen.key, type });
  if (!listen.trackId) return;
  void waveApi.sendWaveFeedback(listen.trackId, type, requireBridge().getPositionSeconds()).catch(() => undefined);
}

/** Закрыть текущий заход при смене трека/источника: уход < 70% без лайка — скип. */
export function finishWaveListen(): void {
  const listen = waveListen;
  waveListen = null;
  if (!listen || !bridge) return;
  const type = feedbackOnLeave(listen, bridge.getProgressRatio());
  if (!type) return;
  waveListen = listen;
  postWaveFeedback(type);
  waveListen = null;
}

/** Лайк или дизлайк текущего непрослушанного трека волны. */
export function noteWaveFavorite(snapshot: AnySnapshot, added: boolean): void {
  if (!waveListen || snapshotKey(snapshot) !== waveListen.key) return;
  const type = feedbackOnFavorite(waveListen, added);
  if (!type) return;
  waveListen.liked = added;
  waveListen.disliked = !added;
  postWaveFeedback(type);
}

function adoptWaveListen(): void {
  const b = requireBridge();
  const snapshot = b.getState().current_snapshot;
  if (!snapshot || b.getState().play_source !== 'wave') {
    waveListen = null;
    return;
  }
  const key = snapshotKey(snapshot);
  if (waveListen?.key === key) return;
  waveListen = {
    key,
    trackId: snapshot.source_id,
    unplayed: !waveApi.isWaveTrackPlayed(snapshot),
    liked: false,
    disliked: false,
    sent: null,
    heard: false,
    heardRatio: 0,
  };
  noteWaveHeard();
}

/**
 * Подписки учёта прослушивания волны (зовётся один раз из стора).
 * Реактивность идёт от геттеров моста, читающих ref/computed стора.
 */
export function bindWaveFeedback(): void {
  const b = requireBridge();
  watch(
    () => [b.getState().play_source, b.getState().current_snapshot ? snapshotKey(b.getState().current_snapshot!) : ''] as const,
    () => adoptWaveListen(),
    { immediate: true },
  );

  watch(
    () => b.isAudioPlaying(),
    (playing) => {
      if (playing) noteWaveHeard();
    },
  );

  watch(
    () => b.getProgressRatio(),
    (ratio) => {
      if (isApplyingServer() || !waveListen || !b.isActiveDevice() || !b.isAudioPlaying()) return;
      if (feedbackOnProgress(waveListen, ratio) !== 'like') return;
      postWaveFeedback('like');
    },
  );
}
