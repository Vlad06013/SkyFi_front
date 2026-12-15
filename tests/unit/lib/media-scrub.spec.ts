import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { usePlayerStore } from '@/player/runtime/store';
import { noteMediaScrub, stopMediaScrub } from '@/lib/media-scrub';
import { keyboardTrackKey, releaseMediaTrackKey } from '@/player/adapters/media-keys';
import type { TrackSnapshot } from '@/types';

const track: TrackSnapshot = {
  type: 'track',
  source_type: 'yandex_music',
  source_id: 't1',
  title: 'трек',
  artists: [{ name: 'а' }],
  duration_ms: 200_000,
  cover_url: null,
  album: null,
  stream_url: null,
};

function playingPlayer(at = 30) {
  setActivePinia(createPinia());
  const player = usePlayerStore();
  player.state = { ...player.state, current_snapshot: track, is_playing: true, play_source: 'wave' };
  // Позиция на активном устройстве идёт от якоря — ставим через seek().
  player.seek(at);
  return player;
}

/** Держим кнопку: повторы идут каждый тик. */
function hold(ms: number, dir: 1 | -1 = 1) {
  const step = 250;
  for (let at = 0; at < ms; at += step) {
    vi.advanceTimersByTime(step);
    noteMediaScrub(dir);
  }
}

describe('lib/media-scrub: удержание перемотки', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    stopMediaScrub();
  });

  afterEach(() => {
    stopMediaScrub();
    vi.useRealTimers();
  });

  it('тики мотают вперёд, шаг растёт с удержанием', () => {
    const player = playingPlayer(30);
    noteMediaScrub(1);

    vi.advanceTimersByTime(250);
    noteMediaScrub(1); // удерживаем: поток повторов
    vi.advanceTimersByTime(250);
    noteMediaScrub(1);
    // 2 тика × 2 с = +4 с (шаг базовый)
    expect(player.state.position_seconds).toBe(34);

    hold(2_000); // рампа: после ~2 с удержания шаг удваивается
    const before = player.state.position_seconds;
    vi.advanceTimersByTime(250);
    noteMediaScrub(1);
    expect(player.state.position_seconds - before).toBeGreaterThanOrEqual(4);
  });

  it('молчание дольше порога — отпустили, тики прекращаются', () => {
    const player = playingPlayer(30);
    noteMediaScrub(1);
    vi.advanceTimersByTime(250);
    noteMediaScrub(1);
    expect(player.state.position_seconds).toBe(32);

    vi.advanceTimersByTime(1_000); // повторов нет — обрыв
    const stuck = player.state.position_seconds;
    vi.advanceTimersByTime(5_000);
    expect(player.state.position_seconds).toBe(stuck);
  });

  it('смена направления сбрасывает рампу', () => {
    const player = playingPlayer(100);
    noteMediaScrub(1);
    hold(6_000); // рампа вперёд до 8+ с/тик
    const forwardAt = player.state.position_seconds;

    noteMediaScrub(-1); // развернулись
    vi.advanceTimersByTime(250);
    noteMediaScrub(-1);
    // Первый тик назад — базовый шаг 2 с, не разогнанный.
    expect(forwardAt - player.state.position_seconds).toBe(2);
  });

  it('другая команда обрывает перемотку', () => {
    const player = playingPlayer(30);
    noteMediaScrub(1);
    vi.advanceTimersByTime(250);
    noteMediaScrub(1);
    stopMediaScrub();

    const stuck = player.state.position_seconds;
    vi.advanceTimersByTime(5_000);
    expect(player.state.position_seconds).toBe(stuck);
  });

  it('смена трека обрывает перемотку', () => {
    const player = playingPlayer(30);
    noteMediaScrub(1);
    vi.advanceTimersByTime(250);
    noteMediaScrub(1);
    expect(player.state.position_seconds).toBe(32);

    player.state = { ...player.state, current_snapshot: { ...track, source_id: 't2' } };
    player.seek(0);
    noteMediaScrub(1); // поток FF продолжается — но трек уже другой
    vi.advanceTimersByTime(250); // тик: ключ не сошёлся — стоп, без seek
    vi.advanceTimersByTime(5_000); // дальше только гэп-обрыв
    expect(player.state.position_seconds).toBe(0);
  });

  it('край трека: вперёд останавливается у конца, назад — у нуля', () => {
    const player = playingPlayer(199);
    noteMediaScrub(1);
    vi.advanceTimersByTime(250);
    noteMediaScrub(1);
    vi.advanceTimersByTime(250);
    noteMediaScrub(1);
    // Кламп у длительности, дальше тики не идут.
    expect(player.state.position_seconds).toBe(200);
    const stuck = player.state.position_seconds;
    vi.advanceTimersByTime(5_000);
    expect(player.state.position_seconds).toBe(stuck);

    player.seek(1);
    noteMediaScrub(-1);
    vi.advanceTimersByTime(250);
    noteMediaScrub(-1);
    vi.advanceTimersByTime(250);
    noteMediaScrub(-1);
    expect(player.state.position_seconds).toBe(0);
    const zero = player.state.position_seconds;
    vi.advanceTimersByTime(5_000);
    expect(player.state.position_seconds).toBe(zero);
  });
});

describe('lib/media-scrub: клавиатурные медиа-клавиши', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    stopMediaScrub();
    releaseMediaTrackKey();
    vi.advanceTimersByTime(1_000); // остыть от 400-мс троттлинга hardwareSkip
  });

  afterEach(() => {
    stopMediaScrub();
    releaseMediaTrackKey();
    vi.useRealTimers();
  });

  function ready() {
    setActivePinia(createPinia());
    const player = usePlayerStore();
    player.state = { ...player.state, current_snapshot: track, is_playing: true, play_source: 'wave' };
    player.seek(30);
    const skipNext = vi.spyOn(player, 'skipNext').mockImplementation(() => undefined);
    const skipPrevious = vi.spyOn(player, 'skipPrevious').mockImplementation(() => Promise.resolve());
    return { player, skipNext, skipPrevious };
  }

  it('короткое нажатие — один скип, без перемотки', () => {
    const { player, skipNext } = ready();
    keyboardTrackKey('next', false);
    vi.advanceTimersByTime(600);

    expect(skipNext).toHaveBeenCalledTimes(1);
    expect(player.state.position_seconds).toBe(30);
  });

  it('удержание: повторы уходят в перемотку, скипа нет', () => {
    const { player, skipNext } = ready();
    keyboardTrackKey('next', false);
    // держим: повторы keydown идут каждые ~50 мс
    for (let i = 0; i < 20; i += 1) {
      vi.advanceTimersByTime(50);
      keyboardTrackKey('next', true);
    }

    expect(skipNext).not.toHaveBeenCalled();
    expect(player.state.position_seconds).toBeGreaterThan(30);
  });

  it('отпускание до таймера отменяет скип', () => {
    const { player, skipNext } = ready();
    keyboardTrackKey('next', false);
    vi.advanceTimersByTime(200);
    releaseMediaTrackKey();
    vi.advanceTimersByTime(1_000);

    expect(skipNext).not.toHaveBeenCalled();
    expect(player.state.position_seconds).toBe(30);
  });

  it('keyup сразу глушит перемотку', () => {
    const { player } = ready();
    keyboardTrackKey('prev', false);
    for (let i = 0; i < 10; i += 1) {
      vi.advanceTimersByTime(50);
      keyboardTrackKey('prev', true);
    }
    expect(player.state.position_seconds).toBeLessThan(30);

    releaseMediaTrackKey();
    const stuck = player.state.position_seconds;
    vi.advanceTimersByTime(5_000);
    expect(player.state.position_seconds).toBe(stuck);
  });
});
