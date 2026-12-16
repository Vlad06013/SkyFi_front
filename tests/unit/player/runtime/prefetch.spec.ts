import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { effectScope } from 'vue';
import { flushPromises } from '@vue/test-utils';
import * as audioApi from '@/api/audio';
import * as videosApi from '@/api/videos';
import { useStreamPrefetch } from '@/player/runtime/prefetch';
import { clearClipResolveCache, getCachedClipResolve } from '@/lib/clip-resolve-cache';
import { clearStreamCache } from '@/lib/stream-url-cache';
import * as hlsWarm from '@/player/drivers/video/hls-warm';
import { useAuthStore } from '@/stores/auth';
import { useDevicesStore } from '@/stores/devices';
import { usePlayerStore } from '@/player/runtime/store';
import type { TrackSnapshot, VideoSnapshot } from '@/types';

vi.mock('@/api/player', () => ({
  fetchPlayerState: vi.fn(),
  playSnapshot: vi.fn(() => new Promise(() => undefined)),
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

vi.mock('@/api/audio', () => ({
  fetchAudioUrl: vi.fn(),
}));

vi.mock('@/api/videos', () => ({
  fetchVideoStreams: vi.fn(),
  resolveVideo: vi.fn(),
}));

vi.mock('@/player/drivers/video/hls-warm', async () => {
  const actual = await vi.importActual<typeof import('@/player/drivers/video/hls-warm')>('@/player/drivers/video/hls-warm');
  return { ...actual, warmHlsStart: vi.fn() };
});

const fetchAudioUrlMock = vi.mocked(audioApi.fetchAudioUrl);
const resolveVideoMock = vi.mocked(videosApi.resolveVideo);
const fetchVideoStreamsMock = vi.mocked(videosApi.fetchVideoStreams);
const warmHlsStartMock = vi.mocked(hlsWarm.warmHlsStart);

function track(id: string): TrackSnapshot {
  return {
    type: 'track',
    source_type: 'yandex_music',
    source_id: id,
    title: id,
    artists: [{ name: 'артист' }],
    duration_ms: 180000,
    cover_url: null,
    album: null,
    stream_url: null,
  };
}

const clip: VideoSnapshot = {
  type: 'video',
  source_type: 'youtube',
  source_id: 'clip-1',
  title: 'клип',
  artists: [{ name: 'канал' }],
  duration_ms: 180000,
  cover_url: null,
  watch_url: null,
};

describe('useStreamPrefetch: клип не ждёт аудиоссылку', () => {
  let scope: ReturnType<typeof effectScope>;

  afterEach(() => {
    scope.stop();
    clearClipResolveCache();
    clearStreamCache();
    vi.clearAllMocks();
  });

  it('резолв следующего клипа стартует, пока аудио-URL того же трека ещё в полёте', async () => {
    setActivePinia(createPinia());
    scope = effectScope();
    const releases: Array<() => void> = [];
    fetchAudioUrlMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          releases.push(() => resolve({ url: 'https://audio.example/a', ttlSec: 60 }));
        }),
    );
    resolveVideoMock.mockResolvedValue({
      video: clip,
      streams: [],
      ttl_sec: 60,
      any_videos: [],
    });
    fetchVideoStreamsMock.mockResolvedValue({
      streams: [],
      ttl_sec: 60,
      hls: { manifest_url: '/yt-resource/hls/clip-1/manifest.m3u8' },
    });
    warmHlsStartMock.mockResolvedValue(undefined);

    const auth = useAuthStore();
    auth.user = { id: 1, name: 'я', email: 'a@b.c', avatar_url: null };
    const devices = useDevicesStore();
    devices.myDeviceUuid = 'this-phone';
    const player = usePlayerStore();
    player.state.active_device_id = 'this-phone';
    player.clipMode = true;

    const current = track('now');
    const next = track('next');
    const after = track('after');
    scope.run(() => useStreamPrefetch());
    void player.playSnapshot(current, 'favorites', {
      contextItems: [current, next, after],
      rollSeed: false,
    });
    await flushPromises();

    expect(fetchAudioUrlMock).toHaveBeenCalled();
    expect(releases.length).toBeGreaterThan(0);
    expect(resolveVideoMock).toHaveBeenCalledWith(next);
    expect(warmHlsStartMock).toHaveBeenCalledWith(
      '/yt-resource/hls/clip-1/manifest.m3u8',
      720,
      expect.any(AbortSignal),
    );

    releases.forEach((release) => release());
    await flushPromises();
  });

  it('резолв, летевший во время смены списка прогрева, всё равно ложится в кеш (быстрые скипы)', async () => {
    setActivePinia(createPinia());
    scope = effectScope();
    const releases: Array<() => void> = [];
    resolveVideoMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          releases.push(() => resolve({ video: clip, streams: [], ttl_sec: 60, any_videos: [] }));
        }),
    );

    const auth = useAuthStore();
    auth.user = { id: 1, name: 'я', email: 'a@b.c', avatar_url: null };
    const devices = useDevicesStore();
    devices.myDeviceUuid = 'this-phone';
    const player = usePlayerStore();
    player.state.active_device_id = 'this-phone';
    player.clipMode = true;

    const current = track('now');
    const next = track('next');
    const after = track('after');
    const third = track('third');
    scope.run(() => useStreamPrefetch());
    void player.playSnapshot(current, 'favorites', {
      contextItems: [current, next, after],
      rollSeed: false,
    });
    await flushPromises();
    expect(resolveVideoMock).toHaveBeenCalledWith(next);

    // Быстрый скип: список прогрева меняется, тёплый набор обрывается.
    void player.playSnapshot(next, 'favorites', {
      contextItems: [next, after, third],
      rollSeed: false,
    });
    await flushPromises();
    expect(releases.length).toBeGreaterThan(0);

    // Ответ прежнего резолва доехал после обрыва — кеш всё равно получил его,
    // и следующий переход на 'next' не пойдёт в холодную сеть.
    releases[0]();
    await flushPromises();
    expect(getCachedClipResolve(next)?.video).toEqual(clip);
  });
});
