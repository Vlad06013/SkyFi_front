import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { nextTick } from 'vue';
import { flushPromises } from '@vue/test-utils';
import { ApiError } from '@/api/http';
import * as devicesApi from '@/api/devices';
import * as favoritesApi from '@/api/favorites'; // DBG
import * as identity from '@/lib/device';
import * as playerApi from '@/api/player';
import * as queueApi from '@/api/queue';
import * as searchApi from '@/api/search';
import * as waveApi from '@/api/wave';
import * as libraryCache from '@/lib/library-cache';
import { useAuthStore } from '@/stores/auth';
import { useFavoritesStore } from '@/stores/favorites';
import { useDevicesStore } from '@/stores/devices';
import { useDownloadsStore } from '@/stores/downloads';
import { useOnlineStore } from '@/stores/online';
import { usePlayerStore } from '@/player/runtime/store';
import { useToastStore } from '@/stores/toast';
import { bindPlayerDispatcher, createDispatcher } from '@/player/runtime/dispatcher';
import { resetPlayerSession, shouldResumeWaveAfterCurrent } from '@/player/runtime/session';
import type { PlaybackDriver } from '@/player/drivers/types';
import { applyTestPlayerState, bindTestPlayerDispatcher } from '../test-dispatcher';
import { orderedContext } from '@/player/core/transitions';
import type { PlayerDevice, QueueItem, SearchPagePayload, TrackSnapshot, VideoSnapshot } from '@/types';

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

// Сети в тестах нет: дефолт — отказ (как реальный запрос в jsdom),
// конкретные ответы задают тесты.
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

const fetchQueueMock = vi.mocked(queueApi.fetchQueue);
const addToQueueMock = vi.mocked(queueApi.addToQueue);
const removeFromQueueMock = vi.mocked(queueApi.removeFromQueue);
const movePendingMock = vi.mocked(queueApi.movePending);
const fetchSearchMock = vi.mocked(searchApi.fetchSearch);
const patchPlaybackOptionsMock = vi.mocked(playerApi.patchPlaybackOptions);
const fetchPlayerStateMock = vi.mocked(playerApi.fetchPlayerState);
const pausePlaybackMock = vi.mocked(playerApi.pausePlayback);
const playSnapshotMock = vi.mocked(playerApi.playSnapshot);
const resumePlaybackMock = vi.mocked(playerApi.resumePlayback);
const activateDeviceMock = vi.mocked(devicesApi.activateDevice);
const ensureDeviceMock = vi.mocked(identity.ensureDevice);

const track: TrackSnapshot = {
  type: 'track',
  source_type: 'yandex_music',
  source_id: 't1',
  title: 'радиотишина',
  artists: [{ name: 'завтра' }],
  duration_ms: 200000,
  cover_url: null,
  album: null,
  stream_url: null,
};

function makeItem(id: number, position: number, snapshot: TrackSnapshot | null = track): QueueItem {
  return {
    id,
    player_state_id: 1,
    added_by_user_id: null,
    position,
    status: 'pending',
    snapshot,
  };
}

describe('runtime/store: очередь', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    fetchQueueMock.mockReset();
    addToQueueMock.mockReset();
    removeFromQueueMock.mockReset();
    movePendingMock.mockReset();
  });

  it('ensureQueue: грузит один раз и сортирует по position', async () => {
    fetchQueueMock.mockResolvedValue([makeItem(2, 2), makeItem(1, 1)] as never);
    const player = usePlayerStore();

    await player.ensureQueue();
    await player.ensureQueue();

    expect(fetchQueueMock).toHaveBeenCalledTimes(1);
    expect(player.queue.map((item) => item.id)).toEqual([1, 2]);
  });

  it('ensureQueue: при ошибке флажок сбрасывается — следующий вызов пробует снова', async () => {
    fetchQueueMock.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([] as never);
    const player = usePlayerStore();

    await player.ensureQueue();
    await player.ensureQueue();

    expect(fetchQueueMock).toHaveBeenCalledTimes(2);
    expect(player.queue).toEqual([]);
  });

  it('enqueueSnapshot: постит снапшот, очередь из ответа', async () => {
    addToQueueMock.mockResolvedValue([makeItem(5, 1)] as never);
    const player = usePlayerStore();

    const added = await player.enqueueSnapshot(track);

    expect(added).toBe(true);
    expect(addToQueueMock).toHaveBeenCalledWith(track);
    expect(player.queue.map((item) => item.id)).toEqual([5]);
  });

  it('enqueueSnapshot: ошибка — тост, очередь не тронута, false', async () => {
    addToQueueMock.mockRejectedValue(new Error('Слишком часто. Подождите.'));
    const player = usePlayerStore();
    const toast = useToastStore();

    const added = await player.enqueueSnapshot(track);

    expect(added).toBe(false);
    expect(player.queue).toEqual([]);
    expect(toast.toast?.error).toBe(true);
  });

  it('removeQueueItem: удаляет и подставляет серверную очередь', async () => {
    removeFromQueueMock.mockResolvedValue([makeItem(2, 1)] as never);
    const player = usePlayerStore();

    await player.removeQueueItem(1);

    expect(removeFromQueueMock).toHaveBeenCalledWith(1);
    expect(player.queue.map((item) => item.id)).toEqual([2]);
  });

  it('reorderQueue: переносит один элемент — id и целевая позиция', async () => {
    fetchQueueMock.mockResolvedValue([makeItem(1, 1), makeItem(2, 2), makeItem(3, 3)] as never);
    movePendingMock.mockResolvedValue([makeItem(3, 1), makeItem(1, 2), makeItem(2, 3)] as never);
    const player = usePlayerStore();
    await player.ensureQueue();

    await player.reorderQueue(0, 2);

    expect(movePendingMock).toHaveBeenCalledWith(1, 2);
    expect(player.queue.map((item) => item.id)).toEqual([3, 1, 2]);
  });

  it('reorderQueue: from === to — запроса нет', async () => {
    const player = usePlayerStore();
    await player.reorderQueue(1, 1);
    expect(movePendingMock).not.toHaveBeenCalled();
  });

  it('previewNext: первый элемент очереди', async () => {
    fetchQueueMock.mockResolvedValue([makeItem(1, 1), makeItem(2, 2)] as never);
    const player = usePlayerStore();
    await player.ensureQueue();

    expect(player.previewNext?.source_id).toBe('t1');
  });
});

const clip: VideoSnapshot = {
  type: 'video',
  source_type: 'yandex_music',
  source_id: 'v1',
  title: 'радиотишина (клип)',
  artists: [{ name: 'завтра' }],
  duration_ms: 150000,
  cover_url: null,
  watch_url: null,
};

describe('runtime/store: подмена снапшота клипом', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  function playingTrack() {
    const player = usePlayerStore();
    player.state = { ...player.state, current_snapshot: track, is_playing: true };
    return player;
  }

  it('клип подменяет трек в effectiveCurrent и длительности', () => {
    const player = playingTrack();
    expect(player.effectiveCurrent?.source_id).toBe('t1');
    expect(player.durationSeconds).toBe(200);

    player.toggleClips();
    player.setClipResolved(track, clip, [{ quality: 720, url: 'https://cdn.test/720.mp4' }]);

    expect(player.clipActive).toBe(true);
    expect(player.effectiveCurrent?.source_id).toBe('v1');
    // Ползунок живёт по длительности клипа, метаданные — по-прежнему трека.
    expect(player.durationSeconds).toBe(150);
    expect(player.title).toBe('радиотишина');
  });

  it('тогл обратно возвращает трек, общая позиция сохраняется', () => {
    const player = playingTrack();
    player.toggleClips();
    player.setClipResolved(track, clip, [{ quality: 720, url: 'https://cdn.test/720.mp4' }]);
    player.state = { ...player.state, is_playing: false, position_seconds: 42 };

    player.toggleClips();

    expect(player.clipActive).toBe(false);
    expect(player.effectiveCurrent?.source_id).toBe('t1');
    expect(player.durationSeconds).toBe(200);
    expect(player.state.position_seconds).toBe(42);
  });

  it('клип недоступен — остаёмся на треке', () => {
    const player = playingTrack();
    player.toggleClips();
    player.setClipUnavailable();

    expect(player.clipActive).toBe(false);
    expect(player.effectiveCurrent?.source_id).toBe('t1');
    expect(player.durationSeconds).toBe(200);
  });

  it('чистое видео в current — эффективный снапшот само видео', () => {
    const player = usePlayerStore();
    player.state = { ...player.state, current_snapshot: clip };

    expect(player.effectiveCurrent?.source_id).toBe('v1');
    expect(player.durationSeconds).toBe(150);
  });
});

describe('runtime/store: качество клипа', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it('прогрессив-список YouTube (один 360p) не сбрасывает выбор в HLS-режиме', () => {
    const player = usePlayerStore();
    player.setClipQuality(1080);

    player.setClipStreams([{ quality: 360, url: 'https://cdn.test/360.mp4' }]);

    expect(player.clipQuality).toBe(1080);
  });

  it('кламп по потокам — только явный (прогрессив-режим): выбор вне списка → максимум', () => {
    const player = usePlayerStore();
    player.setClipQuality(1080);
    player.setClipStreams([{ quality: 360, url: 'https://cdn.test/360.mp4' }]);

    player.clampClipQualityToStreams();

    expect(player.clipQuality).toBe(360);
  });

  it('кламп не трогает выбор, который есть в списке', () => {
    const player = usePlayerStore();
    player.setClipQuality(480);
    player.setClipStreams([
      { quality: 360, url: 'https://cdn.test/360.mp4' },
      { quality: 480, url: 'https://cdn.test/480.mp4' },
    ]);

    player.clampClipQualityToStreams();

    expect(player.clipQuality).toBe(480);
  });

  it('резолв следующего клипа не сбрасывает выбранное качество', () => {
    const player = usePlayerStore();
    player.setClipQuality(1080);

    player.setClipResolved(track, clip, [{ quality: 720, url: 'https://cdn.test/720.mp4' }]);

    expect(player.clipQuality).toBe(1080);
    expect(player.clipHlsAuto).toBe(false);
  });

  it('режим «Авто» переживает резолв следующего клипа', () => {
    const player = usePlayerStore();
    player.setClipQuality(720);
    player.setClipQualityAuto();

    player.setClipResolved(track, clip, [{ quality: 720, url: 'https://cdn.test/720.mp4' }]);

    expect(player.clipHlsAuto).toBe(true);
    expect(player.clipQuality).toBe(720);
  });
});

describe('runtime/store: рассинхрон сервера с реальным воспроизведением', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    bindPlayerDispatcher(null);
    pausePlaybackMock.mockReset();
    playSnapshotMock.mockReset();
    vi.useFakeTimers();
    vi.clearAllTimers();
  });

  afterEach(() => {
    bindPlayerDispatcher(null);
    vi.useRealTimers();
  });

  /** Шпион драйвера на диспетчере: пинок рассинхрона идёт командой resume ядру (8e). */
  function bindSpyDriver() {
    const driver: PlaybackDriver = { load: vi.fn(), play: vi.fn(), pause: vi.fn(), seek: vi.fn(), stop: vi.fn() };
    bindPlayerDispatcher(
      createDispatcher({
        core: { isOffline: () => false, isPlayableOffline: () => false, rollId: () => 'seed' },
        driver,
      }),
    );
    return driver;
  }

  /** Активное автризованное устройство, сервер уверен, что играем трек. */
  function desyncedPlayer() {
    const auth = useAuthStore();
    auth.user = { id: 1 } as never;
    const devices = useDevicesStore();
    devices.myDeviceUuid = 'uuid-1';
    const player = usePlayerStore();
    player.state = {
      ...player.state,
      current_snapshot: track,
      is_playing: true,
      active_device_id: 'uuid-1',
    };
    return player;
  }

  it('togglePlay: элемент молчит — пинок движка через ядро (driver.play), пауза на бэк не уходит', async () => {
    const driver = bindSpyDriver();
    const player = desyncedPlayer();

    await player.togglePlay();

    expect(pausePlaybackMock).not.toHaveBeenCalled();
    expect(driver.play).toHaveBeenCalledTimes(1);
    expect(driver.pause).not.toHaveBeenCalled();
    expect(player.state.is_playing).toBe(true);
  });

  it('togglePlay: элемент реально играет — обычная пауза', async () => {
    const driver = bindSpyDriver();
    const player = desyncedPlayer();
    player.setAudioPlaying(true);
    pausePlaybackMock.mockResolvedValue({ state: { ...player.state, is_playing: false }, queue: [] } as never);

    await player.togglePlay();

    expect(pausePlaybackMock).toHaveBeenCalledTimes(1);
    expect(driver.pause).toHaveBeenCalledTimes(1);
    expect(driver.play).not.toHaveBeenCalled();
  });

  it('isPlaying: грейс, затем честная пауза; элемент заиграл — сразу плей', async () => {
    const player = desyncedPlayer();
    expect(player.isPlaying).toBe(true);
    await vi.advanceTimersByTimeAsync(1_600);
    expect(player.isPlaying).toBe(false);
    player.setAudioPlaying(true);
    expect(player.isPlaying).toBe(true);
  });

  it('isPlaying: резолв клипа — загрузка, а не рассинхрон: пауза не подменяется', async () => {
    const player = desyncedPlayer();
    // Инвалидация клипа сменой трека (clearClip) доигрывает до резолва.
    await vi.advanceTimersByTimeAsync(0);
    player.setClipResolving();

    await vi.advanceTimersByTimeAsync(5_000);

    expect(player.isPlaying).toBe(true);
  });

  it('isPlaying: прогрев потока — тоже загрузка, значок держит плей', async () => {
    const player = desyncedPlayer();
    player.setStreamWarming(true);

    await vi.advanceTimersByTimeAsync(5_000);

    expect(player.isPlaying).toBe(true);
  });

  it('togglePlay во время резолва клипа — честная пауза, а не пинок движка', async () => {
    const driver = bindSpyDriver();
    const player = desyncedPlayer();
    await vi.advanceTimersByTimeAsync(0);
    player.setClipResolving();
    pausePlaybackMock.mockResolvedValue({ state: { ...player.state, is_playing: false }, queue: [] } as never);

    await player.togglePlay();

    expect(pausePlaybackMock).toHaveBeenCalledTimes(1);
    expect(driver.pause).toHaveBeenCalledTimes(1);
    expect(driver.play).not.toHaveBeenCalled();
  });

  it('isPlaying: пульт зеркалит сервер, пауза — сразу false', () => {
    const player = desyncedPlayer();
    player.state = { ...player.state, active_device_id: 'другое-устройство' };
    expect(player.isPlaying).toBe(true);

    const paused = desyncedPlayer();
    paused.state = { ...paused.state, is_playing: false };
    expect(paused.isPlaying).toBe(false);
  });

  it('playOrToggle: тап по текущему — тоггл, по иному — прямой запуск', async () => {
    const player = desyncedPlayer();
    player.setAudioPlaying(true);
    pausePlaybackMock.mockResolvedValue({ state: { ...player.state, is_playing: false }, queue: [] } as never);
    playSnapshotMock.mockResolvedValue({ state: { ...player.state }, queue: [] } as never);

    await player.playOrToggle(track);
    expect(pausePlaybackMock).toHaveBeenCalledTimes(1);
    expect(playSnapshotMock).not.toHaveBeenCalled();

    const other = { ...track, source_id: 't2' };
    await player.playOrToggle(other);
    expect(playSnapshotMock).toHaveBeenCalledTimes(1);
    expect(playSnapshotMock.mock.calls[0]?.[0]).toEqual(other);
  });

  it('загрузка страницы: автопауза выключена — паузу не шлём', async () => {
    const player = desyncedPlayer();
    pausePlaybackMock.mockResolvedValue({ state: { ...player.state, is_playing: false }, queue: [] } as never);

    player.applyServerState({ state: { ...player.state, is_playing: true }, queue: [] }, { force: true });
    await Promise.resolve();

    expect(pausePlaybackMock).not.toHaveBeenCalled();
    expect(player.state.is_playing).toBe(true);
  });

  it('загрузка страницы: неактивное устройство — паузу не шлём', async () => {
    const player = desyncedPlayer();
    player.state = { ...player.state, active_device_id: 'другое-устройство' };

    player.applyServerState({ state: { ...player.state }, queue: [] }, { force: true });
    await Promise.resolve();

    expect(pausePlaybackMock).not.toHaveBeenCalled();
  });

  it('загрузка страницы: гость (нет авторизации) — паузу не шлём', async () => {
    const devices = useDevicesStore();
    devices.myDeviceUuid = 'uuid-1';
    const player = usePlayerStore();
    player.state = {
      ...player.state,
      current_snapshot: track,
      is_playing: true,
      active_device_id: 'uuid-1',
    };

    player.applyServerState({ state: { ...player.state }, queue: [] }, { force: true });
    await Promise.resolve();

    expect(pausePlaybackMock).not.toHaveBeenCalled();
  });

  it('загрузка страницы: одноразовая — повторные применения стейта молчат', async () => {
    const player = desyncedPlayer();
    pausePlaybackMock.mockResolvedValue({ state: { ...player.state, is_playing: false }, queue: [] } as never);

    player.applyServerState({ state: { ...player.state, is_playing: true }, queue: [] }, { force: true });
    await Promise.resolve();
    player.applyServerState({ state: { ...player.state, is_playing: true }, queue: [] }, { force: true });
    await Promise.resolve();

    expect(pausePlaybackMock).not.toHaveBeenCalled();
  });

  it('реконсиляция: автопауза выключена — молчание паузу не шлёт', async () => {
    const player = desyncedPlayer();
    pausePlaybackMock.mockResolvedValue({ state: { ...player.state, is_playing: false }, queue: [] } as never);

    await vi.advanceTimersByTimeAsync(3_200);

    expect(pausePlaybackMock).not.toHaveBeenCalled();
    expect(player.state.is_playing).toBe(true);
  });

  it('реконсиляция: поток ещё грузится — паузу не шлём', async () => {
    const player = desyncedPlayer();
    player.setEngineLoading(true);
    pausePlaybackMock.mockResolvedValue({ state: { ...player.state, is_playing: false }, queue: [] } as never);

    await vi.advanceTimersByTimeAsync(6_000);

    expect(pausePlaybackMock).not.toHaveBeenCalled();
  });

  it('реконсиляция: поток греется до playing — паузу не шлём', async () => {
    const player = desyncedPlayer();
    player.setStreamWarming(true);
    pausePlaybackMock.mockResolvedValue({ state: { ...player.state, is_playing: false }, queue: [] } as never);

    await vi.advanceTimersByTimeAsync(6_000);

    expect(pausePlaybackMock).not.toHaveBeenCalled();
  });

  it('реконсиляция: элемент заиграл до тика — паузу отменили', async () => {
    const player = desyncedPlayer();
    pausePlaybackMock.mockResolvedValue({ state: { ...player.state, is_playing: false }, queue: [] } as never);

    await vi.advanceTimersByTimeAsync(1_000);
    player.setAudioPlaying(true);
    await vi.advanceTimersByTimeAsync(4_000);

    expect(pausePlaybackMock).not.toHaveBeenCalled();
    expect(player.isPlaying).toBe(true);
  });
});


describe('runtime/store: активация устройства', () => {
  const me: PlayerDevice = {
    device_uuid: 'uuid-1',
    name: 'Мой телефон',
    type: 'phone',
    last_seen_at: null,
  };
  const other: PlayerDevice = { ...me, device_uuid: 'uuid-2', name: 'Планшет' };

  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
    const auth = useAuthStore();
    auth.user = { id: 1 } as never;
    const devices = useDevicesStore();
    devices.myDeviceUuid = 'uuid-1';
  });

  /** Авторизованный стор с треком; активное устройство задаёт тест. */
  function playerWith(activeUuid: string | null, online: PlayerDevice[] = []) {
    const player = usePlayerStore();
    player.state = {
      ...player.state,
      current_snapshot: track,
      is_playing: false,
      active_device_id: activeUuid,
      devices: online,
    };
    return player;
  }

  it('activateDevice: ответ применяется к стейту плеера', async () => {
    const player = playerWith('uuid-1', [me, other]);
    activateDeviceMock.mockResolvedValue({
      state: { ...player.state, active_device_id: 'uuid-2' },
      queue: [],
    } as never);

    await expect(player.activateDevice('uuid-2')).resolves.toBe(true);

    expect(activateDeviceMock).toHaveBeenCalledWith('uuid-2', {
      origin_device_id: 'uuid-1',
      command_id: expect.any(String),
    });
    expect(player.state.active_device_id).toBe('uuid-2');
  });

  it('activateDevice: ошибка — откат активного в стейте, тост, false', async () => {
    const player = playerWith('uuid-1', [me, other]);
    activateDeviceMock.mockRejectedValue(new Error('бэк упал'));

    await expect(player.activateDevice('uuid-2')).resolves.toBe(false);

    expect(player.state.active_device_id).toBe('uuid-1');
    expect(useToastStore().toast?.error).toBe(true);
  });

  it('activateDevice: uuid ещё не гидрирован — ensurePresence поднимает его локально, команда уходит', async () => {
    const devices = useDevicesStore();
    devices.myDeviceUuid = null;
    ensureDeviceMock.mockResolvedValue({ uuid: 'uuid-1' });
    const player = playerWith(null);
    activateDeviceMock.mockResolvedValue({
      state: { ...player.state, active_device_id: 'uuid-2' },
      queue: [],
    } as never);

    await expect(player.activateDevice('uuid-2')).resolves.toBe(true);
    expect(activateDeviceMock).toHaveBeenCalledWith('uuid-2', {
      origin_device_id: 'uuid-1',
      command_id: expect.any(String),
    });
  });

  it('playSnapshot: я активен — ни resync, ни активации', async () => {
    const player = playerWith('uuid-1', [me]);
    playSnapshotMock.mockResolvedValue({ state: { ...player.state }, queue: [] } as never);

    await player.playSnapshot(track, 'favorites');

    expect(fetchPlayerStateMock).not.toHaveBeenCalled();
    expect(activateDeviceMock).not.toHaveBeenCalled();
    expect(playSnapshotMock).toHaveBeenCalledTimes(1);
  });

  it('playSnapshot: активного нет — /play без предварительной активации', async () => {
    const player = playerWith(null);
    playSnapshotMock.mockResolvedValue({ state: { ...player.state }, queue: [] } as never);

    await player.playSnapshot(track, 'favorites');

    expect(activateDeviceMock).not.toHaveBeenCalled();
    expect(fetchPlayerStateMock).not.toHaveBeenCalled();
    expect(playSnapshotMock).toHaveBeenCalledTimes(1);
  });

  it('playSnapshot: активно другое онлайн-устройство — остаёмся пультом', async () => {
    const player = playerWith('uuid-2', [other]);
    fetchPlayerStateMock.mockResolvedValue({
      state: { ...player.state, active_device_id: 'uuid-2', devices: [other] },
      queue: [],
    } as never);
    playSnapshotMock.mockResolvedValue({ state: { ...player.state }, queue: [] } as never);

    await player.playSnapshot(track, 'favorites');

    expect(activateDeviceMock).not.toHaveBeenCalled();
    expect(playSnapshotMock).toHaveBeenCalledTimes(1);
  });

  it('playSnapshot: пульт подменяет зеркало ответом, включая позицию 0', async () => {
    const player = playerWith('uuid-2', [other]);
    player.state = { ...player.state, is_playing: true, position_seconds: 40 };
    fetchPlayerStateMock.mockResolvedValue({
      state: { ...player.state },
      queue: [],
    } as never);
    const next: TrackSnapshot = { ...track, source_id: 't9', title: 'с пульта' };
    playSnapshotMock.mockResolvedValue({
      state: {
        ...player.state,
        current_snapshot: next,
        is_playing: true,
        position_seconds: 0,
        play_source: 'single',
        version: player.state.version + 1,
      },
      queue: [],
    } as never);

    await player.playSnapshot(next, 'single');

    expect(player.state.position_seconds).toBe(0);
    expect(player.state.current_snapshot).toMatchObject({ source_id: 't9' });
  });

  it('togglePlay (resume): активного нет — resume без активации', async () => {
    const player = playerWith(null);
    resumePlaybackMock.mockResolvedValue({
      state: { ...player.state, is_playing: true, active_device_id: 'uuid-1', devices: [me] },
      queue: [],
    } as never);

    await player.togglePlay();

    expect(activateDeviceMock).not.toHaveBeenCalled();
    expect(fetchPlayerStateMock).not.toHaveBeenCalled();
    expect(resumePlaybackMock).toHaveBeenCalledTimes(1);
    expect(player.state.is_playing).toBe(true);
  });

  it('togglePlay (пауза): чужое активное — пауза без активации и resync', async () => {
    const player = playerWith('uuid-2', [other]);
    player.state = { ...player.state, is_playing: true };
    pausePlaybackMock.mockResolvedValue({
      state: { ...player.state, is_playing: false },
      queue: [],
    } as never);

    await player.togglePlay();

    expect(pausePlaybackMock).toHaveBeenCalledTimes(1);
    expect(activateDeviceMock).not.toHaveBeenCalled();
    expect(fetchPlayerStateMock).not.toHaveBeenCalled();
  });

  it('applyActiveDevice: патчит стейт; повтор тем же uuid — без изменений', () => {
    const player = playerWith('uuid-1', [me]);

    player.applyActiveDevice('uuid-2');
    expect(player.state.active_device_id).toBe('uuid-2');

    player.applyActiveDevice(null);
    expect(player.state.active_device_id).toBeNull();
  });
});


describe('runtime/store: realtime-синхронизация', () => {
  const me: PlayerDevice = {
    device_uuid: 'uuid-1',
    name: 'Мой телефон',
    type: 'phone',
    last_seen_at: null,
  };
  const other: PlayerDevice = { ...me, device_uuid: 'uuid-2', name: 'Планшет' };

  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
    const auth = useAuthStore();
    auth.user = { id: 1 } as never;
    const devices = useDevicesStore();
    devices.myDeviceUuid = 'uuid-1';
    vi.mocked(playerApi.seekTo).mockResolvedValue({ state: null as never, queue: [] } as never);
  });

  describe('позиция: целые секунды от якоря, штамп не читается', () => {
    /** Зеркало пульта: играет чужое устройство, позиция из стейта 100. */
    function remoteMirror(over: Record<string, unknown> = {}) {
      const player = usePlayerStore();
      player.applyServerState(
        {
          state: {
            ...player.state,
            current_snapshot: track,
            is_playing: true,
            position_seconds: 100,
            active_device_id: 'uuid-2',
            devices: [other],
            ...over,
          },
          queue: [],
        } as never,
        { force: true },
      );
      return player;
    }

    it('штамп не докидывает elapsed: позиция стартует с якоря применения', () => {
      const player = remoteMirror();
      // Штампу 5 с — старая модель добавляла их к якорю. Теперь штамп не
      // читается вовсе: бэк свежит его в каждом broadcast'е, и докид
      // дёргал прогресс. Якорь — ровно применённая позиция.
      expect(player.positionSeconds).toBe(100);
    });

    it('пауза: позиция — якорь без движения', () => {
      const player = remoteMirror({ is_playing: false });
      expect(player.positionSeconds).toBe(100);
    });

    it('возраст штампа не влияет: позиция не схлопывается и не раздувается', () => {
      const player = remoteMirror({
      });
      expect(player.positionSeconds).toBe(100);
    });

    it('позиционный репорт не двигает экстраполяцию рывком', () => {
      const player = remoteMirror();
      const before = player.positionSeconds;

      // Репорт активного: позиция догнала экстраполяцию, штамп свежий.
      player.applySocketState({
        state: {
          ...player.state,
          position_seconds: Math.round(before),
          version: player.state.version + 1,
        },
        queue: [],
      });

      expect(Math.abs(player.positionSeconds - before)).toBeLessThan(1.5);
    });

    it('сокет-репорт с той же очередью не пересоздаёт список (новые объекты, то же содержимое)', () => {
      const player = remoteMirror();
      const items = [makeItem(1, 1)];
      player.applyServerState(
        { state: { ...player.state, version: player.state.version + 1 }, queue: items } as never,
        { force: true },
      );
      const queueRef = player.queue;

      player.applySocketState({
        state: { ...player.state, position_seconds: 101, version: player.state.version + 1 },
        queue: items.map((item) => ({ ...item })),
      });

      expect(player.queue).toBe(queueRef);
    });

    it('изменившаяся очередь из сокет-стейта применяется', () => {
      const player = remoteMirror();
      player.applyServerState(
        { state: { ...player.state, version: player.state.version + 1 }, queue: [makeItem(1, 1)] } as never,
        { force: true },
      );

      player.applySocketState({
        state: { ...player.state, version: player.state.version + 1 },
        queue: [makeItem(1, 1), makeItem(2, 2)],
      });

      expect(player.queue.map((item) => item.id)).toEqual([1, 2]);
    });

    it('ожидание буфера не двигает позицию активного устройства', () => {
      vi.useFakeTimers();
      try {
        const player = usePlayerStore();
        player.applyServerState(
          {
            state: {
              ...player.state,
              current_snapshot: track,
              is_playing: true,
              position_seconds: 10,
              active_device_id: 'uuid-1',
              devices: [me],
            },
            queue: [],
          } as never,
          { force: true },
        );
        player.setAudioPlaying(true);
        player.bindServerPlayback();
        const start = player.positionSeconds;
        vi.advanceTimersByTime(3000);
        // Флаг playing без timeupdate — тишина: полоса стоит.
        expect(player.positionSeconds).toBe(start);

        player.anchorFromAudio(12);
        expect(player.positionSeconds).toBe(12);

        player.setPlaybackStalled(true);
        vi.advanceTimersByTime(4000);
        expect(player.positionSeconds).toBe(12);

        player.setPlaybackStalled(false);
        vi.advanceTimersByTime(2000);
        expect(player.positionSeconds).toBe(12);
        player.anchorFromAudio(14);
        expect(player.positionSeconds).toBe(14);
      } finally {
        vi.useRealTimers();
      }
    });

    it('локальный seek пересаживает якорь — позиция сразу на новом месте', () => {
      vi.useFakeTimers();
      try {
        const player = usePlayerStore();
        // Я активен, играю; штамп 20-секундной давности (не читается).
        player.applyServerState(
          {
            state: {
              ...player.state,
              current_snapshot: track,
              is_playing: true,
              position_seconds: 30,
              active_device_id: 'uuid-1',
              devices: [me],
            },
            queue: [],
          } as never,
          { force: true },
        );

        player.seek(60);

        // Якорь пересажен seek'ом: никакой прилипший elapsed не добавляется.
        expect(player.positionSeconds).toBeGreaterThanOrEqual(60);
        expect(player.positionSeconds).toBeLessThan(62);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('reconnect: слияние по владению', () => {
    it('активное устройство: воспроизведение локальное, координация серверная', async () => {
      const player = usePlayerStore();
      // Холодный старт — первая загрузка всегда полной подменой.
      fetchPlayerStateMock.mockResolvedValue({
        state: {
          ...player.state,
          current_snapshot: track,
          is_playing: true,
          position_seconds: 10,
          active_device_id: 'uuid-1',
          devices: [me],
          version: 8,
        },
        queue: [],
      } as never);
      await player.resync();
      expect(player.state.position_seconds).toBe(10);

      // Локальная жизнь: играем дальше, позиция ушла вперёд. Источник
      // правды активного устройства — аудио-элемент: timeupdate двигает
      // якорь (state.position_seconds при этом может отставать).
      player.anchorFromAudio(77);

      // Reconnect: сервер отстал (последний репорт — 20), version вырос.
      fetchPlayerStateMock.mockResolvedValue({
        state: {
          ...player.state,
          position_seconds: 20,
          version: 11,
          active_device_id: 'uuid-1',
          devices: [me],
        },
        queue: [makeItem(5, 1)],
      } as never);
      await player.resync();

      expect(player.state.position_seconds).toBe(77);
      expect(player.state.is_playing).toBe(true);
      expect(player.state.current_snapshot?.source_id).toBe(track.source_id);
      expect(player.state.version).toBe(11);
      expect(player.queue.map((item) => item.id)).toEqual([5]);
    });

    it('пульт: reconnect — полная подмена зеркала', async () => {
      const player = usePlayerStore();
      fetchPlayerStateMock.mockResolvedValue({
        state: {
          ...player.state,
          current_snapshot: track,
          is_playing: true,
          position_seconds: 10,
          active_device_id: 'uuid-2',
          devices: [other],
          version: 8,
        },
        queue: [],
      } as never);
      await player.resync();

      player.state = { ...player.state, position_seconds: 77 };
      fetchPlayerStateMock.mockResolvedValue({
        state: { ...player.state, position_seconds: 20, version: 11 },
        queue: [],
      } as never);
      await player.resync();

      expect(player.state.position_seconds).toBe(20);
    });

    it('холодный старт активного устройства: подмена, не слияние', async () => {
      const player = usePlayerStore();
      fetchPlayerStateMock.mockResolvedValue({
        state: {
          ...player.state,
          current_snapshot: { ...track, source_id: 'srv-track' },
          is_playing: true,
          position_seconds: 55,
          active_device_id: 'uuid-1',
          devices: [me],
          version: 9,
        },
        queue: [],
      } as never);
      await player.resync();

      expect(player.state.current_snapshot?.source_id).toBe('srv-track');
      expect(player.state.position_seconds).toBe(55);
    });
  });
});


describe('runtime/store: version-gate сокет-стейтов', () => {
  const other: PlayerDevice = {
    device_uuid: 'uuid-2',
    name: 'Планшет',
    type: 'phone',
    last_seen_at: null,
  };

  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
    const auth = useAuthStore();
    auth.user = { id: 1 } as never;
    useDevicesStore().myDeviceUuid = 'uuid-1';
  });

  function applied(version: number) {
    const player = usePlayerStore();
    player.applyServerState(
      {
        state: { ...player.state, version, position_seconds: 10, active_device_id: 'uuid-2', devices: [other] },
        queue: [],
      } as never,
      { force: true },
    );
    return player;
  }

  it('тот же version — дубль, отбрасывается', () => {
    const player = applied(5);

    player.applySocketState({
      state: { ...player.state, position_seconds: 55, version: 5 },
      queue: [],
    });

    expect(player.state.position_seconds).toBe(10);
  });

  it('старший version отбрасывается', () => {
    const player = applied(5);

    player.applySocketState({
      state: { ...player.state, position_seconds: 99, version: 4 },
      queue: [],
    });

    expect(player.state.position_seconds).toBe(10);
  });

  it('свежий version применяется вместе с очередью из пейлоада', () => {
    const player = applied(5);

    player.applySocketState({
      state: { ...player.state, position_seconds: 55, version: 6 },
      queue: [makeItem(7, 1)],
    });

    expect(player.state.position_seconds).toBe(55);
    expect(player.queue.map((item) => item.id)).toEqual([7]);
  });
});


describe('runtime/store: context_ref команды /play', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
    const auth = useAuthStore();
    auth.user = { id: 1 } as never;
    useDevicesStore().myDeviceUuid = 'uuid-1';
  });

  /** Активное авторизованное устройство, играет плейлист с серверным ref. */
  function playlistPlayer() {
    const player = usePlayerStore();
    player.state = {
      ...player.state,
      current_snapshot: track,
      is_playing: true,
      active_device_id: 'uuid-1',
      play_source: 'playlist',
      context_ref: 'skyfi:pl-1',
    };
    playSnapshotMock.mockResolvedValue({ state: { ...player.state }, queue: [] } as never);
    return player;
  }

  function extraOf() {
    return playSnapshotMock.mock.calls.at(-1)?.[3] as { context_ref?: string | null } | undefined;
  }

  it('переход движка внутри плейлиста сохраняет серверный ref', async () => {
    const player = playlistPlayer();

    await player.playSnapshot(track, 'playlist', { rollSeed: false });

    expect(extraOf()?.context_ref).toBe('skyfi:pl-1');
  });

  it('явный contextRef из вызова побеждает над серверным', async () => {
    const player = playlistPlayer();

    await player.playSnapshot(track, 'playlist', { contextRef: 'skyfi:pl-2', rollSeed: false });

    expect(extraOf()?.context_ref).toBe('skyfi:pl-2');
  });

  it('queue ref не трогает — в очереди живёт прежний контекст возврата', async () => {
    const player = playlistPlayer();

    await player.playSnapshot(track, 'queue', { rollSeed: false });

    expect(extraOf()).not.toHaveProperty('context_ref');
  });

  it('single/favorites/uploads шлют null — их ref всегда null', async () => {
    const player = playlistPlayer();

    await player.playSnapshot(track, 'single', { rollSeed: false });
    expect(extraOf()?.context_ref).toBeNull();
    await player.playSnapshot(track, 'favorites', { rollSeed: false });
    expect(extraOf()?.context_ref).toBeNull();
    await player.playSnapshot(track, 'uploads', { rollSeed: false });
    expect(extraOf()?.context_ref).toBeNull();
  });
});

describe('runtime/store: резолвер контекста по паре источник+ref', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
    const auth = useAuthStore();
    auth.user = { id: 1 } as never;
    useDevicesStore().myDeviceUuid = 'uuid-1';
  });

  function searchPage(query: string, page: number, tracks: TrackSnapshot[]): SearchPagePayload {
    const empty = { items: [], total: 0, has_more: false };
    return {
      query,
      page,
      best: null,
      tracks: { items: tracks, total: tracks.length, has_more: false },
      albums: empty,
      artists: empty,
      playlists: empty,
      videos: empty,
    };
  }

  function trackOf(id: string): TrackSnapshot {
    return { ...track, source_id: id };
  }

  const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

  it('смена context_ref перечитывает контекст (плейлист А → плейлист Б)', async () => {
    const player = usePlayerStore();
    fetchSearchMock
      .mockResolvedValueOnce(searchPage('рок', 1, [trackOf('s1'), trackOf('s2')]) as never)
      .mockResolvedValueOnce(searchPage('джаз', 1, [trackOf('j1')]) as never);

    player.applyServerState(
      {
        state: {
          ...player.state,
          current_snapshot: trackOf('s1'),
          play_source: 'search',
          context_ref: 'рок',
          repeat_mode: 'all',
          version: 8,
        },
        queue: [],
      } as never,
      { force: true },
    );
    await flush();

    expect(fetchSearchMock).toHaveBeenCalledWith(expect.objectContaining({ q: 'рок' }));
    expect(player.previewNext?.source_id).toBe('s2');

    player.applyServerState(
      {
        state: {
          ...player.state,
          current_snapshot: trackOf('j1'),
          play_source: 'search',
          context_ref: 'джаз',
          repeat_mode: 'all',
          version: 9,
        },
        queue: [],
      } as never,
      { force: true },
    );
    await flush();

    expect(fetchSearchMock).toHaveBeenCalledTimes(2);
    expect(fetchSearchMock).toHaveBeenLastCalledWith(expect.objectContaining({ q: 'джаз' }));
    // Контекст сменился (repeat=all): превью циклится по новому одноэлементному списку.
    expect(player.previewNext?.source_id).toBe('j1');
  });

  it('тот же источник и тот же ref — повторного запроса нет', async () => {
    const player = usePlayerStore();
    fetchSearchMock.mockResolvedValue(searchPage('рок', 1, [trackOf('s1')]) as never);

    const state = {
      ...player.state,
      current_snapshot: trackOf('s1'),
      play_source: 'search',
      context_ref: 'рок',
    };
    player.applyServerState({ state: { ...state, version: 8 }, queue: [] } as never, { force: true });
    await flush();
    player.applyServerState({ state: { ...state, version: 9, position_seconds: 5 }, queue: [] } as never, {
      force: true,
    });
    await flush();

    expect(fetchSearchMock).toHaveBeenCalledTimes(1);
  });
});


describe('runtime/store: режим клипов — серверный clips_enabled', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
    const auth = useAuthStore();
    auth.user = { id: 1 } as never;
    useDevicesStore().myDeviceUuid = 'uuid-1';
  });

  function activePlayer() {
    const player = usePlayerStore();
    player.state = {
      ...player.state,
      current_snapshot: track,
      is_playing: true,
      active_device_id: 'uuid-1',
      clips_enabled: false,
    };
    return player;
  }

  it('toggleClips: оптимистично включает и шлёт PATCH /options', async () => {
    const player = activePlayer();
    patchPlaybackOptionsMock.mockResolvedValue({
      state: { ...player.state, clips_enabled: true },
      queue: [],
    } as never);

    await player.toggleClips();

    expect(player.clipMode).toBe(true);
    expect(patchPlaybackOptionsMock).toHaveBeenCalledWith(
      { clips_enabled: true },
      { origin_device_id: 'uuid-1', command_id: expect.any(String) },
    );
    // Ответ применили — зеркало совпадает с сервером.
    expect(player.state.clips_enabled).toBe(true);
  });

  it('toggleClips: ошибка — откат флага и клипа, тост', async () => {
    const player = activePlayer();
    player.setClipResolved(track, clip, [{ quality: 720, url: 'https://cdn.test/720.mp4' }]);
    patchPlaybackOptionsMock.mockRejectedValue(new Error('offline'));

    await player.toggleClips();

    expect(player.clipMode).toBe(false);
    expect(player.clipStatus).toBe('idle');
    expect(useToastStore().toast?.error).toBe(true);
  });

  it('серверный стейт с чужим устройством зеркалит режим: включили — резолвим, выключили — чистим клип', async () => {
    const player = activePlayer();
    player.state = { ...player.state, active_device_id: 'uuid-2' };
    player.setClipResolved(track, clip, [{ quality: 720, url: 'https://cdn.test/720.mp4' }]);

    player.applyServerState(
      { state: { ...player.state, clips_enabled: true, version: 20 }, queue: [] } as never,
      { force: true },
    );
    expect(player.clipMode).toBe(true);
    expect(player.clipActive).toBe(true);

    player.applyServerState(
      { state: { ...player.state, clips_enabled: false, version: 21 }, queue: [] } as never,
      { force: true },
    );
    // Режим выключили на другом устройстве — клип снят, играем аудио трека.
    expect(player.clipMode).toBe(false);
    expect(player.clipStatus).toBe('idle');
    expect(player.effectiveCurrent?.source_id).toBe('t1');
  });

  it('reconnect активного: слияние по владению берёт clips_enabled с сервера', async () => {
    const player = activePlayer();
    player.setClipResolved(track, clip, [{ quality: 720, url: 'https://cdn.test/720.mp4' }]);

    player.applyServerState({ state: { ...player.state, clips_enabled: true, version: 8 }, queue: [] } as never, {
      force: true,
    });
    // Локальная жизнь: пока были офлайн, сами выключили клипы.
    player.clipMode = false;

    fetchPlayerStateMock.mockResolvedValue({
      state: { ...player.state, clips_enabled: true, version: 9, active_device_id: 'uuid-1' },
      queue: [],
    } as never);
    await player.resync();

    expect(player.clipMode).toBe(true);
    expect(player.state.clips_enabled).toBe(true);
  });

  it('мок-режим (гость): тоглим локально, API молчит', async () => {
    useAuthStore().user = null;
    const player = usePlayerStore();
    player.state = { ...player.state, clips_enabled: false };

    await player.toggleClips();

    expect(player.clipMode).toBe(true);
    expect(player.state.clips_enabled).toBe(true);
    expect(patchPlaybackOptionsMock).not.toHaveBeenCalled();
  });
});

describe('runtime/store: офлайн', () => {
  const seekToMock = vi.mocked(playerApi.seekTo);

  beforeEach(() => {
    setActivePinia(createPinia());
    playSnapshotMock.mockReset();
    resumePlaybackMock.mockReset();
    pausePlaybackMock.mockReset();
    seekToMock.mockReset();
    const auth = useAuthStore();
    auth.user = { id: 1 } as never;
    auth.token = 't';
    useOnlineStore().isOnline = false;
  });

  it('нескачанный трек офлайн не запускается и не шлёт play', async () => {
    const player = usePlayerStore();

    await player.playSnapshot(track, 'single');

    expect(playSnapshotMock).not.toHaveBeenCalled();
    expect(player.state.current_snapshot).toBeNull();
    expect(player.state.is_playing).toBe(false);
    expect(useToastStore().toast).toBeNull();
  });

  it('play на уже «играющем» не шлёт resume', async () => {
    const player = usePlayerStore();
    player.state = { ...player.state, current_snapshot: track, is_playing: true };

    await player.togglePlay();

    expect(resumePlaybackMock).not.toHaveBeenCalled();
    expect(pausePlaybackMock).not.toHaveBeenCalled();
    expect(player.state.is_playing).toBe(true);
  });

  it('шафл офлайн доходит до ядра и не возвращает трек в начало', async () => {
    const player = usePlayerStore();
    const dispatcher = bindTestPlayerDispatcher();
    vi.spyOn(useDownloadsStore(), 'isDownloaded').mockReturnValue(true);
    const second: TrackSnapshot = { ...track, source_id: 't2', title: 'второй' };
    const third: TrackSnapshot = { ...track, source_id: 't3', title: 'третий' };
    await player.playSnapshot(track, 'single', { contextItems: [track, second, third] });
    player.anchorFromAudio(40);
    const before = player.positionSeconds;
    const list = [track, second, third];
    let seed = 'seed-fixed';
    let order = orderedContext(list, true, seed);
    for (let i = 0; order[order.length - 1]?.source_id === track.source_id && i < 20; i++) {
      seed = `seed-${i}`;
      order = orderedContext(list, true, seed);
    }
    player.state = { ...player.state, shuffle_enabled: true, shuffle_seed: seed };

    expect(player.positionSeconds).toBe(before);
    expect(dispatcher.state().shuffleEnabled).toBe(true);
    expect(dispatcher.state().shuffleSeed).toBe(seed);
    player.skipNext();
    const index = order.findIndex((item) => item.source_id === track.source_id);
    expect(player.state.current_snapshot?.source_id).toBe(order[index + 1]?.source_id);
  });

  it('повтор офлайн доходит до ядра и не возвращает трек в начало', async () => {
    const player = usePlayerStore();
    const dispatcher = bindTestPlayerDispatcher();
    vi.spyOn(useDownloadsStore(), 'isDownloaded').mockReturnValue(true);
    const second: TrackSnapshot = { ...track, source_id: 't2', title: 'второй' };
    await player.playSnapshot(track, 'single', { contextItems: [track, second] });
    player.anchorFromAudio(40);
    const before = player.positionSeconds;

    await player.toggleRepeat();

    expect(player.positionSeconds).toBe(before);
    expect(player.state.repeat_mode).toBe('all');
    expect(dispatcher.state().repeatMode).toBe('all');

    await player.toggleRepeat();

    expect(player.positionSeconds).toBe(before);
    expect(player.state.repeat_mode).toBe('one');
    expect(dispatcher.state().repeatMode).toBe('one');
    player.handleTrackEnded();
    expect(player.state.current_snapshot?.source_id).toBe(track.source_id);
  });

  it('seek не уходит на сервер', async () => {
    vi.useFakeTimers();
    const player = usePlayerStore();
    player.state = { ...player.state, current_snapshot: track, is_playing: true, position_seconds: 1 };

    player.seek(12);
    await vi.advanceTimersByTimeAsync(400);

    expect(seekToMock).not.toHaveBeenCalled();
    expect(player.state.position_seconds).toBe(12);
    vi.useRealTimers();
  });
});


describe('runtime/store: позиционный репорт', () => {
  const seekToMock = vi.mocked(playerApi.seekTo);
  const me: PlayerDevice = {
    device_uuid: 'uuid-1',
    name: 'Мой телефон',
    type: 'phone',
    last_seen_at: null,
  };

  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
    const auth = useAuthStore();
    auth.user = { id: 1 } as never;
    auth.token = 't';
    useOnlineStore().isOnline = true;
    useDevicesStore().myDeviceUuid = 'uuid-1';
  });

  it('репорт пишет локальную позицию в стейт — стейт не застывает на стартовом 0', async () => {
    vi.useFakeTimers();
    try {
      const player = usePlayerStore();
      player.applyServerState(
        {
          state: {
            ...player.state,
            current_snapshot: track,
            is_playing: true,
            position_seconds: 0,
            active_device_id: 'uuid-1',
            devices: [me],
          },
          queue: [],
        } as never,
        { force: true },
      );
      player.setAudioPlaying(true);
      player.bindServerPlayback();
      seekToMock.mockResolvedValue({
        state: { ...player.state, version: player.state.version + 1 },
        queue: [],
      } as never);

      // Секунды приходят из элемента, не из часов. Первый репорт (10 с):
      // координация из ответа, position_seconds — локальная точная,
      // а не застывший стартовый 0.
      player.anchorFromAudio(10);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(seekToMock).toHaveBeenCalledTimes(1);
      expect(player.state.position_seconds).toBe(10);

      player.anchorFromAudio(40);
      expect(player.positionSeconds).toBe(40);
    } finally {
      vi.useRealTimers();
    }
  });

  it('housekeeping-ивент с позицией своего репорта не отматывает позицию (merged)', async () => {
    vi.useFakeTimers();
    try {
      const player = usePlayerStore();
      player.applyServerState(
        {
          state: {
            ...player.state,
            current_snapshot: track,
            is_playing: true,
            position_seconds: 0,
            active_device_id: 'uuid-1',
            devices: [me],
          },
          queue: [],
        } as never,
        { force: true },
      );
      player.setAudioPlaying(true);
      player.bindServerPlayback();
      seekToMock.mockResolvedValue({
        state: { ...player.state, version: player.state.version + 1 },
        queue: [],
      } as never);

      player.anchorFromAudio(10);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(seekToMock).toHaveBeenCalledTimes(1);
      const reported = seekToMock.mock.calls[0][0] as number;
      // Элемент ушёл дальше уже отправленного репорта.
      player.anchorFromAudio(reported + 6);
      const positionBefore = player.positionSeconds;
      expect(positionBefore).toBeGreaterThan(reported + 3);

      // Бэк вещает housekeeping-ивент: версия новее, позиция — последний
      // наш репорт. Старый штамповый гейт считал такой ивент чужой командой
      // и применял стейт целиком: позиция схлопывалась в округлённый репорт,
      // вотчер подгонки отматывал элемент назад — «буксование».
      player.applySocketState({
        state: {
          ...player.state,
          position_seconds: reported,
          version: player.state.version + 1,
        },
        queue: [],
      });

      // Слияние: позиция не отмоталась к репорту, стейт несёт локальную.
      expect(player.positionSeconds).toBeGreaterThan(positionBefore - 1);
      expect(Math.abs(player.state.position_seconds - Math.round(player.positionSeconds))).toBeLessThan(2);
      expect(player.state.is_playing).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shuffle на играющем устройстве не дёргает позицию (ответ своей команды — слияние)', async () => {
    vi.useFakeTimers();
    try {
      const player = usePlayerStore();
      player.applyServerState(
        {
          state: {
            ...player.state,
            current_snapshot: track,
            is_playing: true,
            position_seconds: 0,
            active_device_id: 'uuid-1',
            devices: [me],
          },
          queue: [],
        } as never,
        { force: true },
      );
      player.setAudioPlaying(true);
      player.bindServerPlayback();
      fetchPlayerStateMock.mockResolvedValue(undefined as never);
      seekToMock.mockResolvedValue({ state: null, queue: [] } as never);

      // Элемент на 30-й секунде, серверный замер в ответе — 0.
      player.anchorFromAudio(30);
      const before = player.positionSeconds;
      expect(before).toBe(30);

      patchPlaybackOptionsMock.mockResolvedValue({
        state: {
          ...player.state,
          shuffle_enabled: true,
          shuffle_seed: 'seed-2',
          position_seconds: 0,
          version: player.state.version + 1,
        },
        queue: [],
      } as never);
      await player.toggleShuffle();

      // Раньше force-подмена пересаживала якорь на серверный замер (0) —
      // движок отматывал элемент, клик shuffle дёргал звук.
      expect(player.positionSeconds).toBeGreaterThanOrEqual(before - 1);
      expect(player.state.shuffle_enabled).toBe(true);
      expect(player.state.shuffle_seed).toBe('seed-2');
    } finally {
      vi.useRealTimers();
    }
  });

  it('поздний ответ своего /play не отматывает уже играющий трек на начало', async () => {
    vi.useFakeTimers();
    try {
      const player = usePlayerStore();
      player.applyServerState(
        {
          state: {
            ...player.state,
            current_snapshot: track,
            is_playing: true,
            position_seconds: 0,
            active_device_id: 'uuid-1',
            devices: [me],
          },
          queue: [],
        } as never,
        { force: true },
      );
      player.setAudioPlaying(true);
      player.bindServerPlayback();
      seekToMock.mockResolvedValue({ state: null, queue: [] } as never);

      const next: TrackSnapshot = { ...track, source_id: 't2', title: 'другой' };
      let resolvePlay: (value: unknown) => void = () => undefined;
      playSnapshotMock.mockReturnValue(
        new Promise((resolve) => {
          resolvePlay = resolve;
        }) as never,
      );

      const pending = player.playSnapshot(next, 'favorites');
      player.anchorFromAudio(8);
      const before = player.positionSeconds;
      expect(before).toBeGreaterThanOrEqual(7);

      resolvePlay({
        state: {
          ...player.state,
          current_snapshot: next,
          is_playing: true,
          position_seconds: 0,
          play_source: 'favorites',
          context_ref: 'fav',
          version: player.state.version + 1,
        },
        queue: [],
      });
      await pending;

      expect(player.positionSeconds).toBeGreaterThanOrEqual(before - 1);
      expect(player.state.position_seconds).toBeGreaterThanOrEqual(before - 1);
      expect(player.state.context_ref).toBe('fav');
      expect(player.state.play_source).toBe('favorites');
      expect(player.state.current_snapshot).toMatchObject({ source_id: 't2' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('сокет-ивент с чужой позицией применяется целиком (seek с пульта)', async () => {
    vi.useFakeTimers();
    try {
      const player = usePlayerStore();
      player.applyServerState(
        {
          state: {
            ...player.state,
            current_snapshot: track,
            is_playing: true,
            position_seconds: 0,
            active_device_id: 'uuid-1',
            devices: [me],
          },
          queue: [],
        } as never,
        { force: true },
      );
      player.setAudioPlaying(true);
      player.bindServerPlayback();
      seekToMock.mockResolvedValue({
        state: { ...player.state, version: player.state.version + 1 },
        queue: [],
      } as never);
      await vi.advanceTimersByTimeAsync(10_000);

      // Пульт seek'нул на 42: позиция не наша — активное устройство подчиняется.
      player.applySocketState({
        state: {
          ...player.state,
          position_seconds: 42,
          version: player.state.version + 1,
        },
        queue: [],
      });

      expect(player.state.position_seconds).toBe(42);
    } finally {
      vi.useRealTimers();
    }
  });

  it('активное устройство стоит, пока элемент не сообщил новую секунду', async () => {
    vi.useFakeTimers();
    try {
      const player = usePlayerStore();
      player.applyServerState(
        {
          state: {
            ...player.state,
            current_snapshot: track,
            is_playing: true,
            position_seconds: 10,
            active_device_id: 'uuid-1',
            devices: [me],
          },
          queue: [],
        } as never,
        { force: true },
      );
      player.setAudioPlaying(true);
      player.bindServerPlayback();

      expect(player.positionSeconds).toBe(10);
      await vi.advanceTimersByTimeAsync(2000);
      expect(player.positionSeconds).toBe(10);
      player.anchorFromAudio(11);
      expect(player.positionSeconds).toBe(11);
      player.anchorFromAudio(12);
      expect(player.positionSeconds).toBe(12);
    } finally {
      vi.useRealTimers();
    }
  });

  it('пульт с клипом: своего видео нет — зеркало тикает по часам', async () => {
    vi.useFakeTimers();
    try {
      // resync в bindServerPlayback не должен приносить чужой стейт из
      // протухшей реализации мока (clearAllMocks чистит вызовы, не реализации).
      fetchPlayerStateMock.mockResolvedValue(undefined as never);
      const player = usePlayerStore();
      player.applyServerState(
        {
          state: {
            ...player.state,
            current_snapshot: track,
            is_playing: true,
            position_seconds: 0,
            active_device_id: 'uuid-2',
            devices: [me, { device_uuid: 'uuid-2', name: 'ТВ', type: 'tv', last_seen_at: null }],
          },
          queue: [],
        } as never,
        { force: true },
      );
      player.clipMode = true;
      player.setClipResolved(track, clip, [{ quality: 720, url: 'https://cdn.test/720.mp4' }]);
      player.bindServerPlayback();

      expect(player.clipActive).toBe(true);
      // Потоки — только на активном устройстве: пульт показывает обложку,
      // локального видео нет — позиция идёт по часам, как аудио-зеркало.
      await vi.advanceTimersByTimeAsync(5_000);
      expect(player.positionSeconds).toBe(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it('пульт в окне резолва клипа: зеркало тикает по часам', async () => {
    vi.useFakeTimers();
    try {
      fetchPlayerStateMock.mockResolvedValue(undefined as never);
      const player = usePlayerStore();
      player.applyServerState(
        {
          state: {
            ...player.state,
            current_snapshot: track,
            is_playing: true,
            position_seconds: 0,
            active_device_id: 'uuid-2',
            devices: [me],
          },
          queue: [],
        } as never,
        { force: true },
      );
      player.clipMode = true;
      player.setClipResolving();
      player.bindServerPlayback();

      await vi.advanceTimersByTimeAsync(4_000);
      expect(player.positionSeconds).toBe(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('пульт без клипа: зеркало аудио тикает по часам', async () => {
    vi.useFakeTimers();
    try {
      fetchPlayerStateMock.mockResolvedValue(undefined as never);
      const player = usePlayerStore();
      player.applyServerState(
        {
          state: {
            ...player.state,
            current_snapshot: track,
            is_playing: true,
            position_seconds: 0,
            active_device_id: 'uuid-2',
            devices: [me],
          },
          queue: [],
        } as never,
        { force: true },
      );
      player.bindServerPlayback();

      await vi.advanceTimersByTimeAsync(3_000);
      expect(player.positionSeconds).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('пауза не сбрасывает позицию в 0: на сервер и в стейт уходит локальная', async () => {
    vi.useFakeTimers();
    try {
      const player = usePlayerStore();
      player.applyServerState(
        {
          state: {
            ...player.state,
            current_snapshot: track,
            is_playing: true,
            position_seconds: 0,
            active_device_id: 'uuid-1',
            devices: [me],
          },
          queue: [],
        } as never,
        { force: true },
      );
      player.setAudioPlaying(true);
      player.bindServerPlayback();
      seekToMock.mockResolvedValue({ state: null as never, queue: [] } as never);
      // Бэк на паузу отвечает стейтом с присланной позицией (api.md §5).
      pausePlaybackMock.mockImplementation(
        (_fields, seconds) =>
          Promise.resolve({
            state: { ...player.state, is_playing: false, position_seconds: seconds ?? 0 },
            queue: [],
          }) as never,
      );

      // Элемент на 15-й секунде: сырое state.position_seconds всё ещё 0.
      // Пауза обязана взять локальную — раньше брала сырую и бросала прогресс в 0.
      player.anchorFromAudio(15);
      await player.togglePlay();

      const sent = pausePlaybackMock.mock.calls[0]?.[1] as number;
      expect(sent).toBeGreaterThanOrEqual(14);
      expect(player.state.position_seconds).toBeGreaterThanOrEqual(14);
      expect(player.positionSeconds).toBeGreaterThanOrEqual(14);
      expect(player.state.is_playing).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('runtime/store: сессия устройства при команде', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    pausePlaybackMock.mockReset();
  });

  function playingWithoutHydratedUuid(authed = true) {
    if (authed) {
      const auth = useAuthStore();
      auth.user = { id: 1 } as never;
    }
    const devices = useDevicesStore();
    // uuid ещё не гидрирован: ensurePresence поднимет его локально (сети нет).
    devices.myDeviceUuid = null;
    const player = usePlayerStore();
    player.state = {
      ...player.state,
      current_snapshot: track,
      is_playing: true,
      active_device_id: null,
    };
    player.setAudioPlaying(true);
    return player;
  }

  it('uuid гидрируется локально при первой команде — запрос уходит', async () => {
    const player = playingWithoutHydratedUuid();
    ensureDeviceMock.mockResolvedValue({ uuid: 'uuid-1' });
    pausePlaybackMock.mockResolvedValue({
      state: { ...player.state, is_playing: false, position_seconds: 0 },
      queue: [],
    } as never);

    await player.togglePlay();

    expect(ensureDeviceMock).toHaveBeenCalledTimes(1);
    expect(pausePlaybackMock).toHaveBeenCalledTimes(1);
    expect(pausePlaybackMock.mock.calls[0]?.[0]).toEqual({
      origin_device_id: 'uuid-1',
      command_id: expect.any(String),
    });
    expect(useToastStore().toast).toBeNull();
  });

  it('разлогинен — команда не уходит, тоста нет (локальный транспорт)', async () => {
    const player = playingWithoutHydratedUuid(false);

    await player.togglePlay();

    expect(ensureDeviceMock).not.toHaveBeenCalled();
    expect(pausePlaybackMock).not.toHaveBeenCalled();
    expect(useToastStore().toast).toBeNull();
  });
});

describe('runtime/store: выход из аккаунта', () => {
  const me: PlayerDevice = {
    device_uuid: 'uuid-1',
    name: 'Мой телефон',
    type: 'phone',
    last_seen_at: null,
  };

  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
    const auth = useAuthStore();
    auth.user = { id: 1 } as never;
    auth.token = 't';
    useOnlineStore().isOnline = true;
    useDevicesStore().myDeviceUuid = 'uuid-1';
    fetchPlayerStateMock.mockResolvedValue({ state: null, queue: [] } as never);
    fetchQueueMock.mockResolvedValue([] as never);
  });

  it('logout останавливает воспроизведение и чистит стейт/очередь/контекст', async () => {
    const player = usePlayerStore();
    player.applyServerState(
      {
        state: {
          ...player.state,
          current_snapshot: track,
          is_playing: true,
          position_seconds: 42,
          active_device_id: 'uuid-1',
          devices: [me],
        },
        queue: [makeItem(1, 1)],
      } as never,
      { force: true },
    );
    player.setAudioPlaying(true);
    player.bindServerPlayback();
    expect(player.state.is_playing).toBe(true);

    useAuthStore().user = null;
    await nextTick();

    expect(player.state.current_snapshot).toBeNull();
    expect(player.state.is_playing).toBe(false);
    expect(player.state.position_seconds).toBe(0);
    expect(player.queue).toEqual([]);
    expect(player.audioPlaying).toBe(false);
    expect(player.expanded).toBe(false);
  });

  it('после logout команды не уходят на бэк и не тостят', async () => {
    const player = usePlayerStore();
    player.bindServerPlayback();
    useAuthStore().user = null;
    await nextTick();

    await player.togglePlay();
    await player.playSnapshot(track, 'single');

    expect(playSnapshotMock).not.toHaveBeenCalled();
    expect(resumePlaybackMock).not.toHaveBeenCalled();
    expect(useToastStore().toast).toBeNull();
  });
});

describe('runtime/store: восстановление соединения после офлайн-сессии', () => {
  const me: PlayerDevice = {
    device_uuid: 'uuid-1',
    name: 'Мой телефон',
    type: 'phone',
    last_seen_at: null,
  };
  const trackB: TrackSnapshot = { ...track, source_id: 't2', title: 'офлайн-трек' };

  beforeEach(() => {
    setActivePinia(createPinia());
    resetPlayerSession();
    bindTestPlayerDispatcher();
    vi.clearAllMocks();
    const auth = useAuthStore();
    auth.user = { id: 1 } as never;
    auth.token = 't';
    useOnlineStore().isOnline = true;
    useDevicesStore().myDeviceUuid = 'uuid-1';
    fetchQueueMock.mockResolvedValue([] as never);
  });

  afterEach(() => {
    bindPlayerDispatcher(null);
    vi.restoreAllMocks();
  });

  it('reconnect не подменяет локальные трек/паузу протухшим серверным стейтом', async () => {
    const player = usePlayerStore();
    // Онлайн-стейт до офлайна: трек A играет на этом устройстве.
    player.applyServerState(
      {
        state: {
          ...player.state,
          current_snapshot: track,
          is_playing: true,
          position_seconds: 100,
          active_device_id: 'uuid-1',
          devices: [me],
        },
        queue: [],
      } as never,
      { force: true },
    );
    player.bindServerPlayback();

    // Офлайн: пользователь включил скачанный трек B и поставил его на паузу.
    vi.spyOn(useDownloadsStore(), 'isDownloaded').mockReturnValue(true);
    useOnlineStore().isOnline = false;
    await player.playSnapshot(trackB, 'single');
    player.setAudioPlaying(true);
    await player.togglePlay();
    expect(player.state.current_snapshot?.source_id).toBe('t2');
    expect(player.state.is_playing).toBe(false);

    // Reconnect: сервер помнит доофлайновый стейт (трек A, играет, 100 с,
    // активное устройство протухло). Раньше force-подмена воскрешала его:
    // трек A «включался», позиция отматывалась, локальная пауза слетала.
    fetchPlayerStateMock.mockResolvedValue({
      state: {
        ...player.state,
        current_snapshot: track,
        is_playing: true,
        position_seconds: 100,
        active_device_id: null,
        version: player.state.version + 5,
      },
      queue: [],
    } as never);
    useOnlineStore().isOnline = true;
    await flushPromises();

    expect(player.state.current_snapshot?.source_id).toBe('t2');
    expect(player.state.is_playing).toBe(false);
    expect(player.state.position_seconds).toBeLessThan(5);
  });

  it('reconnect после офлайн-фолбэка волны пересобирает контекст по полному избранному', async () => {
    const player = usePlayerStore();
    // Сервер помнит волну: не-скачанный трек играет на этом устройстве.
    fetchPlayerStateMock.mockResolvedValue({
      state: {
        ...player.state,
        current_snapshot: track,
        is_playing: true,
        play_source: 'wave',
        repeat_mode: 'all',
        active_device_id: 'uuid-1',
        version: 10,
        devices: [me],
      },
      queue: [],
    } as never);
    player.bindServerPlayback();
    await flushPromises();
    expect(player.state.play_source).toBe('wave');

    // Полное избранное: track (не скачан) + trackB (скачан).
    vi.mocked(favoritesApi.fetchFavorites).mockResolvedValue({
      tracks: [track, trackB],
      videos: [],
      albums: [],
      artists: [],
      playlists: [],
    } as never);
    const favorites = useFavoritesStore();
    await favorites.fetchAll();
    expect(favorites.tracks).toHaveLength(2);

    // Офлайн: буфер волны кончился — включается скачанное избранное.
    vi.spyOn(useDownloadsStore(), 'isDownloaded').mockImplementation(
      (snap: { source_id?: string }) => snap?.source_id === 't2',
    );
    useOnlineStore().isOnline = false;
    await player.continueOfflineDownloads({ force: true });
    expect(player.state.current_snapshot?.source_id).toBe('t2');
    expect(player.state.play_source).toBe('favorites');

    // Сеть вернулась: текущий (скачанный) трек доигрывает (баг 36)...
    playSnapshotMock.mockResolvedValue({ state: { ...player.state, position_seconds: 0 }, queue: [] } as never);
    useOnlineStore().isOnline = true;
    await flushPromises();
    expect(player.state.current_snapshot?.source_id).toBe('t2');

    // ...но контекст — уже полное избранное (баг 38): пока трек доигрывает.
    // Ручной next с ждущим возвратом в волну = автопереход (баг 74):
    // уходим в волну, а не на следующий трек избранного.
    const fetchWave = vi.spyOn(waveApi, 'fetchWaveWindow').mockResolvedValue([
      { ...track, source_id: 'w9', played: false },
    ] as never);
    player.skipNext();
    await flushPromises();
    expect(fetchWave).toHaveBeenCalled();
    expect(playSnapshotMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ source_id: 't1' }),
      'favorites',
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
    expect(player.state.play_source).toBe('wave');
  });

  it('reconnect без офлайн-сессии (пульт): стейт подменяется серверным', async () => {
    const player = usePlayerStore();
    player.applyServerState(
      {
        state: {
          ...player.state,
          current_snapshot: track,
          is_playing: true,
          position_seconds: 100,
          active_device_id: 'uuid-2',
          devices: [me, { device_uuid: 'uuid-2', name: 'ТВ', type: 'tv', last_seen_at: null }],
        },
        queue: [],
      } as never,
      { force: true },
    );
    player.bindServerPlayback();

    useOnlineStore().isOnline = false;
    useOnlineStore().isOnline = true;
    fetchPlayerStateMock.mockResolvedValue({
      state: {
        ...player.state,
        current_snapshot: trackB,
        is_playing: false,
        position_seconds: 7,
        active_device_id: 'uuid-2',
        version: player.state.version + 5,
      },
      queue: [],
    } as never);
    await flushPromises();

    // Пульт — зеркало: серверный стейт применяется целиком.
    expect(player.state.current_snapshot?.source_id).toBe('t2');
    expect(player.state.is_playing).toBe(false);
    expect(player.state.position_seconds).toBe(7);
  });
});

describe('runtime/store: скачанный трек при мёртвом бэке (баг 14)', () => {
  const me: PlayerDevice = {
    device_uuid: 'uuid-1',
    name: 'Мой телефон',
    type: 'phone',
    last_seen_at: null,
  };
  const trackB: TrackSnapshot = { ...track, source_id: 't2', title: 'скачанный' };

  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
    const auth = useAuthStore();
    auth.user = { id: 1 } as never;
    auth.token = 't';
    // Мёртвое окно: флаг ещё «онлайн», а бэк уже не отвечает.
    useOnlineStore().isOnline = true;
    useDevicesStore().myDeviceUuid = 'uuid-1';
    vi.spyOn(useDownloadsStore(), 'isDownloaded').mockImplementation(
      (snapshot) => snapshot.source_id === 't2',
    );
    fetchQueueMock.mockResolvedValue([] as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function applyActiveState(player: ReturnType<typeof usePlayerStore>, snapshot: TrackSnapshot = track) {
    player.applyServerState(
      {
        state: {
          ...player.state,
          current_snapshot: snapshot,
          is_playing: true,
          position_seconds: 100,
          active_device_id: 'uuid-1',
          devices: [me],
        },
        queue: [],
      } as never,
      { force: true },
    );
  }

  it('тап по скачанному: старт мгновенный, сетевой фейл /play не откатывает трек и не тостит', async () => {
    const player = usePlayerStore();
    applyActiveState(player);
    playSnapshotMock.mockRejectedValue(new ApiError(null, 'network', 'Нет соединения.'));

    await player.playSnapshot(trackB, 'single');

    expect(player.state.current_snapshot?.source_id).toBe('t2');
    expect(player.state.is_playing).toBe(true);
    expect(useToastStore().toast).toBeNull();
  });

  it('после сетевого фейла /play reconnect-resync сливает стейт, не воскрешая старый трек', async () => {
    const player = usePlayerStore();
    applyActiveState(player);
    player.bindServerPlayback();
    playSnapshotMock.mockRejectedValue(new ApiError(null, 'network', 'Нет соединения.'));

    await player.playSnapshot(trackB, 'single');
    expect(player.state.current_snapshot?.source_id).toBe('t2');

    // Reconnect: сервер помнит доофлайновый трек A — офлайн-сессия его не воскрешает.
    fetchPlayerStateMock.mockResolvedValue({
      state: {
        ...player.state,
        current_snapshot: track,
        is_playing: true,
        position_seconds: 100,
        active_device_id: null,
        version: player.state.version + 5,
      },
      queue: [],
    } as never);
    useOnlineStore().isOnline = false;
    useOnlineStore().isOnline = true;
    await flushPromises();

    expect(player.state.current_snapshot?.source_id).toBe('t2');
    expect(player.state.is_playing).toBe(true);
  });

  it('отказ бэка (4xx) откатывает скачанный трек как раньше', async () => {
    const player = usePlayerStore();
    applyActiveState(player);
    playSnapshotMock.mockRejectedValue(new ApiError(422, 'validation', 'Не найдено.'));

    await player.playSnapshot(trackB, 'single');

    expect(player.state.current_snapshot?.source_id).toBe('t1');
  });

  it('пауза скачанного при мёртвом бэке не откатывается и не тостит', async () => {
    const player = usePlayerStore();
    applyActiveState(player, trackB);
    player.setAudioPlaying(true);
    pausePlaybackMock.mockRejectedValue(new ApiError(null, 'network', 'Нет соединения.'));

    await player.togglePlay();

    expect(player.state.is_playing).toBe(false);
    expect(useToastStore().toast).toBeNull();
  });
});

describe('runtime/store: офлайн-очередь (баг 24)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
    const auth = useAuthStore();
    auth.user = { id: 1 } as never;
    auth.token = 't';
    useOnlineStore().isOnline = true;
    useDevicesStore().myDeviceUuid = 'uuid-1';
    fetchQueueMock.mockResolvedValue([] as never);
    fetchPlayerStateMock.mockResolvedValue({ state: null, queue: [] } as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('«В очередь» офлайн кладёт локальный pending без сети, при коннекте дошлёт на сервер', async () => {
    const player = usePlayerStore();
    player.bindServerPlayback();
    await flushPromises();

    useOnlineStore().isOnline = false;
    await expect(player.enqueueSnapshot(track)).resolves.toBe(true);

    expect(addToQueueMock).not.toHaveBeenCalled();
    expect(player.queue).toHaveLength(1);
    expect(player.queue[0].id).toBeLessThan(0);
    expect(player.queue[0].status).toBe('pending');
    expect(player.queue[0].snapshot?.source_id).toBe('t1');

    // Коннект: добавка уходит на сервер, очередь берём из его ответа —
    // отдельного GET /player/queue не нужно (api.md §6).
    addToQueueMock.mockResolvedValue([makeItem(5, 1)] as never);
    useOnlineStore().isOnline = true;
    await flushPromises();

    expect(addToQueueMock).toHaveBeenCalledTimes(1);
    expect(fetchQueueMock).not.toHaveBeenCalled();
    expect(player.queue.map((item) => item.id)).toEqual([5]);
  });

  it('коннект без офлайн-добавок не дёргает очередь: она уже в ответе GET /player', async () => {
    const player = usePlayerStore();
    player.bindServerPlayback();
    await flushPromises();

    useOnlineStore().isOnline = false;
    await flushPromises();
    useOnlineStore().isOnline = true;
    await flushPromises();

    expect(addToQueueMock).not.toHaveBeenCalled();
    expect(fetchQueueMock).not.toHaveBeenCalled();
  });

  it('сыгранная офлайн добавка из буфера выпадает — на сервер не уходит', async () => {
    const player = usePlayerStore();
    player.bindServerPlayback();
    await flushPromises();

    useOnlineStore().isOnline = false;
    await player.enqueueSnapshot(track);
    // Офлайн-переход по очереди: трек играет, из очереди выпал.
    vi.spyOn(useDownloadsStore(), 'isDownloaded').mockReturnValue(true);
    await player.playSnapshot(track, 'queue');

    addToQueueMock.mockResolvedValue([] as never);
    useOnlineStore().isOnline = true;
    await flushPromises();

    expect(addToQueueMock).not.toHaveBeenCalled();
  });
});

describe('runtime/store: хвост очереди при уходе в контекст', () => {
  const me: PlayerDevice = {
    device_uuid: 'uuid-1',
    name: 'Мой телефон',
    type: 'phone',
    last_seen_at: null,
  };
  const trackB: TrackSnapshot = { ...track, source_id: 't2', title: 'очередной' };

  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
    const auth = useAuthStore();
    auth.user = { id: 1 } as never;
    auth.token = 't';
    useOnlineStore().isOnline = true;
    useDevicesStore().myDeviceUuid = 'uuid-1';
    fetchQueueMock.mockResolvedValue([] as never);
    playSnapshotMock.mockResolvedValue({ state: null, queue: [] } as never);
    removeFromQueueMock.mockResolvedValue([] as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('последний playing_now удаляется с сервера, когда игра переходит на контекстный трек', async () => {
    const player = usePlayerStore();
    player.applyServerState(
      {
        state: {
          ...player.state,
          current_snapshot: track,
          is_playing: true,
          active_device_id: 'uuid-1',
          devices: [me],
        },
        queue: [makeItem(5, 1, trackB)],
      } as never,
      { force: true },
    );

    // Очередной трек играет: локально потреблён, на сервере — playing_now.
    await player.playSnapshot(trackB, 'queue');
    expect(player.queue).toHaveLength(0);
    expect(removeFromQueueMock).not.toHaveBeenCalled();

    // Ушли из очереди в контекст: хвост дочищаем сами.
    await player.playSnapshot(track, 'favorites');
    expect(removeFromQueueMock).toHaveBeenCalledTimes(1);
    expect(removeFromQueueMock).toHaveBeenCalledWith(5);
  });

  it('переход между элементами очереди серверные статусы не трогает', async () => {
    const trackC: TrackSnapshot = { ...track, source_id: 't3', title: 'второй очередной' };
    const player = usePlayerStore();
    player.applyServerState(
      {
        state: {
          ...player.state,
          current_snapshot: track,
          is_playing: true,
          active_device_id: 'uuid-1',
          devices: [me],
        },
        queue: [makeItem(5, 1, trackB), makeItem(6, 2, trackC)],
      } as never,
      { force: true },
    );

    await player.playSnapshot(trackB, 'queue');
    await player.playSnapshot(trackC, 'queue');
    expect(removeFromQueueMock).not.toHaveBeenCalled();

    // А вот уход из очереди чистит последний (id 6).
    await player.playSnapshot(track, 'favorites');
    expect(removeFromQueueMock).toHaveBeenCalledTimes(1);
    expect(removeFromQueueMock).toHaveBeenCalledWith(6);
  });
});

describe('runtime/store: офлайн после конца буфера', () => {
  const saved: TrackSnapshot = { ...track, source_id: 'dl-1', title: 'скачанный' };
  const savedNext: TrackSnapshot = { ...track, source_id: 'dl-2', title: 'следующий скачанный' };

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
      tracks: [track, saved, savedNext],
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

  it('конец буфера включает случайный скачанный трек избранного и не зовёт play', async () => {
    const player = usePlayerStore();
    applyTestPlayerState({ current_snapshot: track, is_playing: true, play_source: 'wave' });

    player.continueOfflineDownloads();
    await flushPromises();

    expect(playSnapshotMock).not.toHaveBeenCalled();
    const firstPick = player.state.current_snapshot?.source_id;
    expect(['dl-1', 'dl-2']).toContain(firstPick);
    expect(player.state.play_source).toBe('favorites');
    expect(player.state.is_playing).toBe(true);

    player.continueOfflineDownloads();
    await flushPromises();
    expect(player.state.current_snapshot?.source_id).toBe(firstPick);
  });

  it('конец нескачанного трека включает скачанное, даже если ended уже снял play', async () => {
    const player = usePlayerStore();
    player.state = {
      ...player.state,
      current_snapshot: track,
      is_playing: false,
      play_source: 'wave',
    };

    player.handleTrackEnded();
    await flushPromises();

    expect(['dl-1', 'dl-2']).toContain(player.state.current_snapshot?.source_id);
    expect(player.state.play_source).toBe('favorites');
    expect(player.state.is_playing).toBe(true);
  });

  it('вперёд с играющей волны без сети включает скачанное, а не следующий трек окна', async () => {
    const player = usePlayerStore();
    const waveNext: TrackSnapshot = { ...track, source_id: 'wave-2', title: 'следующий в окне' };
    const downloaded = useDownloadsStore().isDownloaded as ReturnType<typeof vi.fn>;
    downloaded.mockImplementation((snapshot: TrackSnapshot) => snapshot.source_id === 'wave-2');
    await player.playSnapshot(waveNext, 'wave', { contextItems: [track, waveNext] });
    downloaded.mockImplementation(
      (snapshot: TrackSnapshot) =>
        snapshot.source_id === 'dl-1' || snapshot.source_id === 'dl-2' || snapshot.source_id === 'wave-2',
    );
    applyTestPlayerState({ current_snapshot: track, is_playing: true, play_source: 'wave' });

    // Фолбэк выбирает случайный трек — превью не обещает конкретный.
    expect(player.previewNext).toBeNull();
    player.skipNext();
    await flushPromises();
    expect(['dl-1', 'dl-2', 'wave-2']).toContain(player.state.current_snapshot?.source_id);
    expect(player.state.play_source).toBe('favorites');
    expect(player.state.is_playing).toBe(true);
  });

  it('назад с нескачанной волны включает скачанное', async () => {
    const player = usePlayerStore();
    player.state = { ...player.state, current_snapshot: track, is_playing: false, play_source: 'wave' };

    await player.skipPrevious();
    expect(['dl-1', 'dl-2']).toContain(player.state.current_snapshot?.source_id);
    expect(player.state.play_source).toBe('favorites');
  });

  it('play с нескачанной волны включает скачанное и не тостит «не скачан»', async () => {
    const player = usePlayerStore();
    player.state = { ...player.state, current_snapshot: track, is_playing: false, play_source: 'wave' };

    await player.togglePlay();
    expect(['dl-1', 'dl-2']).toContain(player.state.current_snapshot?.source_id);
    expect(player.state.play_source).toBe('favorites');
    expect(useToastStore().toast?.title).not.toBe('Трек не скачан');
  });

  it('пока офлайн трек доигрывает по скачанному, онлайн возвращает в волну только в конце', async () => {
    const player = usePlayerStore();
    applyTestPlayerState({ current_snapshot: track, is_playing: true, play_source: 'wave' });
    player.continueOfflineDownloads();
    await flushPromises();

    const firstPick = player.state.current_snapshot?.source_id;
    player.handleTrackEnded();
    await flushPromises();
    expect(player.state.current_snapshot?.source_id).toBe(firstPick === 'dl-1' ? 'dl-2' : 'dl-1');

    const fetchWave = vi.spyOn(waveApi, 'fetchWaveWindow').mockResolvedValue([
      { ...track, played: false },
    ] as never);
    playSnapshotMock.mockResolvedValue({
      state: {
        ...player.state,
        current_snapshot: track,
        is_playing: true,
        play_source: 'wave',
        active_device_id: 'uuid-1',
      },
      queue: [],
    } as never);
    player.state = { ...player.state, active_device_id: 'uuid-1' };
    useOnlineStore().isOnline = true;
    player.handleTrackEnded();
    await flushPromises();

    expect(fetchWave).toHaveBeenCalledTimes(1);
    expect(playSnapshotMock).toHaveBeenCalled();
    expect(player.state.play_source).toBe('wave');
    expect(player.state.current_snapshot?.source_id).toBe('t1');
  });

  it('мёртвая зона до флага офлайна: сетевой фейл /play нескачанной волны сразу уходит в скачанное (баг 65)', async () => {
    const player = usePlayerStore();
    const waveNext: TrackSnapshot = { ...track, source_id: 'wave-2', title: 'следующий в окне' };
    vi.mocked(favoritesApi.fetchFavorites).mockResolvedValue({
      tracks: [track, saved, savedNext],
      videos: [],
      albums: [],
      artists: [],
      playlists: [],
    } as never);
    useOnlineStore().isOnline = true;
    applyTestPlayerState({ current_snapshot: track, is_playing: true, play_source: 'wave', active_device_id: 'uuid-1' });
    playSnapshotMock.mockResolvedValue({ state: null, queue: [] } as never);
    await player.playSnapshot(track, 'wave', { contextItems: [track, waveNext] });

    // Сокет ещё считает сеть живой, а бэк уже недостижим.
    expect(useOnlineStore().isOnline).toBe(true);
    playSnapshotMock.mockRejectedValue(new ApiError(null, 'network', 'Нет соединения.'));

    await player.skipNext();
    await flushPromises();

    expect(useOnlineStore().isOnline).toBe(false);
    expect(player.state.play_source).toBe('favorites');
    expect(['dl-1', 'dl-2']).toContain(player.state.current_snapshot?.source_id);
    expect(player.state.is_playing).toBe(true);
    expect(useToastStore().toast).toBeNull();
    expect(shouldResumeWaveAfterCurrent()).toBe(true);
  });

  it('ручной выбор скачанного трека снимает возврат в волну (баг 67)', async () => {
    const player = usePlayerStore();
    applyTestPlayerState({ current_snapshot: track, is_playing: true, play_source: 'wave' });
    player.continueOfflineDownloads();
    await flushPromises();
    expect(shouldResumeWaveAfterCurrent()).toBe(true);

    // Пользователь сам открыл список и включил конкретный скачанный трек.
    await player.playSnapshot(saved, 'favorites');
    expect(shouldResumeWaveAfterCurrent()).toBe(false);

    const fetchWave = vi.spyOn(waveApi, 'fetchWaveWindow');
    useOnlineStore().isOnline = true;
    player.handleTrackEnded();
    await flushPromises();
    expect(fetchWave).not.toHaveBeenCalled();
  });

  it('возврат сети посреди скачанного не подменяет трек волной с сервера', async () => {
    const player = usePlayerStore();
    player.state = {
      ...player.state,
      current_snapshot: track,
      is_playing: true,
      play_source: 'wave',
      active_device_id: 'uuid-1',
    };
    player.bindServerPlayback();
    player.continueOfflineDownloads();
    await flushPromises();
    const picked = player.state.current_snapshot?.source_id;
    expect(['dl-1', 'dl-2']).toContain(picked);

    fetchPlayerStateMock.mockResolvedValue({
      state: {
        ...player.state,
        current_snapshot: track,
        is_playing: true,
        play_source: 'wave',
        active_device_id: null,
        position_seconds: 0,
      },
      queue: [],
    } as never);
    useOnlineStore().isOnline = true;
    await flushPromises();

    expect(player.state.current_snapshot?.source_id).toBe(picked);
    expect(player.state.is_playing).toBe(true);
    expect(player.state.play_source).toBe('favorites');
  });

  it('обрыв буфера на паузе сам скачанное не включает', () => {
    const player = usePlayerStore();
    player.state = { ...player.state, current_snapshot: track, is_playing: false, play_source: 'wave' };

    player.continueOfflineDownloads();

    expect(player.state.current_snapshot?.source_id).toBe('t1');
    expect(player.state.is_playing).toBe(false);
  });

  it('обрыв буфера без скачанного ставит паузу', async () => {
    const downloaded = useDownloadsStore().isDownloaded as ReturnType<typeof vi.fn>;
    downloaded.mockReturnValue(false);
    const player = usePlayerStore();
    applyTestPlayerState({ current_snapshot: track, is_playing: true, play_source: 'wave' });

    player.continueOfflineDownloads();
    await flushPromises();

    expect(player.state.current_snapshot?.source_id).toBe('t1');
    expect(player.state.play_source).toBe('wave');
    expect(player.state.is_playing).toBe(false);
  });

  it('пока буфер волны звучит, play ставит паузу и не уходит в скачанное', async () => {
    const player = usePlayerStore();
    applyTestPlayerState({ current_snapshot: track, is_playing: true, play_source: 'wave' });
    player.setAudioPlaying(true);

    await player.togglePlay();

    expect(player.state.current_snapshot?.source_id).toBe('t1');
    expect(player.state.play_source).toBe('wave');
    expect(player.state.is_playing).toBe(false);
  });

  it('залипший «играет» на оборванном буфере включает скачанное', async () => {
    const player = usePlayerStore();
    applyTestPlayerState({ current_snapshot: track, is_playing: true, play_source: 'wave' });
    player.setAudioPlaying(true);
    player.setPlaybackStalled(true, 40);

    await player.togglePlay();

    expect(['dl-1', 'dl-2']).toContain(player.state.current_snapshot?.source_id);
    expect(player.state.play_source).toBe('favorites');
    expect(player.state.is_playing).toBe(true);
  });
});

describe('runtime/store: станции волны', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    playSnapshotMock.mockReset();
    // Избранное пустое и честно падает: соседние describe задают
    // fetchFavorites.mockResolvedValue — restoreAllMocks его не сбрасывает,
    // в фолбэк уходил их список, а не ожидаемое «В избранном пусто».
    vi.mocked(favoritesApi.fetchFavorites).mockReset();
    vi.mocked(favoritesApi.fetchFavorites).mockRejectedValue(new Error('network disabled in tests'));
    // syncContextWithSource при applyServerState материализует окно волны —
    // без мока живой запрос падал и переводил онлайн-стор в офлайн. Пустое
    // окно, чтобы фолбэк loadFavoritesContext не подхватывал его как список.
    vi.spyOn(waveApi, 'fetchWaveWindow').mockResolvedValue([] as never);
    useAuthStore().user = { id: 1 } as never;
    useDevicesStore().myDeviceUuid = 'uuid-1';
    useOnlineStore().isOnline = true;
    resetPlayerSession();
    bindTestPlayerDispatcher();
  });

  afterEach(() => {
    bindPlayerDispatcher(null);
    vi.restoreAllMocks();
    waveApi.waveStationId.value = null;
    waveApi.waveStationName.value = '';
    waveApi.waveStationPending.value = null;
  });

  const catalog = {
    current_id: 'rec:a',
    reshuffle: { id: 'diversity:reshuffle', name: 'Встряхнуть', description: null, cover_url: null, background_color: null },
    recommendations: [
      { id: 'rec:a', name: 'Первая', description: null, cover_url: null, background_color: null },
      { id: 'rec:b', name: 'Вторая', description: null, cover_url: null, background_color: null },
    ],
    contexts: [{ id: 'act:1', name: 'Тренировка', description: null, cover_url: null, background_color: null }],
  };

  function readyPlayer() {
    const player = usePlayerStore();
    player.state = { ...player.state, active_device_id: 'uuid-1' };
    playSnapshotMock.mockResolvedValue({ state: { ...player.state }, queue: [] } as never);
    return player;
  }

  it('играет первый непрослушанный трек нового окна', async () => {
    const player = readyPlayer();
    const heard = { ...track, source_id: 'old', played: true };
    const fresh = { ...track, source_id: 'fresh', played: false };
    vi.spyOn(waveApi, 'postWaveStation').mockResolvedValue([heard, fresh] as never);

    const ok = await player.selectWaveStation('activity:workout');

    expect(ok).toBe(true);
    expect(waveApi.postWaveStation).toHaveBeenCalledWith('activity:workout', expect.any(Object), expect.any(AbortSignal));
    expect(playSnapshotMock).toHaveBeenCalledTimes(1);
    expect(playSnapshotMock.mock.calls[0]?.[0]).toMatchObject({ source_id: 'fresh' });
    expect(playSnapshotMock.mock.calls[0]?.[1]).toBe('wave');
  });

  it('новый выбор обрывает ещё летящий POST прежнего и включается сразу', async () => {
    const player = readyPlayer();
    let firstSignal: AbortSignal | undefined;
    vi.spyOn(waveApi, 'postWaveStation')
      .mockImplementationOnce((_id: string, _fields?: unknown, signal?: AbortSignal) => {
        firstSignal = signal;
        return new Promise((_, reject) => {
          signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        });
      })
      .mockResolvedValueOnce([{ ...track, played: false }] as never);

    const stale = player.selectWaveStation('activity:workout');
    const fresh = await player.selectWaveStation('user:hits');

    expect(firstSignal?.aborted).toBe(true);
    expect(fresh).toBe(true);
    expect(await stale).toBe(false);
    // Звук включился один раз — по новому окну; обрыв не тостит
    expect(playSnapshotMock).toHaveBeenCalledTimes(1);
    expect(playSnapshotMock.mock.calls[0]?.[0]).toMatchObject({ source_id: track.source_id });
    expect(useToastStore().toast).toBeNull();
  });

  it('окно без непрослушанных не запускает трек, станция всё равно включена', async () => {
    const player = readyPlayer();
    vi.spyOn(waveApi, 'postWaveStation').mockResolvedValue([{ ...track, played: true }] as never);

    const ok = await player.selectWaveStation('diversity:reshuffle');

    expect(ok).toBe(true);
    expect(playSnapshotMock).not.toHaveBeenCalled();
  });

  it('ошибка станции не играет и тостит', async () => {
    const player = readyPlayer();
    vi.spyOn(waveApi, 'postWaveStation').mockRejectedValue(new Error('Неизвестная станция.'));

    const ok = await player.selectWaveStation('nope');

    expect(ok).toBe(false);
    expect(playSnapshotMock).not.toHaveBeenCalled();
    expect(useToastStore().toast?.title).toBe('Неизвестная станция.');
  });

  it('ended с выпрослушанным окном включает следующую станцию списка', async () => {
    const player = readyPlayer();
    waveApi.waveStationId.value = 'rec:a';
    vi.spyOn(waveApi, 'isWaveWindowExhausted').mockReturnValue(true);
    const stations = vi.spyOn(waveApi, 'fetchWaveStations').mockResolvedValue(catalog as never);
    const fresh = { ...track, source_id: 'fresh' };
    vi.spyOn(waveApi, 'postWaveStation').mockResolvedValue([{ ...fresh, played: false }] as never);
    applyTestPlayerState({ current_snapshot: track, is_playing: true, play_source: 'wave' });
    playSnapshotMock.mockResolvedValue({
      state: { ...player.state, current_snapshot: fresh, is_playing: true, play_source: 'wave', active_device_id: 'uuid-1' },
      queue: [],
    } as never);

    player.handleTrackEnded();
    await flushPromises();

    expect(stations).toHaveBeenCalledTimes(1);
    expect(waveApi.postWaveStation).toHaveBeenCalledWith('rec:b', expect.any(Object), expect.any(AbortSignal));
    expect(playSnapshotMock).toHaveBeenCalledTimes(1);
    expect(playSnapshotMock.mock.calls[0]?.[0]).toMatchObject({ source_id: 'fresh' });
    expect(playSnapshotMock.mock.calls[0]?.[1]).toBe('wave');
    expect(player.state.play_source).toBe('wave');
    expect(player.state.current_snapshot?.source_id).toBe('fresh');
    expect(waveApi.waveStationId.value).toBe('rec:b');
    expect(waveApi.waveStationPending.value).toBeNull();
  });

  it('непрыпрослушанное окно идёт в избранное, а не на следующую станцию', async () => {
    const player = readyPlayer();
    vi.spyOn(waveApi, 'isWaveWindowExhausted').mockReturnValue(false);
    const stations = vi.spyOn(waveApi, 'fetchWaveStations').mockResolvedValue(catalog as never);
    applyTestPlayerState({ current_snapshot: track, is_playing: true, play_source: 'wave' });

    player.handleTrackEnded();
    await flushPromises();

    expect(stations).not.toHaveBeenCalled();
    expect(useToastStore().toast?.title).toBe('В избранном пусто');
  });

  it('пульт без автошага: шаг отдаётся избранному', async () => {
    const player = readyPlayer();
    player.state = { ...player.state, active_device_id: 'uuid-2' };
    waveApi.waveStationId.value = 'rec:a';
    vi.spyOn(waveApi, 'isWaveWindowExhausted').mockReturnValue(true);
    const stations = vi.spyOn(waveApi, 'fetchWaveStations').mockResolvedValue(catalog as never);
    applyTestPlayerState({ current_snapshot: track, is_playing: true, play_source: 'wave' });

    player.handleTrackEnded();
    await flushPromises();

    expect(stations).not.toHaveBeenCalled();
    expect(useToastStore().toast?.title).toBe('В избранном пусто');
  });

  it('сбой автоперехода откатывает пилюлю и отдаёт шаг избранному', async () => {
    const player = readyPlayer();
    waveApi.waveStationId.value = 'rec:a';
    vi.spyOn(waveApi, 'isWaveWindowExhausted').mockReturnValue(true);
    vi.spyOn(waveApi, 'fetchWaveStations').mockResolvedValue(catalog as never);
    vi.spyOn(waveApi, 'postWaveStation').mockRejectedValue(new Error('Неизвестная станция.'));
    applyTestPlayerState({ current_snapshot: track, is_playing: true, play_source: 'wave' });

    player.handleTrackEnded();
    await flushPromises();

    expect(waveApi.postWaveStation).toHaveBeenCalledWith('rec:b', expect.any(Object), expect.any(AbortSignal));
    expect(waveApi.waveStationId.value).toBe('rec:a');
    expect(playSnapshotMock).not.toHaveBeenCalled();
    expect(useToastStore().toast?.title).toBe('В избранном пусто');
  });
});
