import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import {
  bindMediaKeys,
  hardwareSkip,
  noteExternalTransport,
  runOwned,
  runOwnedAsync,
} from '@/player/adapters/media-keys';
import { useAuthStore } from '@/stores/auth';
import { useDevicesStore } from '@/stores/devices';
import { usePlayerStore } from '@/player/runtime/store';
import type { TrackSnapshot } from '@/types';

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
}));

import * as playerApi from '@/api/player';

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

function activePlayer(playing = true) {
  useAuthStore().user = { id: 1 } as never;
  useDevicesStore().myDeviceUuid = 'uuid-1';
  const player = usePlayerStore();
  player.state = {
    ...player.state,
    current_snapshot: track,
    is_playing: playing,
    active_device_id: 'uuid-1',
  };
  return player;
}

describe('player/adapters/media-keys (8d)', () => {
  // Модульный skipAt антидребезга переживает тест: монотонные часы для
  // каждого кейса гарантированно за пределами прежнего окна 400 мс.
  let clock = Date.now();

  beforeEach(() => {
    clock += 60_000;
    vi.useFakeTimers();
    vi.setSystemTime(clock);
    setActivePinia(createPinia());
    vi.clearAllMocks();
    vi.mocked(playerApi.pausePlayback).mockResolvedValue({ state: null, queue: [] } as never);
    vi.mocked(playerApi.resumePlayback).mockResolvedValue({ state: null, queue: [] } as never);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('runOwned и runOwnedAsync глушат эхо собственных play/pause, внешняя клавиша после окна проходит', async () => {
    const player = activePlayer(true);
    const transport = vi.spyOn(player, 'hardwareTransport').mockResolvedValue(undefined);

    runOwned(() => undefined);
    noteExternalTransport(false);
    expect(transport).not.toHaveBeenCalled();

    await runOwnedAsync(async () => undefined);
    noteExternalTransport(false);
    expect(transport).not.toHaveBeenCalled();

    vi.advanceTimersByTime(60);
    noteExternalTransport(false);
    expect(transport).toHaveBeenCalledWith('pause');
  });

  it('noteExternalTransport на пульте (не активное устройство) игнорируется', () => {
    const player = activePlayer(true);
    player.state = { ...player.state, active_device_id: 'other-uuid' };
    const transport = vi.spyOn(player, 'hardwareTransport').mockResolvedValue(undefined);

    noteExternalTransport(false);
    expect(transport).not.toHaveBeenCalled();
  });

  it('hardwareSkip: антидребезг 400 мс на поток повторов руля/клавиатуры', () => {
    const player = activePlayer(true);
    const next = vi.spyOn(player, 'skipNext').mockImplementation(() => undefined);
    const prev = vi.spyOn(player, 'skipPrevious').mockResolvedValue(undefined);

    hardwareSkip('next');
    hardwareSkip('next');
    expect(next).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(450);
    hardwareSkip('prev');
    expect(prev).toHaveBeenCalledTimes(1);
  });

  it('bindMediaKeys: MediaPlayPause зовёт hardwareTransport, повтор keydown и поля ввода игнорируются', () => {
    const player = activePlayer(true);
    const transport = vi.spyOn(player, 'hardwareTransport').mockResolvedValue(undefined);
    bindMediaKeys();

    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'MediaPlayPause' }));
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'MediaPlayPause', repeat: true }));
    const input = document.createElement('input');
    document.body.appendChild(input);
    input.dispatchEvent(new KeyboardEvent('keydown', { code: 'MediaPlayPause', bubbles: true }));
    input.remove();

    expect(transport).toHaveBeenCalledTimes(1);
    expect(transport).toHaveBeenCalledWith('pause');
  });

  it('bindMediaKeys: браузерная MediaSession nexttrack/previoustrack/play/pause ведут в те же команды', () => {
    const player = activePlayer(false);
    const transport = vi.spyOn(player, 'hardwareTransport').mockResolvedValue(undefined);
    const next = vi.spyOn(player, 'skipNext').mockImplementation(() => undefined);
    const handlers = new Map<string, () => void>();
    vi.stubGlobal('navigator', {
      ...navigator,
      mediaSession: {
        setActionHandler: (action: string, handler: () => void) => {
          handlers.set(action, handler);
        },
      },
    });

    bindMediaKeys();
    handlers.get('nexttrack')?.();
    handlers.get('play')?.();
    vi.advanceTimersByTime(450);
    handlers.get('previoustrack')?.();
    handlers.get('pause')?.();

    expect(next).toHaveBeenCalledTimes(1);
    expect(transport).toHaveBeenNthCalledWith(1, 'play');
    expect(transport).toHaveBeenNthCalledWith(2, 'pause');
  });
});
