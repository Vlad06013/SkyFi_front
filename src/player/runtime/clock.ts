import { computed, ref } from 'vue';
import * as playerApi from '@/api/player';
import { debugLog } from '@/lib/debug-log';
import { dispatchPlayerCommand } from '@/player/runtime/dispatcher';
import { getLastPositionPushSeconds, setLastPositionPushSeconds } from '@/player/runtime/server-sync';
import { isOfflinePlayback, isOfflinePlayable, markOfflineSession } from '@/player/runtime/session';
import type { EchoFields, PlayerStatePayload, PlayerStateView } from '@/types';

/**
 * Часы позиции плеера (runtime): якорь, экстраполяция между репортами
 * пульта, 1-секундный тикер периодического репорта активного устройства
 * и seek с отложенным коммитом на сервер. Переехало из stores/player.ts
 * (шаг 9b). Модуль не импортирует стор: стейт и сетевые помощники
 * приходят через PlayerClockBridge (initPlayerClock при создании стора).
 */

/** Период репорта позиции с активного устройства (api.md §5, план §3). */
export const POSITION_REPORT_INTERVAL_MS = 10_000;

/** Пауза после последнего движения ползунка, через которую seek уходит на сервер. */
export const SEEK_COMMIT_DELAY_MS = 300;

/** Обратная связь со стором плеера: часы не владеют стейтом и регистрацией устройства. */
export interface PlayerClockBridge {
  getState(): PlayerStateView;
  /** Записать позицию в стейт (целые секунды). */
  setPositionSeconds(seconds: number): void;
  /** Длительность эффективного снапшота (трек или клип), секунды. */
  getDurationSeconds(): number;
  isActiveDevice(): boolean;
  canCommand(): boolean;
  isServerUnreachable(cause: unknown): boolean;
  withDevice<T>(run: (fields: EchoFields) => Promise<T>): Promise<T | null>;
  applyServerStateMerged(payload: PlayerStatePayload): void;
  toastError(cause: unknown, fallback: string): void;
}

let bridge: PlayerClockBridge | null = null;

function requireBridge(): PlayerClockBridge {
  if (!bridge) throw new Error('clock: initPlayerClock не вызван');
  return bridge;
}

/** Якорь позиции (целые секунды) и момент его установки. */
const anchor = ref(0);
let anchorAt = Date.now();
/** Тик тикера: двигает экстраполяцию пульта между серверными замерами. */
const nowTick = ref(Date.now());
let positionTimer: ReturnType<typeof setInterval> | null = null;

/** Периодический репорт позиции — намеренно бродкастит пультам (сверка А, 2026-11-23). */
let lastReportAt = 0;
/** Свой ориентир для периодичности: слияние по владению position_seconds не
 *  пересаживает, сравнивать с ним было бы «отставанием от протухшего замера». */
let lastReportedSeconds = 0;

let seekCommitTimer: ReturnType<typeof setTimeout> | null = null;
let pendingSeekSeconds: number | null = null;

/**
 * Инициализация моста при создании стора. Сбрасывает модульное состояние:
 * в приложении стор один, в тестах новый стор = новые часы (урок шага 4).
 */
export function initPlayerClock(next: PlayerClockBridge): void {
  bridge = next;
  resetPlayerClock();
}

/** Полный сброс часов (logout / новый стор): таймеры, репорты, якорь из стейта. */
export function resetPlayerClock(): void {
  cancelPendingSeek();
  stopPositionTicker();
  lastReportedSeconds = 0;
  lastReportAt = 0;
  anchor.value = bridge?.getState().position_seconds ?? 0;
  anchorAt = Date.now();
}

/** Экстраполяция: якорь пересаживаем на серверную позицию (целые секунды). */
export function anchorPosition(): void {
  anchor.value = Math.round(requireBridge().getState().position_seconds);
  anchorAt = Date.now();
}

/** Принудительно зафиксировать якорь на секунде (стоп-кадр буфера/столл). */
export function freezePositionAt(seconds: number): void {
  anchor.value = Math.max(0, Math.round(seconds));
  anchorAt = Date.now();
}

/** Актуальная позиция из аудио/видео-элемента: переустанавливает якорь (целые секунды). */
export function anchorFromAudio(seconds: number): void {
  anchor.value = Math.round(seconds);
  anchorAt = Date.now();
}

/** Позиция в целых секундах.
 *  Активное устройство показывает только то, что сообщил элемент
 *  (timeupdate → anchorFromAudio). Часы сами по себе не тикают: событие
 *  playing залипает, пока клип ещё не отдал ни кадра, и полоса росла
 *  в тишине без звука и без HLS. Пульт своего потока не имеет — его
 *  зеркало идёт по часам между репортами. */
export const extrapolatedPosition = computed(() => {
  if (!bridge) return anchor.value;
  if (!bridge.getState().is_playing) return anchor.value;
  if (bridge.isActiveDevice()) return anchor.value;
  // Кламп снизу: между применением якоря и ближайшим тиком тикера
  // nowTick ещё отстоит от anchorAt — floor давал бы −1 и позиция
  // на секунду прыгала назад.
  return anchor.value + Math.max(0, Math.floor((nowTick.value - anchorAt) / 1000));
});

/** Экстраполированная позиция в секундах — для ползунка, времён и синхротекста. */
export const positionSeconds = computed(() => Math.max(0, extrapolatedPosition.value));

/** Локальная позиция в стейт (целые секунды): иначе сырой position_seconds
 *  (последний seek/репорт) устаревает, и пауза/слияние прыгали на него. */
export function writeLocalPosition(): void {
  requireBridge().setPositionSeconds(Math.round(extrapolatedPosition.value));
}

/** Есть ли отложенный seek, ждущий конца драга (диагностика net-log). */
export function hasPendingSeek(): boolean {
  return pendingSeekSeconds != null;
}

/** Запуск 1-секундного тикера (под сессией): двигает часы пульта и шлёт репорт активного. */
export function startPositionTicker(): void {
  stopPositionTicker();
  positionTimer = setInterval(() => {
    nowTick.value = Date.now();
    const b = requireBridge();
    if (b.canCommand() && b.isActiveDevice() && b.getState().is_playing && !isOfflinePlayback()) {
      void reportPosition();
    }
  }, 1000);
}

/** Остановка тикера (logout/teardown). */
export function stopPositionTicker(): void {
  if (positionTimer) {
    clearInterval(positionTimer);
    positionTimer = null;
  }
}

/** Периодический репорт позиции активного устройства на сервер (api.md §5). */
async function reportPosition(): Promise<void> {
  const b = requireBridge();
  const now = Date.now();
  if (now - lastReportAt < POSITION_REPORT_INTERVAL_MS) return;
  const seconds = Math.round(extrapolatedPosition.value);
  if (Math.abs(seconds - lastReportedSeconds) < POSITION_REPORT_INTERVAL_MS / 1000) return;
  debugLog('clock', 'репорт позиции', { seconds, prev: lastReportedSeconds });
  lastReportAt = now;
  lastReportedSeconds = seconds;
  const prevPush = getLastPositionPushSeconds();
  setLastPositionPushSeconds(seconds);
  try {
    // Ответ на свой репорт: координация из сервера, а position_seconds
    // пишем локальную точную — не округлённый серверный замер (протухает
    // на RTT). Иначе стейт застывает на 0/последнем seek'е, и пауза или
    // слияние по владению прыгают прогрессом назад, вплоть до старта песни.
    const payload = await b.withDevice((fields) => playerApi.seekTo(seconds, fields));
    if (!payload) return;
    b.applyServerStateMerged(payload);
    writeLocalPosition();
  } catch {
    setLastPositionPushSeconds(prevPush);
    /* следующий тик повторит */
  }
}

/** Отмена отложенного seek (пауза, смена трека, teardown): на сервер не уйдёт. */
export function cancelPendingSeek(): void {
  if (seekCommitTimer) {
    clearTimeout(seekCommitTimer);
    seekCommitTimer = null;
  }
  pendingSeekSeconds = null;
}

/** Коммит последнего seek на сервер после паузы драга (один запрос вместо десятков). */
function commitSeek(): void {
  seekCommitTimer = null;
  if (pendingSeekSeconds == null) return;
  // Бэк принимает только целые секунды (api.md §5).
  const seconds = Math.round(pendingSeekSeconds);
  pendingSeekSeconds = null;
  const b = requireBridge();
  if (!b.canCommand() || isOfflinePlayback()) return;
  const prevPush = getLastPositionPushSeconds();
  setLastPositionPushSeconds(seconds);
  void b.withDevice((fields) => playerApi.seekTo(seconds, fields)).catch((cause) => {
    // Позиция на бэк не доехала: метка «наша позиция у сервера» неверна,
    // иначе следующий housekeeping-ивент снялся бы как чужой seek.
    setLastPositionPushSeconds(prevPush);
    // Скачанное мотается локально и без бэка: офлайн-сессия, без тоста (баг 14).
    const current = b.getState().current_snapshot;
    if (current && isOfflinePlayable(current) && b.isServerUnreachable(cause)) {
      markOfflineSession();
      return;
    }
    b.toastError(cause, 'Не удалось перемотать');
  });
}

/** Локальный seek сразу через ядро и драйвер; на сервер — одним запросом после остановки драга. */
export function seek(seconds: number): void {
  const b = requireBridge();
  const max = b.getDurationSeconds();
  if (!max) return;
  // Целые секунды — как у бэка (api.md §5): миллисекундная точность
  // прогрессу не нужна, а дёргалась от неё он постоянно.
  const clamped = Math.round(Math.min(max, Math.max(0, seconds)));
  debugLog('clock', 'seek', { seconds: clamped });
  // Транспортный приказ элемента — через ядро и драйвер: локальный seek
  // обязан доехать до элемента даже < 2.5 с (мы источник правды своего
  // звука), драйвер дёргает элемент напрямую и решает край буфера офлайн.
  dispatchPlayerCommand({ type: 'seek', seconds: clamped });
  b.setPositionSeconds(clamped);
  anchorPosition();
  if (isOfflinePlayback()) markOfflineSession();
  // Драг шлёт десятки событий в секунду — на сервер уходит только последняя
  // позиция, через короткую паузу после отпускания. Пульт тоже шлёт seek —
  // бэк вещает команду на активное устройство.
  if (!b.canCommand()) return;
  pendingSeekSeconds = clamped;
  if (seekCommitTimer) clearTimeout(seekCommitTimer);
  seekCommitTimer = setTimeout(commitSeek, SEEK_COMMIT_DELAY_MS);
}

/** Seek по доле [0..1] длительности эффективного снапшота. */
export function seekRatio(ratio: number): void {
  seek(ratio * requireBridge().getDurationSeconds());
}
