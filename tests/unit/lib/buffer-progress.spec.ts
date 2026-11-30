import { describe, expect, it } from 'vitest';
import { resumeBufferPercent, timeInBuffered, type ResumeFrag } from '@/lib/buffer-progress';

const video = (loaded: number, total = 1000): ResumeFrag => ({ start: 10, end: 15, loaded, total });
const audio = (loaded: number, total = 1000): ResumeFrag => ({ start: 10, end: 15, loaded, total });

describe('lib/buffer-progress', () => {
  it('плейхед в буфере — процента нет', () => {
    expect(timeInBuffered(12, [{ start: 0, end: 20 }])).toBe(true);
    expect(resumeBufferPercent(12, [{ start: 0, end: 20 }], [video(0)])).toBeNull();
  });

  it('без плейлиста числа нет, известный размер без байтов — ноль', () => {
    expect(resumeBufferPercent(12, [], null)).toBeNull();
    expect(resumeBufferPercent(12, [], [video(0)])).toBe(0);
  });

  it('доля байт, а не «сегмент закрыт или нет»', () => {
    expect(resumeBufferPercent(12, [], [video(420)])).toBe(42);
    // Видео большое и уже на половине, аудио короткое и пустое — не ровно 50.
    expect(resumeBufferPercent(12, [], [video(800, 1000), audio(0, 100)])).toBe(73);
  });

  it('сегменты скачаны, а позиция всё ещё вне буфера — 100', () => {
    expect(resumeBufferPercent(12, [{ start: 0, end: 10 }], [video(1000), audio(1000)])).toBe(100);
  });

  it('сегмент, в который позиция не попала, не считается', () => {
    const other: ResumeFrag = { start: 0, end: 10, loaded: 0, total: 1000 };
    expect(resumeBufferPercent(12, [], [other, video(500)])).toBe(50);
  });

  it('стык сегментов принадлежит следующему', () => {
    const next: ResumeFrag = { start: 15, end: 20, loaded: 250, total: 1000 };
    expect(resumeBufferPercent(15, [], [video(1000), next])).toBe(25);
  });

  it('перемотка без совпавшего таймкода берёт сегмент, который уже качается', () => {
    const live: ResumeFrag = { start: 40, end: 45, loaded: 250, total: 1000, live: true };
    expect(resumeBufferPercent(12, [], [live])).toBe(25);
  });
});
