import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises } from '@vue/test-utils';
import * as devicesApi from '@/api/devices';
import * as favoritesApi from '@/api/favorites';
import * as playerApi from '@/api/player';
import * as queueApi from '@/api/queue';
import * as searchApi from '@/api/search';
import * as waveApi from '@/api/wave';
import { orderedContext } from '@/player/core/transitions';
import { bindPlayerDispatcher, createDispatcher, type PlayerDispatcher } from '@/player/runtime/dispatcher';
import { applyServerState } from '@/player/runtime/server-sync';
import * as sessionModule from '@/player/runtime/session';
import { isOfflinePlayback, isOfflinePlayable } from '@/player/runtime/session';
import type { PlaybackDriver } from '@/player/drivers/types';
import { useAuthStore } from '@/stores/auth';
import { useDevicesStore } from '@/stores/devices';
import { useDownloadsStore } from '@/stores/downloads';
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

vi.mock('@/api/search', () => ({
  fetchSearch: vi.fn(),
  fetchSearchV2: vi.fn(),
}));

const playSnapshotMock = vi.mocked(playerApi.playSnapshot);
const seekToMock = vi.mocked(playerApi.seekTo);
const activateDeviceMock = vi.mocked(devicesApi.activateDevice);
const removeFromQueueMock = vi.mocked(queueApi.removeFromQueue);
const fetchFavoritesMock = vi.mocked(favoritesApi.fetchFavorites);
const fetchSearchMock = vi.mocked(searchApi.fetchSearch);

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

function searchPage(query: string, page: number, tracks: TrackSnapshot[]) {
  const empty = { items: [], total: 0, has_more: false };
  return {
    query,
    page,
    best: null,
    tracks: { items: tracks, total: tracks.length, has_more: tracks.length > 0 },
    albums: empty,
    artists: empty,
    playlists: empty,
    videos: empty,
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

/** Активное устройство + эхо /play, активации и seek(0) с актуальными state/queue. */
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

describe('runtime/dispatcher: переходы по ended решает ядро (8b)', () => {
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
    seekToMock.mockReset();
    activateDeviceMock.mockReset();
    removeFromQueueMock.mockReset().mockResolvedValue([] as never);
    fetchFavoritesMock.mockReset().mockResolvedValue({ tracks: [], videos: [], albums: [], artists: [], playlists: [] } as never);
    fetchSearchMock.mockReset();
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

  it('очередь из двух треков: ended → ядро выбирает первый pending → playSnapshot(queue), current ядра = второй трек', async () => {
    const player = usePlayerStore();
    mockActivePlayback(player);
    applyServerState(
      {
        state: { ...player.state, current_snapshot: trackA, play_source: 'favorites', version: 2 },
        queue: [makeItem(1, 1, trackB), makeItem(2, 2, trackC)],
      } as never,
      { force: true },
    );
    await player.playSnapshot(trackA, 'favorites', { contextItems: [trackA, trackC] });

    player.handleTrackEnded();
    await flushPromises();

    expect(playSnapshotMock).toHaveBeenCalledWith(
      trackB,
      'queue',
      expect.any(Object),
      expect.objectContaining({ shuffle_seed: undefined }),
      expect.any(AbortSignal),
    );
    expect(dispatcher.state().current?.source_id).toBe('t2');
    expect(dispatcher.state().playSource).toBe('queue');
    expect(dispatcher.state().queuePending.map((item) => item.source_id)).toEqual(['t3']);
    expect(player.current?.source_id).toBe('t2');
    expect(player.state.play_source).toBe('queue');
    expect(driverSpies.load).not.toHaveBeenCalled();
  });

  it('очередь пуста: ended → ядро выбирает следующий трек контекста', async () => {
    const player = usePlayerStore();
    mockActivePlayback(player);
    applyServerState(
      {
        state: { ...player.state, current_snapshot: trackA, play_source: 'favorites', version: 2 },
        queue: [],
      } as never,
      { force: true },
    );
    await player.playSnapshot(trackA, 'favorites', { contextItems: [trackA, trackB, trackC] });
    playSnapshotMock.mockClear();

    player.handleTrackEnded();
    await flushPromises();

    expect(playSnapshotMock).toHaveBeenCalledWith(
      trackB,
      'favorites',
      expect.any(Object),
      expect.any(Object),
      expect.any(AbortSignal),
    );
    expect(dispatcher.state().current?.source_id).toBe('t2');
    expect(dispatcher.state().playSource).toBe('favorites');
  });

  it('repeat=one: ended → ядро решает рестарт: driver.seek(0) + driver.play, позиция 0 и seekTo(0) на сервер, очередь ждёт', async () => {
    const player = usePlayerStore();
    mockActivePlayback(player);
    applyServerState(
      {
        state: {
          ...player.state,
          current_snapshot: trackA,
          play_source: 'favorites',
          repeat_mode: 'one',
          position_seconds: 180,
          version: 2,
        },
        queue: [makeItem(1, 1, trackB)],
      } as never,
      { force: true },
    );

    player.handleTrackEnded();
    await flushPromises();

    expect(driverSpies.seek).toHaveBeenCalledWith(0);
    expect(driverSpies.play).toHaveBeenCalledTimes(1);
    expect(seekToMock).toHaveBeenCalledWith(0, expect.any(Object));
    expect(playSnapshotMock).not.toHaveBeenCalled();
    expect(player.state.position_seconds).toBe(0);
    expect(dispatcher.state().positionSeconds).toBe(0);
    expect(dispatcher.state().current?.source_id).toBe('t1');
    expect(dispatcher.state().queuePending.map((item) => item.source_id)).toEqual(['t2']);
  });

  it('край search-контекста с hasMore: load-context → стор догружает страницу → ядро пересматривает next и играет новый трек', async () => {
    const player = usePlayerStore();
    mockActivePlayback(player);
    fetchSearchMock
      .mockResolvedValueOnce(searchPage('рок', 1, [trackA, trackB]) as never)
      .mockResolvedValueOnce(searchPage('рок', 2, [trackC]) as never);

    applyServerState(
      {
        state: {
          ...player.state,
          current_snapshot: trackB,
          play_source: 'search',
          context_ref: 'рок',
          version: 2,
        },
        queue: [],
      } as never,
      { force: true },
    );
    await flush();

    player.handleTrackEnded();
    await flushPromises();

    expect(fetchSearchMock).toHaveBeenCalledTimes(2);
    expect(playSnapshotMock).toHaveBeenCalledWith(
      trackC,
      'search',
      expect.any(Object),
      expect.objectContaining({ context_ref: 'рок' }),
      expect.any(AbortSignal),
    );
    expect(dispatcher.state().contextItems.map((item) => item.source_id)).toEqual(['t1', 't2', 't3']);
    expect(dispatcher.state().current?.source_id).toBe('t3');
    expect(dispatcher.state().contextRef).toBe('рок');
  });

  it('конец контекста, избранное непусто: load-context → играет первый трек избранного без ролла сида', async () => {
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

    player.handleTrackEnded();
    await flushPromises();

    expect(fetchFavoritesMock).toHaveBeenCalledTimes(1);
    expect(playSnapshotMock).toHaveBeenCalledWith(
      trackB,
      'favorites',
      expect.any(Object),
      expect.objectContaining({ shuffle_seed: undefined, context_ref: null }),
      expect.any(AbortSignal),
    );
    expect(dispatcher.state().current?.source_id).toBe('t2');
    expect(dispatcher.state().playSource).toBe('favorites');
    expect(dispatcher.state().contextItems.map((item) => item.source_id)).toEqual(['t2', 't3']);
  });

  it('конец контекста, избранное пусто: тост «В избранном пусто», повторного /play нет', async () => {
    const player = usePlayerStore();
    mockActivePlayback(player);
    await player.playSnapshot(trackA, 'single', { contextItems: [trackA] });
    playSnapshotMock.mockClear();

    player.handleTrackEnded();
    await flushPromises();

    expect(fetchFavoritesMock).toHaveBeenCalledTimes(1);
    expect(playSnapshotMock).not.toHaveBeenCalled();
    expect(useToastStore().toast?.title).toContain('В избранном пусто');
  });

  it('исчерпанное окно конечной волны: load-context → переход на следующую станцию, а не в избранное', async () => {
    const player = usePlayerStore();
    mockActivePlayback(player);
    const w1 = { ...trackA, played: false };
    const w3 = { ...trackC, played: false };
    vi.spyOn(waveApi, 'fetchWaveWindow').mockResolvedValue([w1] as WaveItem[]);
    vi.spyOn(waveApi, 'isWaveWindowExhausted').mockReturnValue(true);
    vi.spyOn(waveApi, 'fetchWaveStations').mockResolvedValue({
      current_id: 'rec:a',
      reshuffle: { id: 'reshuffle', name: 'Reshuffle', description: null, cover_url: null, background_color: null },
      recommendations: [
        { id: 'rec:a', name: 'Первая', description: null, cover_url: null, background_color: null },
        { id: 'rec:b', name: 'Вторая', description: null, cover_url: null, background_color: null },
      ],
      contexts: [],
    });
    const stationSpy = vi.spyOn(waveApi, 'postWaveStation').mockResolvedValue([w3] as WaveItem[]);

    applyServerState(
      {
        state: { ...player.state, current_snapshot: trackA, play_source: 'wave', active_device_id: 'uuid-1', version: 2 },
        queue: [],
      } as never,
      { force: true },
    );
    await flush();
    playSnapshotMock.mockClear();

    player.handleTrackEnded();
    await flushPromises();

    expect(stationSpy).toHaveBeenCalledWith('rec:b', expect.any(Object), expect.any(AbortSignal));
    expect(fetchFavoritesMock).not.toHaveBeenCalled();
    expect(playSnapshotMock).toHaveBeenCalledWith(
      expect.objectContaining({ source_id: 't3' }),
      'wave',
      expect.any(Object),
      expect.any(Object),
      expect.any(AbortSignal),
    );
    expect(dispatcher.state().current?.source_id).toBe('t3');
    expect(dispatcher.state().playSource).toBe('wave');
  });

  it('сессионный гейт resumeWave: стор возвращается в волну до команды ядру (очередь не трогается)', async () => {
    const player = usePlayerStore();
    mockActivePlayback(player);
    vi.spyOn(sessionModule, 'shouldResumeWaveAfterCurrent').mockReturnValue(true);
    const w1 = { ...trackC, played: false };
    vi.spyOn(waveApi, 'fetchWaveWindow').mockResolvedValue([w1] as WaveItem[]);
    applyServerState(
      {
        state: { ...player.state, current_snapshot: trackA, play_source: 'favorites', version: 2 },
        queue: [makeItem(1, 1, trackB)],
      } as never,
      { force: true },
    );
    playSnapshotMock.mockClear();

    player.handleTrackEnded();
    await flushPromises();

    expect(playSnapshotMock).toHaveBeenCalledWith(
      expect.objectContaining({ source_id: 't3' }),
      'wave',
      expect.any(Object),
      expect.any(Object),
      expect.any(AbortSignal),
    );
    expect(dispatcher.state().queuePending.map((item) => item.source_id)).toEqual(['t2']);
  });

  it('офлайн: доигранная перемешка роллит новый сид в ядре и синхронизирует его в стор', async () => {
    const player = usePlayerStore();
    let lastSeed = 'seed-0';
    for (let i = 0; i < 100; i += 1) {
      const candidate = `seed-${i}`;
      const order = orderedContext([trackA, trackB], true, candidate);
      if (order[order.length - 1].source_id === trackA.source_id) {
        lastSeed = candidate;
        break;
      }
    }
    vi.spyOn(useDownloadsStore(), 'isDownloaded').mockReturnValue(true);
    useOnlineStore().isOnline = false;
    applyServerState(
      {
        state: {
          ...player.state,
          current_snapshot: trackA,
          play_source: 'favorites',
          shuffle_enabled: true,
          shuffle_seed: lastSeed,
          version: 2,
        },
        queue: [],
      } as never,
      { force: true },
    );
    await player.playSnapshot(trackA, 'favorites', { contextItems: [trackA, trackB] });

    player.handleTrackEnded();

    expect(player.state.shuffle_seed).toBe('rolled-seed');
    expect(dispatcher.state().shuffleSeed).toBe('rolled-seed');
    expect(dispatcher.state().current?.source_id).toBe('t2');
  });

  it('ошибка /play при переходе по ended: оптимистичный стейт и зеркало ядра откатываются на прежний трек', async () => {
    const player = usePlayerStore();
    mockActivePlayback(player);
    applyServerState(
      {
        state: { ...player.state, current_snapshot: trackA, play_source: 'favorites', version: 2 },
        queue: [],
      } as never,
      { force: true },
    );
    await player.playSnapshot(trackA, 'favorites', { contextItems: [trackA, trackB] });
    playSnapshotMock.mockRejectedValueOnce(new Error('bad request'));

    player.handleTrackEnded();
    await flushPromises();

    expect(player.current?.source_id).toBe('t1');
    expect(dispatcher.state().current?.source_id).toBe('t1');
    expect(dispatcher.state().playSource).toBe('favorites');
  });
});
