import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { effectScope } from 'vue';
import * as playerApi from '@/api/player';
import * as audioApi from '@/api/audio';
import * as videosApi from '@/api/videos';
import { createAudioDriver, setAudioDriverEvents, useAudioPlayback } from '@/player/drivers/audio/audio-driver';
import { getClipVideoElement } from '@/player/drivers/elements';
import {
  createVideoDriver,
  setVideoDriverEvents,
  useVideoPlayback,
} from '@/player/drivers/video/video-driver';
import { combineDrivers } from '@/player/drivers/types';
import { bindPlayerDispatcher, createDispatcher } from '@/player/runtime/dispatcher';
import { useClipResolve } from '@/player/runtime/clips/resolve';
import { clipBuffering, clipBufferPercent } from '@/player/drivers/video/video-buffer';
import { clipFrameReady } from '@/player/drivers/video/video-driver';
import { useAuthStore } from '@/stores/auth';
import { useDevicesStore } from '@/stores/devices';
import { usePlayerStore } from '@/player/runtime/store';
import { useToastStore } from '@/stores/toast';
import { ApiError } from '@/api/http';
import type { TrackSnapshot, VideoSnapshot } from '@/types';

vi.mock('@/api/player', () => ({
  fetchPlayerState: vi.fn(),
  playSnapshot: vi.fn(),
  pausePlayback: vi.fn(),
  resumePlayback: vi.fn(),
  seekTo: vi.fn(),
  patchPlaybackOptions: vi.fn(),
}));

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

vi.mock('@/api/videos', () => ({
  fetchVideoStreams: vi.fn(),
  resolveVideo: vi.fn(),
}));

vi.mock('@/api/audio', () => ({
  fetchAudioUrl: vi.fn(),
}));

vi.mock('@/player/drivers/video/hls-driver', () => ({
  hlsDetach: vi.fn(),
  hlsLoad: vi.fn(async () => true),
  hlsResume: vi.fn(),
  hlsSetAudioTrack: vi.fn(),
  hlsSetQuality: vi.fn(),
  hlsStatus: vi.fn(() => ({})),
  hlsResumeFrags: vi.fn(() => null),
  hlsSupported: vi.fn(async () => false),
  setHlsHooks: vi.fn(),
}));

const playSnapshotMock = vi.mocked(playerApi.playSnapshot);
const pausePlaybackMock = vi.mocked(playerApi.pausePlayback);
const resumePlaybackMock = vi.mocked(playerApi.resumePlayback);
const patchPlaybackOptionsMock = vi.mocked(playerApi.patchPlaybackOptions);
const fetchVideoStreamsMock = vi.mocked(videosApi.fetchVideoStreams);
const resolveVideoMock = vi.mocked(videosApi.resolveVideo);
const fetchAudioUrlMock = vi.mocked(audioApi.fetchAudioUrl);

const track: TrackSnapshot = {
  type: 'track',
  source_type: 'yandex_music',
  source_id: 't1',
  title: 'трек',
  artists: [{ name: 'артист' }],
  duration_ms: 200000,
  cover_url: null,
  album: null,
  stream_url: null,
};

const video: VideoSnapshot = {
  type: 'video',
  source_type: 'youtube',
  source_id: 'v1',
  title: 'ролик',
  artists: [{ name: 'канал' }],
  duration_ms: 150000,
  cover_url: null,
  watch_url: null,
};

describe('player/drivers/video-driver: транспорт чистого видео', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.useFakeTimers();
    // jsdom не играет медиа: play/pause заменяем на честные события элемента.
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (this: HTMLMediaElement) {
      this.dispatchEvent(new Event('play'));
      this.dispatchEvent(new Event('playing'));
      return Promise.resolve();
    });
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function (this: HTMLMediaElement) {
      this.dispatchEvent(new Event('pause'));
    });
    // jsdom не реализует load() — движки зовут его при снятии src.
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => undefined);
    vi.stubGlobal('requestAnimationFrame', () => 0);

    const auth = useAuthStore();
    auth.user = { id: 1 } as never;
    const devices = useDevicesStore();
    devices.myDeviceUuid = 'uuid-1';

    // Вайринг как в main.ts (8e): транспорт идёт стор → ядро → PlaybackDriver,
    // параллельных вотчеров is_playing в драйверах больше нет.
    const dispatcher = createDispatcher({
      core: { isOffline: () => false, isPlayableOffline: () => false, rollId: () => 'seed' },
      driver: combineDrivers(createAudioDriver(), createVideoDriver()),
      onCommand: (command) => {
        if (command.type === 'track-ended') usePlayerStore().handleTrackEnded();
      },
    });
    bindPlayerDispatcher(dispatcher);
    setAudioDriverEvents((event) => dispatcher.handleDriverEvent(event));
    setVideoDriverEvents((event) => dispatcher.handleDriverEvent(event));
  });

  afterEach(() => {
    bindPlayerDispatcher(null);
    setAudioDriverEvents(() => undefined);
    setVideoDriverEvents(() => undefined);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function serverState(player: ReturnType<typeof usePlayerStore>, isPlaying: boolean) {
    return {
      state: {
        ...player.state,
        // Как ответ бэка: каждый раз свежий JSON, не ссылка на прошлый объект.
        current_snapshot: { ...video, artists: video.artists.map((artist) => ({ ...artist })) },
        is_playing: isPlaying,
        active_device_id: 'uuid-1',
      },
      queue: [],
    } as never;
  }

  it('пауза после resume уходит на бэк', async () => {
    const scope = effectScope();
    const player = usePlayerStore();
    player.state = { ...player.state, active_device_id: 'uuid-1' };
    // Оба движка, как в main.ts: аудио-глушение на видео не должно
    // гасить флаг звучания видео-элемента.
    scope.run(() => {
      useAudioPlayback();
      useVideoPlayback();
      useClipResolve();
    });

    playSnapshotMock.mockResolvedValue(serverState(player, true));
    fetchVideoStreamsMock.mockResolvedValue({
      streams: [{ quality: 720, url: 'https://cdn.test/v.mp4' }],
      hls: null,
      ttl_sec: 300,
    } as never);

    await player.playSnapshot(video, 'search');
    await vi.advanceTimersByTimeAsync(0);
    expect(player.audioPlaying).toBe(true);

    // стоп
    await vi.advanceTimersByTimeAsync(500);
    pausePlaybackMock.mockResolvedValue(serverState(player, false));
    await player.togglePlay();
    await vi.advanceTimersByTimeAsync(0);
    expect(pausePlaybackMock).toHaveBeenCalledTimes(1);
    expect(player.audioPlaying).toBe(false);

    // плей
    await vi.advanceTimersByTimeAsync(500);
    resumePlaybackMock.mockResolvedValue(serverState(player, true));
    await player.togglePlay();
    await vi.advanceTimersByTimeAsync(0);
    expect(resumePlaybackMock).toHaveBeenCalledTimes(1);
    expect(player.audioPlaying).toBe(true);

    // повторный стоп
    await vi.advanceTimersByTimeAsync(500);
    pausePlaybackMock.mockResolvedValue(serverState(player, false));
    await player.togglePlay();
    await vi.advanceTimersByTimeAsync(0);

    expect(pausePlaybackMock).toHaveBeenCalledTimes(2);
    expect(player.state.is_playing).toBe(false);
  });

  it('подмена трека клипом гасит флаг звучания аудио-элемента', async () => {
    const scope = effectScope();
    const player = usePlayerStore();
    player.state = { ...player.state, active_device_id: 'uuid-1' };
    scope.run(() => {
      useAudioPlayback();
      useVideoPlayback();
      useClipResolve();
    });

    // Свои id: кеши потоков/резолва модульные и живут между тестами.
    const subTrack: TrackSnapshot = { ...track, source_id: 't-sub' };
    const subClip: VideoSnapshot = { ...video, source_id: 'v-sub' };

    // Трек играет через аудио-движок.
    playSnapshotMock.mockResolvedValue({
      state: { ...player.state, current_snapshot: { ...subTrack }, is_playing: true, active_device_id: 'uuid-1' },
      queue: [],
    } as never);
    fetchAudioUrlMock.mockResolvedValue({ url: 'https://cdn.test/t-sub.mp3', ttlSec: 300 } as never);
    await player.playSnapshot(subTrack);
    await vi.advanceTimersByTimeAsync(0);
    // Аудио-движок меняет треки бесшовно: pending ждёт canplay.
    document
      .querySelectorAll<HTMLAudioElement>('#skyfi-audio audio[src]')
      .item(document.querySelectorAll('#skyfi-audio audio[src]').length - 1)
      ?.dispatchEvent(new Event('canplay'));
    await vi.advanceTimersByTimeAsync(0);
    expect(player.audioPlaying).toBe(true);

    // Клип подменяет трек; поток клипа ещё не приехал (streams пустые) —
    // флаг обязан погасить аудио-движок: pause его элемент уже не опознает
    // (эффективный снапшот — видео).
    patchPlaybackOptionsMock.mockResolvedValue({
      state: {
        ...player.state,
        current_snapshot: { ...subTrack },
        is_playing: true,
        active_device_id: 'uuid-1',
        clips_enabled: true,
      },
      queue: [],
    } as never);
    resolveVideoMock.mockResolvedValue({ video: { ...subClip }, streams: [], ttl_sec: 300 } as never);
    fetchVideoStreamsMock.mockResolvedValue({ streams: [], hls: null, ttl_sec: 300 } as never);

    await player.toggleClips();
    await vi.advanceTimersByTimeAsync(0);

    expect(player.clipActive).toBe(true);
    expect(player.audioPlaying).toBe(false);
  });

  it('пульт не тянет потоки чистого видео; активация подхватывает поток', async () => {
    const scope = effectScope();
    const player = usePlayerStore();
    player.state = { ...player.state, active_device_id: 'uuid-2' };
    scope.run(() => {
      useAudioPlayback();
      useVideoPlayback();
      useClipResolve();
    });
    // Свой id и URL: кеши потоков/резолва и src элемента-синглтона живут между тестами.
    const pultVideo: VideoSnapshot = { ...video, source_id: 'v-pult' };
    fetchVideoStreamsMock.mockResolvedValue({
      streams: [{ quality: 720, url: 'https://cdn.test/v-pult.mp4' }],
      hls: null,
      ttl_sec: 300,
    } as never);

    // Сервер: видео играет на другом устройстве — мы пульт.
    player.applyServerState(
      {
        state: {
          ...player.state,
          current_snapshot: { ...pultVideo },
          is_playing: true,
          active_device_id: 'uuid-2',
        },
        queue: [],
      } as never,
      { force: true },
    );
    await vi.advanceTimersByTimeAsync(0);

    // Пульт показывает обложку: клип «активен» для UI, но get-url не зовём.
    expect(player.clipActive).toBe(true);
    expect(fetchVideoStreamsMock).not.toHaveBeenCalled();
    expect(player.audioPlaying).toBe(false);

    // «Играть здесь»: устройство стало активным — поток поднялся и заиграл.
    player.state = { ...player.state, active_device_id: 'uuid-1' };
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchVideoStreamsMock).toHaveBeenCalledTimes(1);
    expect(player.audioPlaying).toBe(true);
  });

  it('пульт резолвит клип ради названия, но поток не тянет', async () => {
    const scope = effectScope();
    const player = usePlayerStore();
    player.state = { ...player.state, active_device_id: 'uuid-2' };
    scope.run(() => {
      useAudioPlayback();
      useVideoPlayback();
      useClipResolve();
    });
    const pultTrack: TrackSnapshot = { ...track, source_id: 't-pult' };
    resolveVideoMock.mockResolvedValue({
      video: { ...video, source_id: 'v-pult-clip' },
      streams: [{ quality: 720, url: 'https://cdn.test/v.mp4' }],
      ttl_sec: 300,
    } as never);

    player.applyServerState(
      {
        state: {
          ...player.state,
          current_snapshot: { ...pultTrack },
          is_playing: true,
          active_device_id: 'uuid-2',
          clips_enabled: true,
        },
        queue: [],
      } as never,
      { force: true },
    );
    await vi.advanceTimersByTimeAsync(0);

    expect(resolveVideoMock).toHaveBeenCalledTimes(1);
    expect(player.clipActive).toBe(true);
    expect(fetchVideoStreamsMock).not.toHaveBeenCalled();
    expect(player.audioPlaying).toBe(false);
  });

  it('офлайн-фейл get-url молчит; обычная ошибка — тост', async () => {
    const scope = effectScope();
    const player = usePlayerStore();
    player.state = { ...player.state, active_device_id: 'uuid-1' };
    scope.run(() => {
      useAudioPlayback();
      useVideoPlayback();
      useClipResolve();
    });

    const offlineVideo: VideoSnapshot = { ...video, source_id: 'v-offline' };
    playSnapshotMock.mockResolvedValue({
      state: {
        ...player.state,
        current_snapshot: { ...offlineVideo },
        is_playing: true,
        active_device_id: 'uuid-1',
      },
      queue: [],
    } as never);
    fetchVideoStreamsMock.mockRejectedValue(new ApiError(null, 'offline', 'Нет соединения.'));

    await player.playSnapshot(offlineVideo, 'search');
    await vi.advanceTimersByTimeAsync(0);
    // Обрыв виден баннером — тоста «Нет соединения.» быть не должно.
    expect(useToastStore().toast).toBeNull();

    const brokenVideo: VideoSnapshot = { ...video, source_id: 'v-broken' };
    playSnapshotMock.mockResolvedValue({
      state: {
        ...player.state,
        current_snapshot: { ...brokenVideo },
        is_playing: true,
        active_device_id: 'uuid-1',
      },
      queue: [],
    } as never);
    fetchVideoStreamsMock.mockRejectedValue(new ApiError(404, 'not-found', 'Видео не найдено'));

    await player.playSnapshot(brokenVideo, 'search');
    await vi.advanceTimersByTimeAsync(0);
    expect(useToastStore().toast?.title).toBe('Видео не найдено');
    expect(clipBuffering.value).toBe(false);
    getClipVideoElement()?.dispatchEvent(new Event('waiting'));
    expect(clipBuffering.value).toBe(false);
  });

  it('клип переживает потерю и возврат роли активного: поток поднимается заново', async () => {
    const scope = effectScope();
    const player = usePlayerStore();
    player.state = { ...player.state, active_device_id: 'uuid-1' };
    scope.run(() => {
      useAudioPlayback();
      useVideoPlayback();
      useClipResolve();
    });

    const flapTrack: TrackSnapshot = { ...track, source_id: 't-flap' };
    const flapClip: VideoSnapshot = { ...video, source_id: 'v-flap' };
    playSnapshotMock.mockResolvedValue({
      state: { ...player.state, current_snapshot: { ...flapTrack }, is_playing: true, active_device_id: 'uuid-1' },
      queue: [],
    } as never);
    fetchAudioUrlMock.mockResolvedValue({ url: 'https://cdn.test/t-flap.mp3', ttlSec: 300 } as never);
    await player.playSnapshot(flapTrack);
    await vi.advanceTimersByTimeAsync(0);

    patchPlaybackOptionsMock.mockResolvedValue({
      state: {
        ...player.state,
        current_snapshot: { ...flapTrack },
        is_playing: true,
        active_device_id: 'uuid-1',
        clips_enabled: true,
      },
      queue: [],
    } as never);
    resolveVideoMock.mockResolvedValue({
      video: { ...flapClip },
      streams: [{ quality: 720, url: 'https://cdn.test/v-flap.mp4' }],
      ttl_sec: 300,
    } as never);
    fetchVideoStreamsMock.mockResolvedValue({
      streams: [{ quality: 720, url: 'https://cdn.test/v-flap.mp4' }],
      hls: null,
      ttl_sec: 300,
    } as never);

    await player.toggleClips();
    await vi.advanceTimersByTimeAsync(0);
    expect(player.clipActive).toBe(true);
    expect(player.audioPlaying).toBe(true);

    // Бэк прислал чужое/пустое активное: поток снесён, элемент на паузе.
    player.state = { ...player.state, active_device_id: 'uuid-2' };
    await vi.advanceTimersByTimeAsync(0);
    expect(player.audioPlaying).toBe(false);

    // Активация вернулась: клип обязан заиграть снова, а не молчать до смены трека.
    player.state = { ...player.state, active_device_id: 'uuid-1' };
    await vi.advanceTimersByTimeAsync(0);
    expect(player.audioPlaying).toBe(true);
  });

  it('перемотка внутри буфера гасит спиннер, не дожидаясь конца ролика', async () => {
    const scope = effectScope();
    const player = usePlayerStore();
    player.state = { ...player.state, active_device_id: 'uuid-1' };
    scope.run(() => useVideoPlayback());

    const seekClip: VideoSnapshot = { ...video, source_id: 'v-seek-buf' };
    playSnapshotMock.mockResolvedValue({
      state: { ...player.state, current_snapshot: { ...seekClip }, is_playing: true, active_device_id: 'uuid-1' },
      queue: [],
    } as never);
    fetchVideoStreamsMock.mockResolvedValue({
      streams: [{ quality: 720, url: 'https://cdn.test/v-seek-buf.mp4' }],
      hls: null,
      ttl_sec: 300,
    } as never);

    await player.playSnapshot(seekClip, 'search');
    await vi.advanceTimersByTimeAsync(0);

    const el = getClipVideoElement();
    expect(el).not.toBeNull();
    // Кадр этого ролика уже на экране — как после обычного просмотра.
    clipFrameReady.value = true;
    clipBuffering.value = false;
    Object.defineProperty(el!, 'readyState', { configurable: true, get: () => 4 });

    el!.dispatchEvent(new Event('waiting'));
    expect(clipBuffering.value).toBe(true);

    el!.dispatchEvent(new Event('seeked'));
    expect(clipBuffering.value).toBe(false);
  });

  it('вне буфера спиннер показывает долю сегмента на этой позиции', async () => {
    const { hlsResumeFrags } = await import('@/player/drivers/video/hls-driver');
    vi.mocked(hlsResumeFrags).mockReturnValue([{ start: 10, end: 15, loaded: 400, total: 1000 }]);

    const scope = effectScope();
    const player = usePlayerStore();
    player.state = { ...player.state, active_device_id: 'uuid-1' };
    scope.run(() => useVideoPlayback());

    const stallClip: VideoSnapshot = { ...video, source_id: 'v-stall-pct' };
    playSnapshotMock.mockResolvedValue({
      state: { ...player.state, current_snapshot: { ...stallClip }, is_playing: true, active_device_id: 'uuid-1' },
      queue: [],
    } as never);
    fetchVideoStreamsMock.mockResolvedValue({
      streams: [{ quality: 720, url: 'https://cdn.test/v-stall-pct.mp4' }],
      hls: null,
      ttl_sec: 300,
    } as never);

    await player.playSnapshot(stallClip, 'search');
    await vi.advanceTimersByTimeAsync(0);

    const el = getClipVideoElement();
    expect(el).not.toBeNull();
    let time = 12;
    Object.defineProperty(el!, 'currentTime', {
      configurable: true,
      get: () => time,
      set: (value: number) => {
        time = value;
      },
    });
    Object.defineProperty(el!, 'readyState', { configurable: true, get: () => 1 });
    Object.defineProperty(el!, 'buffered', {
      configurable: true,
      get: () => ({ length: 0, start: () => 0, end: () => 0 }),
    });

    clipBuffering.value = false;
    await vi.advanceTimersByTimeAsync(0);

    el!.dispatchEvent(new Event('waiting'));
    await vi.advanceTimersByTimeAsync(0);
    expect(clipBuffering.value).toBe(true);
    expect(clipBufferPercent.value).toBe(40);
    scope.stop();
  });

  it('выключенные клипы и пауза гасят спиннер на треке', async () => {
    const scope = effectScope();
    const player = usePlayerStore();
    player.state = { ...player.state, is_playing: true, active_device_id: 'uuid-1' };
    player.clipMode = true;
    scope.run(() => useVideoPlayback());

    clipBuffering.value = true;
    player.clipMode = false;
    await vi.advanceTimersByTimeAsync(0);
    expect(clipBuffering.value).toBe(false);

    player.clipMode = true;
    clipBuffering.value = true;
    player.state = { ...player.state, is_playing: false };
    await vi.advanceTimersByTimeAsync(0);
    expect(clipBuffering.value).toBe(false);
    scope.stop();
  });

  it('факт ended видео уходит через DriverEvent диспетчера в стор (8e)', async () => {
    const scope = effectScope();
    const player = usePlayerStore();
    player.state = { ...player.state, active_device_id: 'uuid-1' };
    scope.run(() => {
      useAudioPlayback();
      useVideoPlayback();
      useClipResolve();
    });
    const endedVideo: VideoSnapshot = { ...video, source_id: 'v-ended-fact' };
    playSnapshotMock.mockResolvedValue({
      state: { ...player.state, current_snapshot: { ...endedVideo }, is_playing: true, active_device_id: 'uuid-1' },
      queue: [],
    } as never);
    fetchVideoStreamsMock.mockResolvedValue({
      streams: [{ quality: 720, url: 'https://cdn.test/v-ended-fact.mp4' }],
      hls: null,
      ttl_sec: 300,
    } as never);

    await player.playSnapshot(endedVideo, 'search');
    await vi.advanceTimersByTimeAsync(0);
    const endedSpy = vi.spyOn(player, 'handleTrackEnded').mockImplementation(() => undefined);

    getClipVideoElement()!.dispatchEvent(new Event('ended'));

    expect(endedSpy).toHaveBeenCalledTimes(1);
    scope.stop();
  });
});
