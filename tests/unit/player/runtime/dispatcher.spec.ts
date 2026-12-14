import { describe, expect, it, vi } from 'vitest';
import { createDispatcher } from '@/player/runtime/dispatcher';
import type { PlayerCommand } from '@/player/core/types';
import type { PlaybackDriver } from '@/player/drivers/types';
import type { AnySnapshot, TrackSnapshot } from '@/types';

const track: TrackSnapshot = {
  type: 'track',
  source_type: 'yandex_music',
  source_id: 't1',
  title: 'трек',
  artists: [{ name: 'артист' }],
  duration_ms: 200_000,
  cover_url: null,
  album: null,
  stream_url: null,
};

const otherTrack: TrackSnapshot = { ...track, source_id: 't2' };

function fakeDriver() {
  const calls: Array<Record<string, unknown>> = [];
  const driver: PlaybackDriver = {
    load: vi.fn((snapshot: AnySnapshot | null, position: number) => {
      calls.push({ op: 'load', key: snapshot ? `${snapshot.source_type}:${snapshot.source_id}` : null, position });
    }),
    play: vi.fn(() => calls.push({ op: 'play' })),
    pause: vi.fn(() => calls.push({ op: 'pause' })),
    seek: vi.fn((seconds: number) => calls.push({ op: 'seek', seconds })),
    stop: vi.fn(() => calls.push({ op: 'stop' })),
  };
  return { driver, calls };
}

function makeDispatcher(over: Partial<Parameters<typeof createDispatcher>[0]> = {}) {
  const { driver, calls } = fakeDriver();
  const commands: PlayerCommand[] = [];
  const events: string[] = [];
  const dispatcher = createDispatcher({
    core: {
      isOffline: () => false,
      isPlayableOffline: () => false,
      rollId: (() => {
        let n = 0;
        return () => `seed-${++n}`;
      })(),
    },
    driver,
    onCommand: (command) => commands.push(command),
    onEvent: (event) => events.push(event.type),
    ...over,
  });
  return { dispatcher, calls, commands, events };
}

describe('runtime/dispatcher', () => {
  it('play: эффект resolve-and-load без координатора уходит в драйвер с позицией', () => {
    const { dispatcher, calls } = makeDispatcher();
    const result = dispatcher.dispatch({ type: 'play', snapshot: track, source: 'favorites', position: 12 });
    expect(result.effects).toContainEqual({ type: 'resolve-and-load', snapshot: track, source: 'favorites', position: 12 });
    expect(calls).toEqual([{ op: 'load', key: 'yandex_music:t1', position: 12 }]);
    expect(dispatcher.state().current).toEqual(track);
    expect(dispatcher.state().wantPlaying).toBe(true);
  });

  it('resolve-and-load с onPlayIntent (8b): интент уходит координатору, драйвер молчит', () => {
    const intents: Array<[string, string, number]> = [];
    const { dispatcher, calls } = makeDispatcher({
      onPlayIntent: (snapshot, source, position) => intents.push([snapshot.source_id, source, position]),
    });
    dispatcher.sync({ contextItems: [track, otherTrack] });
    dispatcher.dispatch({ type: 'play', snapshot: track, source: 'favorites', position: 12 });
    dispatcher.dispatch({ type: 'track-ended' });
    expect(intents).toEqual([
      ['t1', 'favorites', 12],
      ['t2', 'favorites', 0],
    ]);
    expect(calls).toEqual([]);
  });

  it('pause/resume/stop: транспортные эффекты исполняются драйвером', () => {
    const { dispatcher, calls } = makeDispatcher();
    dispatcher.dispatch({ type: 'play', snapshot: track, source: 'favorites' });
    dispatcher.dispatch({ type: 'pause' });
    dispatcher.dispatch({ type: 'resume' });
    dispatcher.dispatch({ type: 'stop' });
    expect(calls.map((call) => call.op)).toEqual(['load', 'pause', 'play', 'stop']);
    expect(dispatcher.state().current).toBeNull();
  });

  it('seek: кламп ядра по длительности + driver-seek', () => {
    const { dispatcher, calls } = makeDispatcher();
    dispatcher.dispatch({ type: 'play', snapshot: track, source: 'favorites' });
    dispatcher.dispatch({ type: 'seek', seconds: 500 });
    // Длительность 200 с: 500 клампится в 200.
    expect(calls.at(-1)).toEqual({ op: 'seek', seconds: 200 });
    expect(dispatcher.state().positionSeconds).toBe(200);
  });

  it('next по ended: решение движка (следующий элемент контекста) → load', () => {
    const { dispatcher, calls } = makeDispatcher();
    dispatcher.sync({ contextItems: [track, otherTrack] });
    dispatcher.dispatch({ type: 'play', snapshot: track, source: 'favorites' });
    calls.length = 0;
    dispatcher.dispatch({ type: 'track-ended' });
    expect(calls).toHaveLength(1);
    expect(calls[0].op).toBe('load');
    expect(calls[0].key).toBe('yandex_music:t2');
  });

  it('факт ended с драйвера → команда track-ended наружу', () => {
    const { dispatcher, commands } = makeDispatcher();
    dispatcher.handleDriverEvent({ type: 'ended', snapshot: track });
    expect(commands).toEqual([{ type: 'track-ended' }]);
    // Остальные факты — не команды.
    dispatcher.handleDriverEvent({ type: 'playing', snapshot: track });
    dispatcher.handleDriverEvent({ type: 'stalled', snapshot: track, positionSeconds: 5 });
    dispatcher.handleDriverEvent({ type: 'error', snapshot: track });
    dispatcher.handleDriverEvent({ type: 'paused', snapshot: track });
    expect(commands).toHaveLength(1);
  });

  it('sync подтягивает зеркало, reset возвращает начальное состояние', () => {
    const { dispatcher } = makeDispatcher();
    dispatcher.sync({ current: track, positionSeconds: 42, wantPlaying: true });
    expect(dispatcher.state().positionSeconds).toBe(42);
    dispatcher.dispatch({ type: 'pause' });
    expect(dispatcher.state().wantPlaying).toBe(false);
    dispatcher.reset();
    expect(dispatcher.state()).toEqual({
      current: null,
      playSource: 'single',
      previousSource: null,
      previous: null,
      contextRef: null,
      repeatMode: 'off',
      shuffleEnabled: false,
      shuffleSeed: '',
      wantPlaying: false,
      positionSeconds: 0,
      queuePending: [],
      contextItems: [],
    });
  });

  it('события состояния уходят в onEvent, load-context — в onLoadContext с причиной', () => {
    const loads: Array<[string, string | null, string]> = [];
    const { dispatcher, events } = makeDispatcher({
      onLoadContext: (source, ref, reason) => loads.push([source, ref, reason]),
    });
    dispatcher.dispatch({ type: 'play', snapshot: track, source: 'favorites', position: 12 });
    expect(events).toEqual(['snapshot-changed', 'want-playing-changed', 'position-changed']);
    // Офлайн без играбельного следующего: движок просит контекст у рантайма.
    const offlineDispatcher = createDispatcher({
      core: { isOffline: () => true, isPlayableOffline: () => false, rollId: () => 's' },
      driver: fakeDriver().driver,
      onLoadContext: (source, ref, reason) => loads.push([source, ref, reason]),
    });
    offlineDispatcher.sync({ contextItems: [track] });
    offlineDispatcher.dispatch({ type: 'play', snapshot: track, source: 'favorites' });
    offlineDispatcher.dispatch({ type: 'track-ended' });
    expect(loads.at(-1)).toEqual(['favorites', null, 'ended']);
  });
});
