import { usePlayerStore } from '@/player/runtime/store';
import { snapshotKey } from '@/player/core/transitions';
import { seek } from '@/player/adapters/ui';

/**
 * Удержание перемотки на руле/гарнитуре. Пока кнопку держат, система шлёт
 * поток повторов seekforward/seekbackward (ACTION_FAST_FORWARD/REWIND):
 * молчание дольше RELEASE_GAP_MS между повторами — кнопку отпустили.
 * Шаг растёт с длительностью удержания: 2 с → 4 → 8 … до 30 с за тик —
 * «чем дольше держишь, тем быстрее». Звук не глушим: элемент реально
 * скачет по треку, слышно, куда мотаем. Любая другая команда (play,
 * next, seek с пульта) и смена трека обрывают перемотку.
 */

const TICK_MS = 250;
const BASE_STEP_SECONDS = 2;
/** Удвоение шага каждые столько миллисекунд удержания. */
const RAMP_EVERY_MS = 2_000;
const MAX_STEP_SECONDS = 30;
/** Молчание между событиями кнопки дольше этого — отпустили. */
const RELEASE_GAP_MS = 600;

let timer: ReturnType<typeof setInterval> | null = null;
let direction: 1 | -1 | null = null;
let startedAt = 0;
let lastEventAt = 0;
/** Ключ трека на старте: смена трека (ended сам дошёл, пульт переключил)
 *  обрывает перемотку — проверяем в тике, без глобального вотчера. */
let trackKey: string | null = null;

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
  direction = null;
  trackKey = null;
}

/** Любая другая медиа-команда обрывает перемотку (зовут обработчики). */
export function stopMediaScrub() {
  stop();
}

/** Очередное событие seekforward (1) / seekbackward (-1) с кнопки. */
export function noteMediaScrub(dir: 1 | -1) {
  const now = Date.now();
  if (direction !== dir) {
    stop();
    direction = dir;
    startedAt = now;
    const current = usePlayerStore().effectiveCurrent;
    trackKey = current ? snapshotKey(current) : null;
    timer = setInterval(tick, TICK_MS);
  }
  lastEventAt = now;
}

function stepSeconds(now: number): number {
  const ramp = Math.floor((now - startedAt) / RAMP_EVERY_MS);
  return Math.min(MAX_STEP_SECONDS, BASE_STEP_SECONDS * 2 ** ramp);
}

/** Тик удержания: шаг от текущей позиции через UI-адаптер; у краёв — стоп. */
function tick() {
  const now = Date.now();
  if (now - lastEventAt > RELEASE_GAP_MS) {
    stop();
    return;
  }
  const player = usePlayerStore();
  const snap = player.effectiveCurrent;
  const duration = snap && (snap.type === 'track' || snap.type === 'video') ? (snap.duration_ms ?? 0) / 1000 : 0;
  if (!snap || !duration || (trackKey != null && snapshotKey(snap) !== trackKey)) {
    stop();
    return;
  }
  const position = player.positionSeconds;
  const next = position + (direction ?? 1) * stepSeconds(now);
  if (next >= duration) {
    // Вплотную до конца: элемент доигрывает край — ended сам переключит.
    seek(duration);
    stop();
    return;
  }
  if (next <= 0) {
    seek(0);
    stop();
    return;
  }
  seek(next);
}
