import { onScopeDispose, ref, watch } from 'vue';
import { bufferAheadSeconds } from '@/lib/buffer-ranges';
import { resumeBufferPercent, timeInBuffered } from '@/lib/buffer-progress';
import { snapshotKey } from '@/player/core/transitions';
import { hlsResumeFrags } from '@/player/drivers/video/hls-driver';
import { getClipVideoElement } from '@/player/drivers/elements';
import { useOnlineStore } from '@/stores/online';
import { usePlayerStore } from '@/player/runtime/store';

/**
 * Видео-буфер (src/player/drivers/video): флаги и факты о буфере клипа —
 * спиннер буферизации, процент сегмента на позиции, чистые проверки
 * элемента (ranges, наличие данных на плейхеде). Состоянием кадра и
 * потоков не владеет: решает video-driver, сюда приходят за фактами.
 */

/** Элемент клипа ждёт данные при включённом воспроизведении — спиннер поверх видео. */
export const clipBuffering = ref(false);
/** Процент сегментов, которые держат плейхед. null — не закачка (уже в буфере или плейлиста нет). */
export const clipBufferPercent = ref<number | null>(null);

/** Список буферных диапазонов элемента в виде массива — для timeInBuffered/resumeBufferPercent. */
export function bufferedRanges(el: HTMLVideoElement): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  for (let index = 0; index < el.buffered.length; index += 1) {
    ranges.push({ start: el.buffered.start(index), end: el.buffered.end(index) });
  }
  return ranges;
}

/** Плейхед уже в скачанном куске: HAVE_FUTURE_DATA или попадание в buffered. */
export function playheadHasData(el: HTMLVideoElement): boolean {
  if (el.readyState >= 3) return true;
  return timeInBuffered(el.currentTime, bufferedRanges(el));
}

/** Доля байт сегментов на текущей позиции. Пока спиннер горит, байты
 *  приходят без timeupdate — опрашиваем stats сегментов. */
export function publishBufferPercent(): void {
  const el = getClipVideoElement();
  if (!clipBuffering.value || !el) {
    clipBufferPercent.value = null;
    return;
  }
  clipBufferPercent.value = resumeBufferPercent(el.currentTime, bufferedRanges(el), hlsResumeFrags());
}

let bufferPercentArmed = false;
let bufferPercentTimer: ReturnType<typeof setInterval> | null = null;

/**
 * Счётчик процента буфера: пока спиннер горит, крутим опрос сегментов.
 * Одноразовая постановка на scope, как было в composable — HMR и повторные
 * входы не дублируют таймер.
 */
export function useVideoBufferMeter(): void {
  if (bufferPercentArmed) return;
  bufferPercentArmed = true;
  watch(clipBuffering, (on) => {
    if (bufferPercentTimer != null) {
      clearInterval(bufferPercentTimer);
      bufferPercentTimer = null;
    }
    if (!on) {
      clipBufferPercent.value = null;
      return;
    }
    publishBufferPercent();
    bufferPercentTimer = setInterval(publishBufferPercent, 100);
  });
  onScopeDispose(() => {
    if (bufferPercentTimer != null) {
      clearInterval(bufferPercentTimer);
      bufferPercentTimer = null;
    }
    bufferPercentArmed = false;
  });
}

/** Клип встал без сети и впереди нет буфера — не путать с естественным концом ролика. */
export function offlineClipBufferDead(el: HTMLVideoElement): boolean {
  if (useOnlineStore().isOnline !== false) return false;
  if (Number.isFinite(el.duration) && el.currentTime > 0.5 && el.duration - el.currentTime < 1.5) return false;
  return bufferAheadSeconds(el.buffered, el.currentTime) <= 0.75;
}

/**
 * Плейхед в дыре перед уже скачанным куском: элемент на паузе дыру не
 * перепрыгивает (у hls.js допуск в этом состоянии 0) и ждёт, хотя играть
 * уже можно. Короткий зазор в начале ролика — подтягиваем время к данным.
 * resumePending — драйвер ещё не отыграл seek (resumeAt != null): не трогаем.
 */
export function catchBufferedStart(
  store: ReturnType<typeof usePlayerStore>,
  el: HTMLVideoElement,
  resumePending: boolean,
): boolean {
  if (!store.state.is_playing || !store.clipActive || resumePending) return false;
  if (!el.buffered.length) return false;
  const time = el.currentTime;
  for (let index = 0; index < el.buffered.length; index += 1) {
    const start = el.buffered.start(index);
    const end = el.buffered.end(index);
    if (start <= time + 0.25 && time < end) return false;
    const hole = start - time;
    if (hole > 0.2 && hole < 2) {
      el.currentTime = start;
      return true;
    }
  }
  return false;
}

/** Кадр стоит, пока элемент ждёт данные — ползунок не тикает вперёд. */
export function holdProgressWhileBuffering(
  store: ReturnType<typeof usePlayerStore>,
  el: HTMLVideoElement,
  appliedKey: string | null,
) {
  if (!store.state.is_playing || !store.clipActive) return;
  const snap = store.clipPlaybackVideo;
  if (!snap || snapshotKey(snap) !== appliedKey) return;
  store.setPlaybackStalled(true, el.currentTime);
}
