import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { bindPlayerDispatcher, createDispatcher } from '@/player/runtime/dispatcher';
import { applyServerState, applySocketState, setLastPositionPushSeconds } from '@/player/runtime/server-sync';
import type { PlaybackDriver } from '@/player/drivers/types';
import { useAuthStore } from '@/stores/auth';
import { useDevicesStore } from '@/stores/devices';
import { useOnlineStore } from '@/stores/online';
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

const pausePlaybackMock = vi.mocked(playerApi.pausePlayback);
const resumePlaybackMock = vi.mocked(playerApi.resumePlayback);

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

function spyDriver() {
  const seek = vi.fn();
  const play = vi.fn();
  const pause = vi.fn();
  const load = vi.fn();
  const stop = vi.fn();
  const driver: PlaybackDriver = {
    load,
    play,
    pause,
    seek,
    stop,
  };
  return { driver, seek, play, pause, load, stop };
}

describe('runtime/dispatcher: маршрутизация команд стора (7b)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    bindPlayerDispatcher(null);
    pausePlaybackMock.mockReset();
    resumePlaybackMock.mockReset();
  });

  it('store.seek: кламп стора + driver.seek дёргается через диспетчер', () => {
    const { driver, seek } = spyDriver();
    bindPlayerDispatcher(createDispatcher({
      core: { isOffline: () => false, isPlayableOffline: () => false, rollId: () => 's' },
      driver,
    }));
    const player = usePlayerStore();
    player.state = { ...player.state, current_snapshot: track, is_playing: true, position_seconds: 30 };

    player.seek(60);
    expect(seek).toHaveBeenCalledWith(60);
    expect(player.state.position_seconds).toBe(60);

    // За длительность (200 с) — кламп стора, ядро видит ту же позицию.
    player.seek(500);
    expect(seek).toHaveBeenLastCalledWith(200);
    expect(player.state.position_seconds).toBe(200);
  });

  it('store.seek без диспетчера: стейт обновляется, драйвер молчит', () => {
    const player = usePlayerStore();
    player.state = { ...player.state, current_snapshot: track, is_playing: true, position_seconds: 30 };
    player.seek(60);
    expect(player.state.position_seconds).toBe(60);
  });

  it('restart решения движка (skipPrevious на позиции): driver.seek(0), позиция 0', async () => {
    const { driver, seek } = spyDriver();
    bindPlayerDispatcher(createDispatcher({
      core: { isOffline: () => false, isPlayableOffline: () => false, rollId: () => 's' },
      driver,
    }));
    const player = usePlayerStore();
    // Позиция за порогом рестарта: skipPrevious решает «трек с начала».
    player.state = { ...player.state, current_snapshot: track, is_playing: true, position_seconds: 90 };

    await player.skipPrevious();
    expect(seek).toHaveBeenCalledWith(0);
    expect(player.state.position_seconds).toBe(0);
    expect(player.state.is_playing).toBe(true);
  });
});

describe('runtime/dispatcher: транспорт через ядро (7c)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    bindPlayerDispatcher(null);
    pausePlaybackMock.mockReset();
    resumePlaybackMock.mockReset();
  });

  function bound() {
    const { driver, play, pause } = spyDriver();
    const dispatcher = createDispatcher({
      core: { isOffline: () => false, isPlayableOffline: () => false, rollId: () => 's' },
      driver,
    });
    bindPlayerDispatcher(dispatcher);
    return { dispatcher, play, pause };
  }

  /** Активное авторизованное устройство: canCommand и isActiveDevice true. */
  function activePlayer() {
    useAuthStore().user = { id: 1 } as never;
    useDevicesStore().myDeviceUuid = 'uuid-1';
    const player = usePlayerStore();
    player.state = {
      ...player.state,
      current_snapshot: track,
      is_playing: true,
      active_device_id: 'uuid-1',
    };
    return player;
  }

  it('togglePlay на играющем: driver.pause, is_playing и wantPlaying вниз', async () => {
    const { dispatcher, play, pause } = bound();
    const player = activePlayer();
    // Факт звука есть: иначе togglePlay решит «рассинхрон» и пнет движок.
    player.setAudioPlaying(true);
    pausePlaybackMock.mockResolvedValue({ state: { ...player.state, is_playing: false }, queue: [] } as never);

    await player.togglePlay();

    expect(pause).toHaveBeenCalledTimes(1);
    expect(play).not.toHaveBeenCalled();
    expect(player.state.is_playing).toBe(false);
    expect(dispatcher.state().wantPlaying).toBe(false);
  });

  it('togglePlay на паузе: driver.play, is_playing и wantPlaying вверх', async () => {
    const { dispatcher, play, pause } = bound();
    const player = activePlayer();
    player.state = { ...player.state, is_playing: false };
    resumePlaybackMock.mockResolvedValue({ state: { ...player.state, is_playing: true }, queue: [] } as never);

    await player.togglePlay();

    expect(play).toHaveBeenCalledTimes(1);
    expect(pause).not.toHaveBeenCalled();
    expect(player.state.is_playing).toBe(true);
    expect(dispatcher.state().wantPlaying).toBe(true);
  });

  it('ошибка паузы: откат возвращает транспорт — driver.play после driver.pause', async () => {
    const { play, pause } = bound();
    const player = activePlayer();
    player.setAudioPlaying(true);
    pausePlaybackMock.mockRejectedValue(new Error('network down'));

    await player.togglePlay();

    expect(pause).toHaveBeenCalledTimes(1);
    expect(play).toHaveBeenCalledTimes(1);
    expect(player.state.is_playing).toBe(true);
  });

  it('транспорт без диспетчера: стейт меняется, драйвер молчит', async () => {
    const player = activePlayer();
    player.setAudioPlaying(true);
    pausePlaybackMock.mockResolvedValue({ state: { ...player.state, is_playing: false }, queue: [] } as never);
    // Диспетчер не поднят (null): команда теряется, как и у seek.
    await player.togglePlay();
    expect(player.state.is_playing).toBe(false);
  });

  it('hardwareTransport(play) при молчащем элементе: resume через ядро → driver.play (8e)', async () => {
    const { play, pause } = bound();
    const player = activePlayer();
    // Сервер думает, что играем, а элемент молчит (audioPlaying=false).
    await player.hardwareTransport('play');

    expect(play).toHaveBeenCalledTimes(1);
    expect(pause).not.toHaveBeenCalled();
    expect(pausePlaybackMock).not.toHaveBeenCalled();
    expect(resumePlaybackMock).not.toHaveBeenCalled();
  });

  it('офлайн-фолбэк без скачанного (patchState is_playing=false): пауза через ядро → driver.pause (8e)', async () => {
    const { dispatcher, play, pause } = bound();
    const player = activePlayer();
    useOnlineStore().isOnline = false;
    player.state = { ...player.state, play_source: 'wave' };

    // Буфер нескачанной волны кончился, скачанного нет: сессия снимает
    // залипший is_playing через patchState боевого моста стора.
    await player.continueOfflineDownloads({ force: true });

    expect(pause).toHaveBeenCalledTimes(1);
    expect(play).not.toHaveBeenCalled();
    expect(player.state.is_playing).toBe(false);
    expect(dispatcher.state().wantPlaying).toBe(false);
  });
});

describe('runtime/dispatcher: серверные пуши и полная подмена → команды ядру (8e)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    bindPlayerDispatcher(null);
  });

  function bound() {
    const { driver, play, pause, seek } = spyDriver();
    const dispatcher = createDispatcher({
      core: { isOffline: () => false, isPlayableOffline: () => false, rollId: () => 's' },
      driver,
    });
    bindPlayerDispatcher(dispatcher);
    return { dispatcher, play, pause, seek };
  }

  function activeApplied() {
    useAuthStore().user = { id: 1 } as never;
    useDevicesStore().myDeviceUuid = 'uuid-1';
    const player = usePlayerStore();
    applyServerState(
      {
        state: {
          ...player.state,
          current_snapshot: track,
          is_playing: true,
          position_seconds: 10,
          version: 1,
          active_device_id: 'uuid-1',
        },
        queue: [],
      } as never,
      { force: true },
    );
    return player;
  }

  it('applySocketState: чужой seek на том же треке → driver.seek, без дубля', () => {
    const { seek } = bound();
    const player = activeApplied();
    setLastPositionPushSeconds(10);

    applySocketState({
      state: { ...player.state, position_seconds: 80, version: 2 },
      queue: [],
    } as never);

    expect(seek).toHaveBeenCalledTimes(1);
    expect(seek).toHaveBeenCalledWith(80);
  });

  it('applySocketState: эхо своего репорта позиции не дёргает driver.seek', () => {
    const { seek } = bound();
    const player = activeApplied();
    setLastPositionPushSeconds(10);

    applySocketState({
      state: { ...player.state, position_seconds: 10, version: 2, repeat_mode: 'all' },
      queue: [],
    } as never);

    expect(seek).not.toHaveBeenCalled();
  });

  it('applySocketState: чужая пауза → driver.pause один раз', () => {
    const { pause } = bound();
    const player = activeApplied();
    setLastPositionPushSeconds(10);

    applySocketState({
      state: { ...player.state, is_playing: false, position_seconds: 10, version: 2 },
      queue: [],
    } as never);

    expect(pause).toHaveBeenCalledTimes(1);
  });

  it('applyServerState на холодном старте: кеш «играет» против серверной паузы → driver.pause', () => {
    const { pause } = bound();
    useAuthStore().user = { id: 1 } as never;
    useDevicesStore().myDeviceUuid = 'uuid-1';
    const player = usePlayerStore();
    // Кеш гидрирован до ответа GET /player: активное устройство «играет».
    player.state = {
      ...player.state,
      current_snapshot: track,
      is_playing: true,
      position_seconds: 15,
      active_device_id: 'uuid-1',
    };

    applyServerState({
      state: { ...player.state, is_playing: false, position_seconds: 15, version: 3 },
      queue: [],
    } as never);

    expect(pause).toHaveBeenCalledTimes(1);
    expect(player.state.is_playing).toBe(false);
  });
});

describe('runtime/dispatcher: play-зеркало и ended-факты (7d)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    bindPlayerDispatcher(null);
    pausePlaybackMock.mockReset();
    resumePlaybackMock.mockReset();
    vi.mocked(playerApi.playSnapshot).mockReset();
  });

  function bound() {
    const { driver, play, pause, load, stop } = spyDriver();
    const dispatcher = createDispatcher({
      core: { isOffline: () => false, isPlayableOffline: () => false, rollId: () => 's' },
      driver,
    });
    bindPlayerDispatcher(dispatcher);
    return { dispatcher, play, pause, load, stop };
  }

  /** Активное авторизованное устройство: canCommand и isActiveDevice true. */
  function activePlayer() {
    useAuthStore().user = { id: 1 } as never;
    useDevicesStore().myDeviceUuid = 'uuid-1';
    const player = usePlayerStore();
    player.state = {
      ...player.state,
      current_snapshot: track,
      is_playing: true,
      active_device_id: 'uuid-1',
    };
    return player;
  }

  it('playSnapshot зеркалит выбор в ядро через sync: current/wantPlaying/позиция без дубля driver.load', async () => {
    const { dispatcher, load } = bound();
    const player = activePlayer();
    vi.mocked(playerApi.playSnapshot).mockResolvedValue({
      state: { ...player.state, is_playing: true },
      queue: [],
    } as never);

    await player.playSnapshot(track, 'favorites');

    expect(dispatcher.state().current?.source_id).toBe('t1');
    expect(dispatcher.state().wantPlaying).toBe(true);
    expect(dispatcher.state().positionSeconds).toBe(0);
    // С 8b зеркало идёт через sync: локальным запуском владеет стор,
    // повторный resolve-and-load из зеркала не испускается.
    expect(load).not.toHaveBeenCalled();
  });

  it('факт ended доходит до стора через onCommand; сам диспетчер эффектов не исполняет', () => {
    const player = activePlayer();
    const { driver, play, pause, load, stop } = spyDriver();
    // Вайринг как в main.ts: onCommand заводит факт в стор (гейты + возврат ядру).
    const dispatcher = createDispatcher({
      core: { isOffline: () => false, isPlayableOffline: () => false, rollId: () => 's' },
      driver,
      onCommand: (command) => {
        if (command.type === 'track-ended') player.handleTrackEnded();
      },
    });
    bindPlayerDispatcher(dispatcher);
    const spy = vi.spyOn(player, 'handleTrackEnded').mockImplementation(() => undefined);

    dispatcher.handleDriverEvent({ type: 'ended', snapshot: track });

    expect(spy).toHaveBeenCalledTimes(1);
    // Пока onCommand-заглушка не вернула команду ядру, драйвер чист.
    expect(play).not.toHaveBeenCalled();
    expect(pause).not.toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
  });
});

describe('runtime/dispatcher: синхронизация зеркала из серверных подмен (7e)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    bindPlayerDispatcher(null);
  });

  function boundDispatcher() {
    const { driver } = spyDriver();
    const dispatcher = createDispatcher({
      core: { isOffline: () => false, isPlayableOffline: () => false, rollId: () => 's' },
      driver,
    });
    bindPlayerDispatcher(dispatcher);
    return dispatcher;
  }

  it('applyServerState: зеркало учит current/транспорт/позицию/режимы', async () => {
    const dispatcher = boundDispatcher();
    const player = usePlayerStore();
    // Remote-пауза с позицией 42 и включённым повтором: стор и зеркало
    // обязаны увидеть одни и те же факты (эффектов у sync нет).
    applyServerState(
      {
        state: {
          ...player.state,
          current_snapshot: track,
          is_playing: false,
          position_seconds: 42,
          repeat_mode: 'all',
          shuffle_enabled: true,
          shuffle_seed: 'seed-1',
        },
        queue: [],
      } as never,
      { force: true },
    );
    expect(dispatcher.state().current?.source_id).toBe('t1');
    expect(dispatcher.state().wantPlaying).toBe(false);
    expect(dispatcher.state().positionSeconds).toBe(42);
    expect(dispatcher.state().repeatMode).toBe('all');
    expect(dispatcher.state().shuffleEnabled).toBe(true);
    expect(dispatcher.state().shuffleSeed).toBe('seed-1');
  });

  it('shuffle_seed null в серверном стейте не затирает сид зеркала', () => {
    const dispatcher = boundDispatcher();
    const player = usePlayerStore();
    applyServerState({ state: { ...player.state, shuffle_seed: 'keep-me' }, queue: [] } as never, { force: true });
    expect(dispatcher.state().shuffleSeed).toBe('keep-me');
    // Серверный стейт без сида (null): патч не должен перезаписать ключ.
    applyServerState({ state: { ...player.state, shuffle_seed: null }, queue: [] } as never, { force: true });
    expect(dispatcher.state().shuffleSeed).toBe('keep-me');
  });
});
