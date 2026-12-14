import type { VideoStream } from '@/api/videos';
import { debugLog } from '@/lib/debug-log';

/**
 * Лестница качеств клипа (src/player/runtime/clips): какие пункты селекта
 * показываем и как клампить выбор пользователя, когда желаемое качество
 * недоступно в текущем источнике. Чистые функции: реактивность и персист
 * выбора остаются в сторе, там же решается, КОГДА клампить.
 */

/**
 * Пункты селекта качества: в HLS-режиме — высоты из манифеста, иначе базовая
 * лестница, дополненная качествами прогрессив-списка get-url. По убыванию.
 */
export function clipQualityOptions(
  ladder: number[],
  streams: VideoStream[],
  hlsHeights: number[],
): number[] {
  if (hlsHeights.length) return [...new Set(hlsHeights)].sort((a, b) => b - a);
  const qualities = new Set([...ladder, ...streams.map((stream) => stream.quality)]);
  return [...qualities].sort((a, b) => b - a);
}

/**
 * Прогрессив-режим (get-url без hls): выбранное качество вне списка потоков
 * → максимум из списка. Списка нет — выбор не трогаем.
 */
export function clampQualityToStreams(quality: number, streams: VideoStream[]): number {
  const qualities = streams.map((stream) => stream.quality);
  if (qualities.length && !qualities.includes(quality)) {
    const clamped = Math.max(...qualities);
    debugLog('clips', 'качество недоступно, кламп к максимуму', { wanted: quality, got: clamped });
    return clamped;
  }
  return quality;
}

/**
 * Высоты из разобранного манифеста: дедуп по убыванию — пункты селекта.
 * Возвращает и кламп выбора: желаемое качество недоступно → максимум из
 * манифеста. Пустой манифест — выбор не трогаем.
 */
export function normalizeHlsHeights(heights: number[], quality: number): { heights: number[]; quality: number } {
  const sorted = [...new Set(heights)].sort((a, b) => b - a);
  if (sorted.length && !sorted.includes(quality)) {
    debugLog('clips', 'качество нет в манифесте, кламп к высшей высоте', { wanted: quality, got: sorted[0] });
    return { heights: sorted, quality: sorted[0] };
  }
  return { heights: sorted, quality };
}
