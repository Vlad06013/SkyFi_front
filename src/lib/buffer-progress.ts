/**
 * Доля закачки до продолжения воспроизведения (баг 72: процент врал).
 * Спиннер горит, когда плейхед вне буфера. «100%» раньше значило «докачался
 * сегмент, который мог быть не тем, что держит плейхед» — отсюда честные
 * сотки в дыре и вечное ожидание. Теперь процент — доля байтов сегментов,
 * закрывающих ПУТЬ от плейхеда до точки, где воспроизведение сможет
 * продолжиться (конец ближайшего буферного куска впереди): путь закрыт —
 * 100% совпадает с реальным resume. null — позиция уже в буфере (спиннеру
 * нечего считать) либо делить не на что. 0 — размер известен, байтов нет.
 * Сегменты видео и его аудио считаются вместе: одно без другого не играет.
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
  // Точка resume: конец ближайшего куска буфера впереди плейхеда. Сегменты
  // от плейхеда до неё — это и есть дыра, которую закрывает закачка.
  const ahead = ranges
    .filter((range) => range.end > time + JOIN_SEC)
    .sort((a, b) => a.start - b.start)[0];
  const target = ahead ? ahead.end : null;
  const onPath = (frag: ResumeFrag) =>
    (frag.start <= time && time < frag.end) ||
    (target != null && frag.end > time + JOIN_SEC && frag.start < target);
  let chosen = frags.filter(onPath);
  if (!chosen.length) {
    // Плейлист ещё не пересчитал секунду (перемотка): считаем то, что реально грузится.
    chosen = frags.filter((frag) => frag.live);
  }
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
