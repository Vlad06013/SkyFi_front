import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises } from '@vue/test-utils';
import { nextTick } from 'vue';
import * as devicesApi from '@/api/devices';
import * as favoritesApi from '@/api/favorites';
import * as libraryCache from '@/lib/library-cache';
import * as playerApi from '@/api/player';
import * as queueApi from '@/api/queue';
import * as searchApi from '@/api/search';
import * as waveApi from '@/api/wave';
import { buildEngineContext } from '@/player/core/context';
import { resolveNext } from '@/player/core/transitions';
import { bindPlayerDispatcher, createDispatcher, type PlayerDispatcher } from '@/player/runtime/dispatcher';
import {
  applyServerState,
  applyServerStateMerged,
  applySocketState,
  resync,
} from '@/player/runtime/server-sync';
import * as sessionModule from '@/player/runtime/session';
import { isOfflinePlayback, isOfflinePlayable } from '@/player/runtime/session';
import type { PlaybackDriver } from '@/player/drivers/types';
import { useAuthStore } from '@/stores/auth';
import { useDevicesStore } from '@/stores/devices';
import { useFavoritesStore } from '@/stores/favorites';
import { useOnlineStore } from '@/stores/online';
import { usePlayerStore } from '@/stores/player';
import type { PlayerStateView, QueueItem, QueueItemStatus, TrackSnapshot, WaveItem } from '@/types';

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

const fetchPlayerStateMock = vi.mocked(playerApi.fetchPlayerState);
const playSnapshotMock = vi.mocked(playerApi.playSnapshot);
const fetchQueueMock = vi.mocked(queueApi.fetchQueue);
const addToQueueMock = vi.mocked(queueApi.addToQueue);
const removeFromQueueMock = vi.mocked(queueApi.removeFromQueue);
const movePendingMock = vi.mocked(queueApi.movePending);
const fetchFavoritesMock = vi.mocked(favoritesApi.fetchFavorites);
const fetchSearchMock = vi.mocked(searchApi.fetchSearch);
const activateDeviceMock = vi.mocked(devicesApi.activateDevice);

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

function makeItem(id: number, position: number, snapshot: TrackSnapshot | null = trackA, status: QueueItemStatus = 'pending'): QueueItem {
  return {
    id,
    player_state_id: 1,
    added_by_user_id: null,
    position,
    status,
    snapshot,
  };
}

function emptyFavorites(tracks: TrackSnapshot[] = []) {
  return { tracks, videos: [], albums: [], artists: [], playlists: [] };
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

function spyDriver(): PlaybackDriver {
  return { load: vi.fn(), play: vi.fn(), pause: vi.fn(), seek: vi.fn(), stop: vi.fn() };
}

/**
 * Активное устройство + честное эхо /play и активации: ответы вычисляются
 * в момент вызова и несут актуальные state и queue (api.md §5), иначе
 * статичный { ...player.state } на момент настройки мока откатывал бы
 * свежий контекст/очередь при applyServerState.
 */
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
}

function pendingIds(dispatcher: PlayerDispatcher): string[] {
  return dispatcher.state().queuePending.map((item) => item.source_id);
}

function contextIds(dispatcher: PlayerDispatcher): string[] {
  return dispatcher.state().contextItems.map((item) => item.source_id);
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('runtime/dispatcher: зеркало очереди и контекста (8a)', () => {
  let dispatcher: PlayerDispatcher;

  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
    bindPlayerDispatcher(null);
    useOnlineStore().isOnline = true;
    useAuthStore().user = { id: 1 } as never;
    useAuthStore().token = 't';
    useDevicesStore().myDeviceUuid = 'uuid-1';
    playSnapshotMock.mockReset();
    activateDeviceMock.mockReset();
    addToQueueMock.mockReset();
    removeFromQueueMock.mockReset();
    movePendingMock.mockReset();
    fetchSearchMock.mockReset();
    fetchPlayerStateMock.mockReset().mockResolvedValue({ state: null, queue: [] } as never);
    fetchQueueMock.mockReset().mockResolvedValue([] as never);
    fetchFavoritesMock.mockReset().mockRejectedValue(new Error('network disabled in tests'));
    dispatcher = createDispatcher({
      core: {
        isOffline: () => isOfflinePlayback(),
        isPlayableOffline: (snapshot) => isOfflinePlayable(snapshot),
        rollId: () => 'seed-1',
      },
      driver: spyDriver(),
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
  });

  it('applyServerState: в queuePending попадают только pending в порядке position, playing_now/played/skipped отсекаются', () => {
    const player = usePlayerStore();
    player.applyServerState(
      {
        state: { ...player.state, current_snapshot: trackA, play_source: 'favorites', version: 2 },
        queue: [
          makeItem(3, 3, trackC, 'pending'),
          makeItem(1, 1, trackA, 'playing_now'),
          makeItem(4, 4, trackA, 'played'),
          makeItem(2, 2, trackB, 'pending'),
          makeItem(5, 5, null, 'pending'),
          makeItem(6, 6, trackC, 'skipped'),
        ],
      } as never,
      { force: true },
    );

    expect(pendingIds(dispatcher)).toEqual(['t2', 't3']);
  });

  it('applyServerStateMerged и applySocketState: очередь зеркала догоняет серверную, старая версия отсекается', () => {
    const player = usePlayerStore();
    applyServerState(
      { state: { ...player.state, current_snapshot: trackA, version: 5 }, queue: [makeItem(1, 1, trackB)] } as never,
      { force: true },
    );
    expect(pendingIds(dispatcher)).toEqual(['t2']);

    applyServerStateMerged(
      { state: { ...player.state, current_snapshot: trackC, version: 6 }, queue: [makeItem(2, 1, trackC)] } as never,
    );
    expect(pendingIds(dispatcher)).toEqual(['t3']);
    // Слияние по владению сохранило локальный трек, но очередь взяло с сервера.
    expect(player.current?.source_id).toBe('t1');

    applySocketState(
      { state: { ...player.state, version: 7 }, queue: [makeItem(3, 1, trackB), makeItem(4, 2, trackC)] } as never,
    );
    expect(pendingIds(dispatcher)).toEqual(['t2', 't3']);

    applySocketState({ state: { ...player.state, version: 7 }, queue: [] } as never);
    expect(pendingIds(dispatcher)).toEqual(['t2', 't3']);
  });

  it('серверный указатель search: резолвер наполняет contextItems зеркала', async () => {
    const player = usePlayerStore();
    fetchSearchMock.mockResolvedValue(searchPage('рок', 1, [trackA, trackB]) as never);

    applyServerState(
      {
        state: {
          ...player.state,
          current_snapshot: trackA,
          play_source: 'search',
          context_ref: 'рок',
          version: 3,
        },
        queue: [],
      } as never,
      { force: true },
    );
    await flush();

    expect(contextIds(dispatcher)).toEqual(['t1', 't2']);
    expect(dispatcher.state().contextRef).toBe('рок');
  });

  it('волна: серверное окно целиком в contextItems зеркала, invalidateWave подтягивает выросшее окно', async () => {
    const player = usePlayerStore();
    const heard = { ...trackA, played: true };
    const fresh = { ...trackB, played: false };
    const fetchWaveSpy = vi.spyOn(waveApi, 'fetchWaveWindow').mockResolvedValue([heard, fresh] as WaveItem[]);

    applyServerState(
      {
        state: { ...player.state, current_snapshot: trackB, play_source: 'wave', version: 4 },
        queue: [],
      } as never,
      { force: true },
    );
    await flush();

    expect(contextIds(dispatcher)).toEqual(['t1', 't2']);

    fetchWaveSpy.mockResolvedValue([heard, fresh, { ...trackC, played: false }] as WaveItem[]);
    player.invalidateWave();
    await flush();

    expect(contextIds(dispatcher)).toEqual(['t1', 't2', 't3']);
  });

  it('resync после офлайн-фолбэка: полное избранное через setContextItems попадает в зеркало', async () => {
    const player = usePlayerStore();
    fetchFavoritesMock.mockResolvedValue(emptyFavorites([trackA, trackB, trackC]) as never);
    await useFavoritesStore().fetchAll();
    const resumeSpy = vi.spyOn(sessionModule, 'shouldResumeWaveAfterCurrent').mockReturnValue(true);
    fetchPlayerStateMock.mockResolvedValue({
      state: { ...player.state, current_snapshot: trackA, play_source: 'favorites', version: 6 },
      queue: [],
    } as never);

    await resync();
    await flush();

    expect(contextIds(dispatcher)).toEqual(['t1', 't2', 't3']);
    expect(resumeSpy).toHaveBeenCalled();
  });

  it('локальные мутации очереди: enqueueSnapshot / reorderQueue / removeQueueItem / refreshQueue', async () => {
    const player = usePlayerStore();
    addToQueueMock.mockResolvedValue([makeItem(1, 1, trackA), makeItem(2, 2, trackB)] as never);
    await player.enqueueSnapshot(trackA);
    await player.enqueueSnapshot(trackB);
    expect(pendingIds(dispatcher)).toEqual(['t1', 't2']);

    movePendingMock.mockResolvedValue([makeItem(2, 1, trackB), makeItem(1, 2, trackA)] as never);
    await player.reorderQueue(0, 1);
    expect(pendingIds(dispatcher)).toEqual(['t2', 't1']);

    removeFromQueueMock.mockResolvedValue([makeItem(2, 1, trackB)] as never);
    await player.removeQueueItem(1);
    expect(pendingIds(dispatcher)).toEqual(['t2']);

    fetchQueueMock.mockResolvedValue([makeItem(3, 1, trackC)] as never);
    await player.refreshQueue();
    expect(pendingIds(dispatcher)).toEqual(['t3']);
  });

  it('офлайн-очередь (id < 0): добавка и удаление видны в зеркале сразу, после коннекта — серверная очередь', async () => {
    const player = usePlayerStore();
    player.bindServerPlayback();
    await flushPromises();

    useOnlineStore().isOnline = false;
    await player.enqueueSnapshot(trackB);
    await player.enqueueSnapshot(trackC);
    expect(player.queue.every((item) => item.id < 0)).toBe(true);
    expect(pendingIds(dispatcher)).toEqual(['t2', 't3']);

    await player.removeQueueItem(player.queue[0].id);
    expect(pendingIds(dispatcher)).toEqual(['t3']);

    addToQueueMock.mockResolvedValue([makeItem(9, 1, trackC)] as never);
    fetchPlayerStateMock.mockResolvedValue({
      state: { ...player.state, current_snapshot: trackA, active_device_id: 'uuid-1', version: 2 },
      queue: [makeItem(9, 1, trackC)],
    } as never);
    useOnlineStore().isOnline = true;
    await flushPromises();

    expect(player.queue.map((item) => item.id)).toEqual([9]);
    expect(pendingIds(dispatcher)).toEqual(['t3']);
  });

  it('playSnapshot из очереди: потреблённый трек выпадает из queuePending синхронно, контекст возврата сохраняется', async () => {
    const player = usePlayerStore();
    mockActivePlayback(player);
    applyServerState(
      {
        state: {
          ...player.state,
          current_snapshot: trackA,
          play_source: 'favorites',
          active_device_id: 'uuid-1',
          version: 2,
        },
        queue: [makeItem(5, 1, trackB), makeItem(6, 2, trackC)],
      } as never,
      { force: true },
    );
    await player.playSnapshot(trackA, 'favorites', { contextItems: [trackA, trackB, trackC] });
    expect(contextIds(dispatcher)).toEqual(['t1', 't2', 't3']);

    // /play ещё летит — локальный резолв очереди уже обязан быть в зеркале.
    playSnapshotMock.mockReturnValue(new Promise(() => undefined) as never);
    void player.playSnapshot(trackB, 'queue');

    expect(player.queue.map((item) => item.id)).toEqual([6]);
    expect(pendingIds(dispatcher)).toEqual(['t3']);
    expect(contextIds(dispatcher)).toEqual(['t1', 't2', 't3']);
  });

  it('playSnapshot с contextItems: список из тапа сразу в зеркале', async () => {
    const player = usePlayerStore();
    mockActivePlayback(player);

    await player.playSnapshot(trackB, 'favorites', { contextItems: [trackA, trackB, trackC] });

    expect(contextIds(dispatcher)).toEqual(['t1', 't2', 't3']);
    expect(dispatcher.state().current?.source_id).toBe('t2');
  });

  it('пагинация контекста у края (skipNext → expandContextPage): contextItems зеркала растут без дублей', async () => {
    const player = usePlayerStore();
    fetchSearchMock
      .mockResolvedValueOnce(searchPage('рок', 1, [trackA, trackB]) as never)
      .mockResolvedValueOnce(searchPage('рок', 2, [trackB, trackC]) as never);
    mockActivePlayback(player);

    applyServerState(
      {
        state: {
          ...player.state,
          current_snapshot: trackB,
          is_playing: true,
          play_source: 'search',
          context_ref: 'рок',
          active_device_id: 'uuid-1',
          version: 2,
        },
        queue: [],
      } as never,
      { force: true },
    );
    await flush();
    expect(contextIds(dispatcher)).toEqual(['t1', 't2']);

    // trackB — край загруженной страницы: next догружает страницу 2 вместо фолбэка.
    player.skipNext();
    await flush();

    expect(contextIds(dispatcher)).toEqual(['t1', 't2', 't3']);
  });

  it('гидратация кеша (bindServerPlayback): queuePending и contextItems поднимаются из кеша в зеркало', async () => {
    const cachedState: PlayerStateView = {
      ...usePlayerStore().state,
      current_snapshot: trackA,
      play_source: 'favorites',
      version: 1,
    };
    vi.spyOn(libraryCache, 'loadPlayerCache').mockResolvedValue({
      state: cachedState,
      queue: [makeItem(4, 1, trackB)],
      contextItems: [trackA, trackC],
    });
    vi.spyOn(libraryCache, 'savePlayerCache').mockResolvedValue();

    const player = usePlayerStore();
    player.bindServerPlayback();
    await flushPromises();

    expect(pendingIds(dispatcher)).toEqual(['t2']);
    expect(contextIds(dispatcher)).toEqual(['t1', 't3']);
  });

  it('logout (teardownLocalPlayback): списки зеркала очищаются', async () => {
    const player = usePlayerStore();
    mockActivePlayback(player);
    applyServerState(
      {
        state: { ...player.state, current_snapshot: trackA, play_source: 'favorites', version: 2 },
        queue: [makeItem(1, 1, trackB)],
      } as never,
      { force: true },
    );
    await player.playSnapshot(trackA, 'favorites', { contextItems: [trackA, trackB] });
    expect(pendingIds(dispatcher)).toEqual(['t2']);
    expect(contextIds(dispatcher)).toEqual(['t1', 't2']);

    player.bindServerPlayback();
    useAuthStore().user = null;
    await nextTick();

    expect(dispatcher.state().queuePending).toEqual([]);
    expect(dispatcher.state().contextItems).toEqual([]);
  });

  it('зеркало готово к решениям ядра (8b): resolveNext по состоянию диспетчера берёт очередь, затем контекст', async () => {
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

    expect(resolveNext(buildEngineContext(dispatcher.state()), 'ended')).toEqual({
      action: 'play',
      snapshot: trackB,
      playbackSource: 'queue',
    });

    removeFromQueueMock.mockResolvedValue([] as never);
    await player.removeQueueItem(player.queue[0].id);
    expect(resolveNext(buildEngineContext(dispatcher.state()), 'ended')).toEqual({
      action: 'play',
      snapshot: trackC,
      playbackSource: 'favorites',
    });
  });
});
