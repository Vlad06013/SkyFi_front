import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises } from '@vue/test-utils';
import * as playerApi from '@/api/player';
import * as waveApi from '@/api/wave';
import * as libraryCache from '@/lib/library-cache';
import { useAuthStore } from '@/stores/auth';
import { useFavoritesStore } from '@/stores/favorites';
import { useDevicesStore } from '@/stores/devices';
import { useDownloadsStore } from '@/stores/downloads';
import { useOnlineStore } from '@/stores/online';
import { usePlayerStore } from '@/player/runtime/store';
import { bindPlayerDispatcher } from '@/player/runtime/dispatcher';
import { resync } from '@/player/runtime/server-sync';
import { resetPlayerSession, shouldResumeWaveAfterCurrent } from '@/player/runtime/session';
import type { TrackSnapshot } from '@/types';
import { applyTestPlayerState, bindTestPlayerDispatcher } from '../test-dispatcher';

vi.mock('@/api/queue', () => ({
  fetchQueue: vi.fn(),
  addToQueue: vi.fn(),
  removeFromQueue: vi.fn(),
  movePending: vi.fn(),
}));

vi.mock('@/api/search', () => ({
  fetchSearch: vi.fn(),
  fetchSearchV2: vi.fn(),
}));

vi.mock('@/api/favorites', () => ({
  fetchFavorites: vi.fn(async () => {
    throw new Error('network disabled in tests');
  }),
  addFavorite: vi.fn(),
  removeFavorite: vi.fn(),
  moveFavorite: vi.fn(),
}));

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

vi.mock('@/lib/device', () => ({
  buildDeviceInput: vi.fn(),
  ensureDevice: vi.fn(),
  getDevice: vi.fn(),
  clearDevice: vi.fn(),
}));

const playSnapshotMock = vi.mocked(playerApi.playSnapshot);
const fetchPlayerStateMock = vi.mocked(playerApi.fetchPlayerState);

const waveTrack: TrackSnapshot = {
  type: 'track',
  source_type: 'yandex_music',
  source_id: 'wave-1',
  title: 'волновой трек',
  artists: [{ name: 'x' }],
  duration_ms: 200000,
  cover_url: null,
  album: null,
  stream_url: null,
};
const saved: TrackSnapshot = { ...waveTrack, source_id: 'dl-1', title: 'скачанный' };
const savedNext: TrackSnapshot = { ...waveTrack, source_id: 'dl-2', title: 'следующий скачанный' };

/**
 * Воспроизведение репорта 2026-12-29: волна → офлайн → скачанное → онлайн.
 * Ручной next и автопереход (ended) расходятся, а возврат в волну по
 * исчерпанному окну оставляет плеер в «играющем молчании».
 */

describe('репро: волна → офлайн → скачанное → онлайн', () => {
  beforeEach(async () => {
    setActivePinia(createPinia());
    resetPlayerSession();
    vi.clearAllMocks();
    const auth = useAuthStore();
    auth.user = { id: 1 } as never;
    auth.token = 't';
    useOnlineStore().isOnline = false;
    useDevicesStore().myDeviceUuid = 'uuid-1';
    vi.spyOn(libraryCache, 'loadFavoritesCache').mockResolvedValue({
      tracks: [waveTrack, saved, savedNext],
      videos: [],
      albums: [],
      artists: [],
      playlists: [],
    });
    useFavoritesStore();
    await flushPromises();
    vi.spyOn(useDownloadsStore(), 'isDownloaded').mockImplementation(
      (snapshot) => snapshot.source_id === 'dl-1' || snapshot.source_id === 'dl-2',
    );
    bindTestPlayerDispatcher();
  });

  afterEach(() => {
    bindPlayerDispatcher(null);
    vi.restoreAllMocks();
  });

  /** Общая точка сценария: волна оборвалась, играет случайное скачанное. */
  async function reachOfflineFallback() {
    const player = usePlayerStore();
    applyTestPlayerState({ current_snapshot: waveTrack, is_playing: true, play_source: 'wave' });
    player.continueOfflineDownloads();
    await flushPromises();
    expect(shouldResumeWaveAfterCurrent()).toBe(true);
    expect(['dl-1', 'dl-2']).toContain(player.state.current_snapshot?.source_id);
    return player;
  }

  /** Сеть вернулась, активное устройство — мы, ручного выбора не было. */
  function backOnline() {
    const player = usePlayerStore();
    player.state = { ...player.state, active_device_id: 'uuid-1' };
    useOnlineStore().isOnline = true;
  }

  it('ручной next/prev после онлайна = автопереход: оба возвращают в волну (баг 74)', async () => {
    // Ветка А: ручной next.
    const playerA = await reachOfflineFallback();
    backOnline();
    const fetchWaveA = vi.spyOn(waveApi, 'fetchWaveWindow').mockResolvedValue([
      { ...waveTrack, source_id: 'wave-2', played: false },
    ] as never);
    playSnapshotMock.mockResolvedValue({ state: null, queue: [] } as never);
    await playerA.skipNext();
    await flushPromises();

    expect(fetchWaveA).toHaveBeenCalled();
    expect(playerA.state.play_source).toBe('wave');
    expect(playerA.state.current_snapshot?.source_id).toBe('wave-2');

    // Ветка Б: тот же старт, но ручной prev.
    setActivePinia(createPinia());
    resetPlayerSession();
    vi.clearAllMocks();
    useAuthStore().user = { id: 1 } as never;
    useAuthStore().token = 't';
    useOnlineStore().isOnline = false;
    useDevicesStore().myDeviceUuid = 'uuid-1';
    useFavoritesStore();
    await flushPromises();
    vi.spyOn(useDownloadsStore(), 'isDownloaded').mockImplementation(
      (snapshot) => snapshot.source_id === 'dl-1' || snapshot.source_id === 'dl-2',
    );
    bindTestPlayerDispatcher();

    const playerB = await reachOfflineFallback();
    const fetchWaveB = vi.spyOn(waveApi, 'fetchWaveWindow').mockResolvedValue([
      { ...waveTrack, source_id: 'wave-3', played: false },
    ] as never);
    playSnapshotMock.mockResolvedValue({ state: null, queue: [] } as never);
    backOnline();
    await playerB.skipPrevious();
    await flushPromises();

    expect(fetchWaveB).toHaveBeenCalled();
    expect(playerB.state.play_source).toBe('wave');
    expect(playerB.state.current_snapshot?.source_id).toBe('wave-3');
  });

  it('микро-онлайн: неудачный joinWave не сжигает флаг возврата (баг 78)', async () => {
    const player = await reachOfflineFallback();
    backOnline();
    // Окно не доехало: сеть сдохла прямо по дороге.
    const fetchWave = vi.spyOn(waveApi, 'fetchWaveWindow').mockRejectedValue(new Error('network'));
    await player.skipNext();
    await flushPromises();
    // Попытка была, возврата нет — но и флаг не снят: следующий шаг повторит.
    expect(fetchWave).toHaveBeenCalled();
    expect(shouldResumeWaveAfterCurrent()).toBe(true);
    expect(player.state.play_source).toBe('favorites');

    // Сеть устойчиво вернулась: тот же шаг теперь возвращает в волну.
    fetchWave.mockResolvedValue([{ ...waveTrack, source_id: 'wave-2', played: false }] as never);
    playSnapshotMock.mockResolvedValue({ state: null, queue: [] } as never);
    await player.skipNext();
    await flushPromises();
    expect(shouldResumeWaveAfterCurrent()).toBe(false);
    expect(player.state.play_source).toBe('wave');
    expect(player.state.current_snapshot?.source_id).toBe('wave-2');
  });

  it('осознанный выбор в офлайне: ни next, ни ended в волну не возвращают; reconnect отдаёт серверу реальное состояние', async () => {
    const player = await reachOfflineFallback();

    // Пользователь сам открыл список и включил конкретный скачанный трек.
    await player.playSnapshot(saved, 'favorites');
    expect(shouldResumeWaveAfterCurrent()).toBe(false);

    const fetchWave = vi.spyOn(waveApi, 'fetchWaveWindow');
    backOnline();

    // Сервер всё ещё на волне (офлайн-команды до него не доехали).
    playSnapshotMock.mockResolvedValue({
      state: {
        ...player.state,
        current_snapshot: saved,
        is_playing: true,
        play_source: 'favorites',
        active_device_id: 'uuid-1',
      },
      queue: [],
    } as never);
    fetchPlayerStateMock.mockResolvedValue({
      state: {
        ...player.state,
        current_snapshot: waveTrack,
        is_playing: true,
        play_source: 'wave',
        active_device_id: 'uuid-1',
      },
      queue: [],
    } as never);
    await resync();
    await flushPromises();

    // Актуальное состояние уехало на сервер: /play с реальным треком и источником.
    expect(playSnapshotMock).toHaveBeenCalledWith(
      expect.objectContaining({ source_id: 'dl-1' }),
      'favorites',
      expect.anything(),
      expect.anything(),
    );

    // И ни ручной, ни автоматический переход в волну не возвращают
    // (fetchWave не дёргается ни разу — ни сейчас, ни резолвером).
    await player.skipNext();
    await flushPromises();
    expect(fetchWave).not.toHaveBeenCalled();
    expect(player.state.play_source).toBe('favorites');

    player.handleTrackEnded();
    await flushPromises();
    expect(fetchWave).not.toHaveBeenCalled();
    expect(player.state.play_source).toBe('favorites');
  });

  it('ФАКТ 2: возврат в волну по окну без непроигранных оставляет is_playing на доигранном треке', async () => {
    const player = await reachOfflineFallback();
    const fetchWave = vi.spyOn(waveApi, 'fetchWaveWindow').mockResolvedValue([
      { ...waveTrack, played: true },
      { ...waveTrack, source_id: 'wave-2', played: true },
    ] as never);
    playSnapshotMock.mockResolvedValue({ state: null, queue: [] } as never);
    backOnline();

    const endedTrack = player.state.current_snapshot?.source_id;
    player.handleTrackEnded();
    await flushPromises();

    // playWaveWindow не нашёл played=false и молча вышел: стейт никто
    // не поправил — плеер «играет» доигранный элемент без звука,
    // следующего ended не будет (элемент уже на конце).
    expect(fetchWave).toHaveBeenCalledTimes(1);
    expect(playSnapshotMock).not.toHaveBeenCalled();
    expect(player.state.is_playing).toBe(true);
    expect(player.state.play_source).toBe('favorites');
    expect(player.state.current_snapshot?.source_id).toBe(endedTrack);
  });

  it('ФАКТ 3: серверное окно со played=false для уже слышанного трека играет его снова', async () => {
    const player = await reachOfflineFallback();
    // Сервер считает played позиционно и не знает, что трек реально звучал
    // (офлайн-фидбек не доехал) — отдаёт его с played=false.
    const heard: TrackSnapshot = { ...waveTrack, source_id: 'wave-heard' };
    const fetchWave = vi.spyOn(waveApi, 'fetchWaveWindow').mockResolvedValue([
      { ...heard, played: false },
    ] as never);
    playSnapshotMock.mockResolvedValue({ state: null, queue: [] } as never);
    backOnline();

    player.handleTrackEnded();
    await flushPromises();

    expect(fetchWave).toHaveBeenCalledTimes(1);
    expect(player.state.current_snapshot?.source_id).toBe('wave-heard');
    expect(player.state.play_source).toBe('wave');
  });
});
