import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import * as playerApi from '@/api/player';
import {
  anchorFromAudio,
  anchorPosition,
  cancelPendingSeek,
  extrapolatedPosition,
  freezePositionAt,
  hasPendingSeek,
  initPlayerClock,
  positionSeconds,
  resetPlayerClock,
  SEEK_COMMIT_DELAY_MS,
  seek,
  seekRatio,
  startPositionTicker,
  stopPositionTicker,
  writeLocalPosition,
  type PlayerClockBridge,
} from '@/player/runtime/clock';
import { bindPlayerDispatcher, createDispatcher } from '@/player/runtime/dispatcher';
import { resetServerSync, setLastPositionPushSeconds, getLastPositionPushSeconds } from '@/player/runtime/server-sync';
import { isOfflinePlayback, isOfflinePlayable, resetPlayerSession } from '@/player/runtime/session';
import { useOnlineStore } from '@/stores/online';
import type { PlayerStateView, TrackSnapshot } from '@/types';

vi.mock('@/api/player', () => ({
  seekTo: vi.fn(),
}));

const seekToMock = vi.mocked(playerApi.seekTo);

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

function freshState(): PlayerStateView {
  return {
    id: 1,
    current_snapshot: track,
    position_seconds: 0,
    is_playing: true,
    repeat_mode: 'off',
    shuffle_enabled: false,
    version: 1,
    play_source: 'favorites',
    previous_play_source: 'favorites',
    previous_play_source_snapshot: null,
    context_ref: null,
    clips_enabled: false,
    shuffle_seed: null,
    active_device_id: 'mine',
    devices: [],
  };
}

function mockBridge(over: Partial<PlayerClockBridge> = {}) {
  const world = { state: freshState(), duration: 200 };
  const bridge: PlayerClockBridge = {
    getState: () => world.state,
    setPositionSeconds: (seconds) => {
      world.state = { ...world.state, position_seconds: seconds };
    },
    getDurationSeconds: () => world.duration,
    isActiveDevice: () => world.state.active_device_id === 'mine',
    canCommand: () => true,
    isServerUnreachable: () => false,
    withDevice: (run) => run({ origin_device_id: 'mine', command_id: 'c1' }),
    applyServerStateMerged: vi.fn(),
    toastError: vi.fn(),
    ...over,
  };
  initPlayerClock(bridge);
  return { bridge, world };
}

describe('runtime/clock: якорь, экстраполяция и seek (9b)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.useFakeTimers();
    resetServerSync();
    resetPlayerSession();
    seekToMock.mockReset();
    bindPlayerDispatcher(null);
    useOnlineStore().isOnline = true;
  });

  afterEach(() => {
    stopPositionTicker();
    cancelPendingSeek();
    bindPlayerDispatcher(null);
    vi.useRealTimers();
  });

  it('активное устройство: позиция только от якоря элемента, без дотика по часам', () => {
    const { world } = mockBridge();
    anchorFromAudio(12.6);
    expect(positionSeconds.value).toBe(13);

    vi.advanceTimersByTime(5_000);
    expect(positionSeconds.value, 'без timeupdate активное не дотикивает').toBe(13);

    anchorFromAudio(14.2);
    expect(positionSeconds.value).toBe(14);
    expect(extrapolatedPosition.value).toBe(14);
    void world;
  });

  it('пульт: экстраполирует от якоря по тикам тикера, на паузе замерзает', () => {
    const { world } = mockBridge();
    world.state = { ...world.state, active_device_id: 'other', position_seconds: 10 };
    anchorPosition();
    startPositionTicker();

    vi.advanceTimersByTime(3_000);
    expect(positionSeconds.value).toBe(13);

    // Как commitTransport: локальная позиция в стейт → пауза → пересадка якоря.
    world.state = { ...world.state, is_playing: false };
    writeLocalPosition();
    anchorPosition();
    vi.advanceTimersByTime(3_000);
    expect(world.state.position_seconds).toBe(13);
    expect(positionSeconds.value).toBe(13);
  });

  it('freezePositionAt фиксирует дробную позицию в целых секундах без отрицательных', () => {
    mockBridge();
    freezePositionAt(40.4);
    expect(positionSeconds.value).toBe(40);
    freezePositionAt(-5);
    expect(positionSeconds.value).toBe(0);
  });

  it('seek: кламп по длительности, команда ядру сразу, на сервер — один раз после паузы драга', () => {
    const seekSpy = vi.fn();
    bindPlayerDispatcher(
      createDispatcher({
        core: { isOffline: () => false, isPlayableOffline: () => false, rollId: () => 's' },
        driver: { load: vi.fn(), play: vi.fn(), pause: vi.fn(), seek: seekSpy, stop: vi.fn() },
      }),
    );
    const { world } = mockBridge();
    seekToMock.mockResolvedValue({ state: world.state, queue: [] } as never);

    seek(-10);
    seek(50.4);
    seek(80.6);
    expect(seekSpy).toHaveBeenLastCalledWith(81);
    expect(world.state.position_seconds).toBe(81);
    expect(hasPendingSeek()).toBe(true);
    expect(seekToMock).not.toHaveBeenCalled();

    vi.advanceTimersByTime(SEEK_COMMIT_DELAY_MS);
    expect(seekToMock).toHaveBeenCalledTimes(1);
    expect(seekToMock).toHaveBeenCalledWith(81, expect.objectContaining({ origin_device_id: 'mine' }));
    expect(hasPendingSeek()).toBe(false);

    seekRatio(2);
    expect(seekSpy).toHaveBeenLastCalledWith(200);
  });

  it('cancelPendingSeek отменяет отложенный коммит на сервер', () => {
    mockBridge();
    seek(30);
    expect(hasPendingSeek()).toBe(true);
    cancelPendingSeek();
    vi.advanceTimersByTime(SEEK_COMMIT_DELAY_MS * 2);
    expect(seekToMock).not.toHaveBeenCalled();
    expect(hasPendingSeek()).toBe(false);
  });

  it('тикер активного устройства шлёт периодический репорт и пишет локальную позицию после ответа', async () => {
    const { world, bridge } = mockBridge();
    seekToMock.mockImplementation(async () => ({
      state: { ...world.state, position_seconds: 0, version: 2 },
      queue: [],
    }));
    startPositionTicker();
    // Элемент за 10 с прислал timeupdate на 10-ю секунду — есть что репортить.
    anchorFromAudio(10);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(seekToMock).toHaveBeenCalledTimes(1);
    expect(seekToMock).toHaveBeenCalledWith(10, expect.any(Object));
    expect(bridge.applyServerStateMerged).toHaveBeenCalledTimes(1);
    expect(getLastPositionPushSeconds()).toBe(10);
    expect(world.state.position_seconds, 'округлённый серверный 0 не отмотал локальные 10 с').toBe(10);

    // Раньше интервала репорта повторно не шлём, даже если трек сменился.
    setLastPositionPushSeconds(null);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(seekToMock).toHaveBeenCalledTimes(1);
  });

  it('resetPlayerClock останавливает тикер и сбрасывает отложенный seek', () => {
    mockBridge();
    startPositionTicker();
    seek(25);
    resetPlayerClock();
    expect(hasPendingSeek()).toBe(false);
    vi.advanceTimersByTime(30_000);
    expect(seekToMock).not.toHaveBeenCalled();
    expect(isOfflinePlayback()).toBe(false);
    expect(isOfflinePlayable(track)).toBe(false);
  });
});
