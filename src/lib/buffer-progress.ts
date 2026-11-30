/**
 * Доля закачки до продолжения воспроизведения.
 * Спиннер горит, когда плейхед вне буфера. Процент — уже пришедшие байты
 * сегментов на этой позиции (видео и его аудио), знаменатель — их размер.
 * Не длительность: иначе «видео доехало, аудио нет» всегда даёт ровно 50,
 * и ход одного сегмента не виден. null — позиция уже в буфере, либо размера
 * ещё нет и делить не на что. 0 — размер известен, байтов нет.
 */

/** Стык диапазонов: hls.js клеит фрагменты вплотную, currentTime стоит на волоске. */
const JOIN_SEC = 0.3;
const END_SLACK_SEC = 0.05;

export interface ResumeFrag {
  start: number;
  end: number;
  /** Уже принятые байты тела. */
  loaded: number;
  /** Content-Length или оценка по битрейту. 0 — размера ещё нет. */
  total: number;
  /** Грузится сейчас, а таймкод плейлиста с плейхедом ещё не совпал. */
  live?: boolean;
}

export function timeInBuffered(time: number, ranges: Array<{ start: number; end: number }>): boolean {
  if (!Number.isFinite(time)) return false;
  return ranges.some((range) => range.start - JOIN_SEC <= time && time <= range.end + END_SLACK_SEC);
}

export function resumeBufferPercent(
  time: number,
  ranges: Array<{ start: number; end: number }>,
  frags: ResumeFrag[] | null,
): number | null {
  if (timeInBuffered(time, ranges)) return null;
  if (!frags) return null;
  const overlapping = frags.filter((frag) => frag.start <= time && time < frag.end);
  // Перемотка: плейлист ещё не попал в новую секунду, но сегмент уже качается.
  const chosen = overlapping.length > 0 ? overlapping : frags.filter((frag) => frag.live);
  if (chosen.length === 0) return null;
  let loaded = 0;
  let total = 0;
  for (const frag of chosen) {
    if (frag.total <= 0) continue;
    loaded += Math.min(frag.total, Math.max(0, frag.loaded));
    total += frag.total;
  }
  if (total <= 0) return null;
  return Math.round((loaded / total) * 100);
}
