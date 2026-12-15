import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises } from '@vue/test-utils';
import * as devicesApi from '@/api/devices';
import * as favoritesApi from '@/api/favorites';
import * as playerApi from '@/api/player';
import * as queueApi from '@/api/queue';
import * as waveApi from '@/api/wave';
import { bindPlayerDispatcher, createDispatcher, type PlayerDispatcher } from '@/player/runtime/dispatcher';
import { applyServerState } from '@/player/runtime/server-sync';
import { isOfflinePlayback, isOfflinePlayable } from '@/player/runtime/session';
import type { PlaybackDriver } from '@/player/drivers/types';
import { useAuthStore } from '@/stores/auth';
import { useDevicesStore } from '@/stores/devices';
import { useOnlineStore } from '@/stores/online';
import { usePlayerStore } from '@/player/runtime/store';
import { useToastStore } from '@/stores/toast';
import type { QueueItem, TrackSnapshot, WaveItem } from '@/types';

vi.mock('@/api/player', () => ({
  fetchPlayerState: vi.fn(),
  playSnapshot: vi.fn(),
  pausePlayback: vi.fn(),
  resumePlayback: vi.fn(),
  seekTo: vi.fn(),
  patchPlaybackOptions: vi.fn(),
}));

vi.mock('@/api/devices', () => ({
  fetchDevices: vi.fn(),
  activateDevice: vi.fn(),
  removeDevice: vi.fn(),
}));

vi.mock('@/api/queue', () => ({
  fetchQueue: vi.fn(),
  addToQueue: vi.fn(),
  removeFromQueue: vi.fn(),
  movePending: vi.fn(),
}));

vi.mock('@/api/favorites', () => ({
  fetchFavorites: vi.fn(),
  addFavorite: vi.fn(),
  removeFavorite: vi.fn(),
  moveFavorite: vi.fn(),
}));

const playSnapshotMock = vi.mocked(playerApi.playSnapshot);
const pausePlaybackMock = vi.mocked(playerApi.pausePlayback);
const seekToMock = vi.mocked(playerApi.seekTo);
const activateDeviceMock = vi.mocked(devicesApi.activateDevice);
const removeFromQueueMock = vi.mocked(queueApi.removeFromQueue);
const fetchFavoritesMock = vi.mocked(favoritesApi.fetchFavorites);

function track(id: string): TrackSnapshot {
  return {
    type: 'track',
    source_type: 'yandex_music',
    source_id: id,
    title: `трек ${id}`,
    artists: [{ name: 'артист' }],
    duration_ms: 200_000,
    cover_url: null,
    album: null,
    stream_url: null,
  };
}

const trackA = track('t1');
const trackB = track('t2');
const trackC = track('t3');

function makeItem(id: number, position: number, snapshot: TrackSnapshot): QueueItem {
  return {
    id,
    player_state_id: 1,
    added_by_user_id: null,
    position,
    status: 'pending',
    snapshot,
  };
}

function spyDriver() {
  const load = vi.fn();
  const play = vi.fn();
  const pause = vi.fn();
  const seek = vi.fn();
  const stop = vi.fn();
  const driver: PlaybackDriver = { load, play, pause, seek, stop };
  return { driver, load, play, pause, seek, stop };
}

function mockActivePlayback(player: ReturnType<typeof usePlayerStore>): void {
  player.state = { ...player.state, active_device_id: 'uuid-1' };
  activateDeviceMock.mockImplementation(async () => ({
    state: { ...player.state, active_device_id: 'uuid-1' },
    queue: player.queue,
  }) as never);
  playSnapshotMock.mockImplementation(async (snapshot, playbackSource, _echo, extra) => ({
    state: {
      ...player.state,
      current_snapshot: snapshot,
      play_source: playbackSource,
      previous_play_source: playbackSource === 'queue' ? 'favorites' : player.state.previous_play_source,
      previous_play_source_snapshot:
        playbackSource === 'queue' ? player.state.previous_play_source_snapshot : player.state.current_snapshot,
      context_ref: extra?.context_ref !== undefined ? extra.context_ref : player.state.context_ref,
      is_playing: true,
      active_device_id: 'uuid-1',
    },
    queue: player.queue,
  }) as never);
  seekToMock.mockImplementation(async (seconds) => ({
    state: { ...player.state, position_seconds: seconds, is_playing: true },
    queue: player.queue,
  }) as never);
  removeFromQueueMock.mockResolvedValue([] as never);
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('runtime/dispatcher: ручные next/previous решает ядро (8c)', () => {
  let dispatcher: PlayerDispatcher;
  let driverSpies: ReturnType<typeof spyDriver>;

  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
    bindPlayerDispatcher(null);
    useOnlineStore().isOnline = true;
    useAuthStore().user = { id: 1 } as never;
    useAuthStore().token = 't';
    useDevicesStore().myDeviceUuid = 'uuid-1';
    vi.mocked(playerApi.fetchPlayerState).mockResolvedValue({ state: null, queue: [] } as never);
    playSnapshotMock.mockReset();
    pausePlaybackMock.mockReset();
    seekToMock.mockReset();
    activateDeviceMock.mockReset();
    removeFromQueueMock.mockReset().mockResolvedValue([] as never);
    fetchFavoritesMock.mockReset().mockResolvedValue({ tracks: [], videos: [], albums: [], artists: [], playlists: [] } as never);
    driverSpies = spyDriver();
    dispatcher = createDispatcher({
      core: {
        isOffline: () => isOfflinePlayback(),
        isPlayableOffline: (snapshot) => isOfflinePlayable(snapshot),
        rollId: () => 'rolled-seed',
      },
      driver: driverSpies.driver,
      onCommand: (command) => {
        if (command.type === 'track-ended') usePlayerStore().handleTrackEnded();
      },
      onPlayIntent: (snapshot, source, position) => {
        void usePlayerStore().playSnapshot(snapshot, source, { rollSeed: false, position });
      },
      onLoadContext: (source, contextRef, reason) => {
        void usePlayerStore().handleLoadContext(source, contextRef, reason);
      },
    });
    bindPlayerDispatcher(dispatcher);
  });

  afterEach(() => {
    useAuthStore().user = null;
    bindPlayerDispatcher(null);
    vi.restoreAllMocks();
    waveApi.waveStationId.value = null;
    waveApi.waveStationName.value = '';
    waveApi.waveStationPending.value = null;
  });

  it('ручной skipNext: идёт в очередь даже при repeat=one, current ядра = второй трек', async () => {
    const player = usePlayerStore();
    mockActivePlayback(player);
    applyServerState(
      {
        state: {
          ...player.state,
          current_snapshot: trackA,
          play_source: 'favorites',
          repeat_mode: 'one',
          version: 2,
        },
        queue: [makeItem(1, 1, trackB)],
      } as never,
      { force: true },
    );
    await player.playSnapshot(trackA, 'favorites', { contextItems: [trackA, trackC] });
    playSnapshotMock.mockClear();

    player.skipNext();
    await flushPromises();

    expect(driverSpies.seek).not.toHaveBeenCalled();
    expect(playSnapshotMock).toHaveBeenCalledWith(
      trackB,
      'queue',
      expect.any(Object),
      expect.any(Object),
      expect.any(AbortSignal),
    );
    expect(dispatcher.state().current?.source_id).toBe('t2');
    expect(dispatcher.state().playSource).toBe('queue');
  });

  it('ручной skipNext без очереди: следующий трек контекста через playSnapshot', async () => {
    const player = usePlayerStore();
    mockActivePlayback(player);
    await player.playSnapshot(trackA, 'favorites', { contextItems: [trackA, trackB, trackC] });
    playSnapshotMock.mockClear();

    player.skipNext();
    await flushPromises();

    expect(playSnapshotMock).toHaveBeenCalledWith(
      trackB,
      'favorites',
      expect.any(Object),
      expect.any(Object),
      expect.any(AbortSignal),
    );
    expect(dispatcher.state().current?.source_id).toBe('t2');
  });

  it('ручной skipNext на одиночном треке (пустой остаток контекста) → load-context в избранное', async () => {
    const player = usePlayerStore();
    mockActivePlayback(player);
    fetchFavoritesMock.mockResolvedValue({
      tracks: [trackB, trackC],
      videos: [],
      albums: [],
      artists: [],
      playlists: [],
    } as never);
    await player.playSnapshot(trackA, 'single', { contextItems: [trackA] });
    playSnapshotMock.mockClear();

    player.skipNext();
    await flushPromises();

    expect(fetchFavoritesMock).toHaveBeenCalledTimes(1);
    expect(playSnapshotMock).toHaveBeenCalledWith(
      trackB,
      'favorites',
      expect.any(Object),
      expect.objectContaining({ context_ref: null, shuffle_seed: undefined }),
      expect.any(AbortSignal),
    );
    expect(dispatcher.state().current?.source_id).toBe('t2');
    expect(dispatcher.state().playSource).toBe('favorites');
  });

  it('ручной skipNext на одиночном треке с пустым избранным → тост «В избранном пусто»', async () => {
    const player = usePlayerStore();
    mockActivePlayback(player);
    await player.playSnapshot(trackA, 'single', { contextItems: [trackA] });
    playSnapshotMock.mockClear();

    player.skipNext();
    await flushPromises();

    expect(fetchFavoritesMock).toHaveBeenCalledTimes(1);
    expect(playSnapshotMock).not.toHaveBeenCalled();
    expect(useToastStore().toast?.title).toContain('В избранном пусто');
  });

  it('ручной skipNext на невыпрослушанной волне: isWaveWindowExhausted зовётся без justEndedKey, станция не переключается', async () => {
    const player = usePlayerStore();
    mockActivePlayback(player);
    const w1 = { ...trackA, played: false };
    vi.spyOn(waveApi, 'fetchWaveWindow').mockResolvedValue([w1] as WaveItem[]);
    const exhaustedSpy = vi.spyOn(waveApi, 'isWaveWindowExhausted').mockReturnValue(false);
    const stationsSpy = vi.spyOn(waveApi, 'fetchWaveStations');
    fetchFavoritesMock.mockResolvedValue({
      tracks: [trackC],
      videos: [],
      albums: [],
      artists: [],
      playlists: [],
    } as never);
    applyServerState(
      {
        state: { ...player.state, current_snapshot: trackA, play_source: 'wave', active_device_id: 'uuid-1', version: 2 },
        queue: [],
      } as never,
      { force: true },
    );
    await flush();
    playSnapshotMock.mockClear();

    player.skipNext();
    await flushPromises();

    expect(exhaustedSpy).toHaveBeenCalledWith(null);
    expect(stationsSpy).not.toHaveBeenCalled();
    expect(playSnapshotMock).toHaveBeenCalledWith(
      trackC,
      'favorites',
      expect.any(Object),
      expect.any(Object),
      expect.any(AbortSignal),
    );
  });

  it('skipPrevious при позиции > 3 с из часов элемента (state.position_seconds = 0): рестарт текущего, а не переход назад', async () => {
    const player = usePlayerStore();
    mockActivePlayback(player);
    await player.playSnapshot(trackB, 'favorites', { contextItems: [trackA, trackB, trackC] });
    playSnapshotMock.mockClear();
    // Элемент играет 42 с: timeupdate пересадил якорь стора, state.position_seconds остался 0.
    player.anchorFromAudio(42);
    expect(player.state.position_seconds).toBe(0);

    await player.skipPrevious();
    await flushPromises();

    expect(driverSpies.seek).toHaveBeenCalledWith(0);
    expect(driverSpies.play).toHaveBeenCalledTimes(1);
    expect(seekToMock).toHaveBeenCalledWith(0, expect.any(Object));
    expect(playSnapshotMock).not.toHaveBeenCalled();
    expect(player.current?.source_id).toBe('t2');
    expect(player.state.position_seconds).toBe(0);
    expect(dispatcher.state().current?.source_id).toBe('t2');
    expect(dispatcher.state().positionSeconds).toBe(0);
  });

  it('skipPrevious у нуля позиции: предыдущий трек контекста через playSnapshot', async () => {
    const player = usePlayerStore();
    mockActivePlayback(player);
    await player.playSnapshot(trackB, 'favorites', { contextItems: [trackA, trackB, trackC] });
    playSnapshotMock.mockClear();
    player.anchorFromAudio(1);

    await player.skipPrevious();
    await flushPromises();

    expect(driverSpies.seek).not.toHaveBeenCalled();
    expect(playSnapshotMock).toHaveBeenCalledWith(
      trackA,
      'favorites',
      expect.any(Object),
      expect.any(Object),
      expect.any(AbortSignal),
    );
    expect(dispatcher.state().current?.source_id).toBe('t1');
  });

  it('skipPrevious из очереди у нуля: возврат в previous_* (трек до очереди)', async () => {
    const player = usePlayerStore();
    mockActivePlayback(player);
    applyServerState(
      {
        state: {
          ...player.state,
          current_snapshot: trackA,
          play_source: 'favorites',
          previous_play_source: 'favorites',
          previous_play_source_snapshot: trackA,
          version: 2,
        },
        queue: [makeItem(5, 1, trackB)],
      } as never,
      { force: true },
    );
    await player.playSnapshot(trackA, 'favorites', { contextItems: [trackA, trackC] });
    await player.playSnapshot(trackB, 'queue');
    playSnapshotMock.mockClear();
    player.anchorFromAudio(0);

    await player.skipPrevious();
    await flushPromises();

    expect(playSnapshotMock).toHaveBeenCalledWith(
      trackA,
      'favorites',
      expect.any(Object),
      expect.any(Object),
      expect.any(AbortSignal),
    );
    expect(dispatcher.state().current?.source_id).toBe('t1');
    expect(dispatcher.state().playSource).toBe('favorites');
  });

  it('быстрое листание skipNext подряд: каждый тап считается от оптимистичного current ядра, летящий /play отменяется', async () => {
    const player = usePlayerStore();
    mockActivePlayback(player);
    await player.playSnapshot(trackA, 'favorites', { contextItems: [trackA, trackB, trackC] });

    let firstSignal: AbortSignal | undefined;
    playSnapshotMock
      .mockImplementationOnce((_snap, _src, _echo, _extra, signal) => {
        firstSignal = signal;
        return new Promise(() => undefined) as never;
      })
      .mockImplementation(async (snapshot, playbackSource) => ({
        state: { ...player.state, current_snapshot: snapshot, play_source: playbackSource, is_playing: true },
        queue: [],
      }) as never);

    player.skipNext();
    expect(player.current?.source_id).toBe('t2');
    player.skipNext();
    await flushPromises();

    expect(firstSignal?.aborted).toBe(true);
    expect(playSnapshotMock).toHaveBeenLastCalledWith(
      trackC,
      'favorites',
      expect.any(Object),
      expect.any(Object),
      expect.any(AbortSignal),
    );
    expect(player.current?.source_id).toBe('t3');
    expect(dispatcher.state().current?.source_id).toBe('t3');
  });

  it('playOrToggle на текущем треке: toggle через ядро (pause), повторного /play нет', async () => {
    const player = usePlayerStore();
    mockActivePlayback(player);
    await player.playSnapshot(trackA, 'favorites', { contextItems: [trackA, trackB] });
    playSnapshotMock.mockClear();
    player.setAudioPlaying(true);
    pausePlaybackMock.mockResolvedValue({
      state: { ...player.state, is_playing: false },
      queue: [],
    } as never);

    await player.playOrToggle(trackA, 'favorites');

    expect(pausePlaybackMock).toHaveBeenCalledTimes(1);
    expect(playSnapshotMock).not.toHaveBeenCalled();
    expect(driverSpies.pause).toHaveBeenCalledTimes(1);
    expect(player.state.is_playing).toBe(false);
    expect(dispatcher.state().wantPlaying).toBe(false);
  });
});
