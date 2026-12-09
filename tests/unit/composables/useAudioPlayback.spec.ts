import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises } from '@vue/test-utils';
import { fetchAudioUrl } from '@/api/audio';
import { getAudioElement, useAudioPlayback } from '@/composables/useAudioPlayback';
import { useAuthStore } from '@/stores/auth';
import { useDevicesStore } from '@/stores/devices';
import { useOnlineStore } from '@/stores/online';
import { usePlayerStore } from '@/stores/player';

vi.mock('@/api/audio', () => ({
  fetchAudioUrl: vi.fn(),
}));

vi.mock('@/lib/session', () => ({
  getSession: vi.fn(async () => null),
}));

// Файлов нет: всё играет потоком.
vi.mock('@/stores/downloads', () => ({
  useDownloadsStore: () => ({
    isDownloaded: () => false,
    localUrl: vi.fn(async () => null),
  }),
}));

vi.mock('@/lib/stream-url-cache', () => ({
  getCachedStream: () => null,
  cacheAudioUrl: vi.fn(),
  invalidateStream: vi.fn(),
}));

const fetchAudioUrlMock = vi.mocked(fetchAudioUrl);

const trackA = {
  type: 'track',
  source_type: 'yandex_music',
  source_id: 'a1',
  title: 'A',
  artists: [{ name: 'x' }],
  duration_ms: 1000,
  cover_url: null,
  album: null,
  stream_url: null,
} as const;

const trackB = { ...trackA, source_id: 'b2', title: 'B' } as const;

describe('composables/useAudioPlayback', () => {
  let pauseSpy: ReturnType<typeof vi.spyOn>;
  let loadSpy: ReturnType<typeof vi.spyOn>;
  let playSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    setActivePinia(createPinia());
    const auth = useAuthStore();
    auth.user = { id: 1 } as never;
    auth.token = 't';
    useOnlineStore().isOnline = true;
    useDevicesStore().myDeviceUuid = 'uuid-1';
    fetchAudioUrlMock.mockImplementation(async (snapshot) => ({
      url: `http://stream.example/${snapshot.source_id}.mp3`,
      ttlSec: 600,
    }));
    // jsdom не умеет медиа-методы — глушим шум и следим за вызовами.
    pauseSpy = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
    loadSpy = vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => undefined);
    playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  });

  it('смена трека: предыдущий элемент глушится, новый поток идёт в свежий', async () => {
    const player = usePlayerStore();
    useAudioPlayback();

    // Трек A: уходит get-url, поток встаёт в элемент.
    player.state = {
      ...player.state,
      current_snapshot: trackA,
      is_playing: true,
      active_device_id: 'uuid-1',
    };
    await flushPromises();

    const first = getAudioElement()!;
    expect(fetchAudioUrlMock).toHaveBeenCalledTimes(1);
    expect(first.src).toBe('http://stream.example/a1.mp3');
    expect(loadSpy).not.toHaveBeenCalled();
    expect(playSpy).toHaveBeenCalled();
    expect(first.muted).toBe(false);

    // Трек B: тот же элемент на Android WebView отдаёт хвост декодера.
    // Старый глушим и снимаем, новый src — в свежем элементе.
    player.state = { ...player.state, current_snapshot: trackB };
    await flushPromises();

    const second = getAudioElement()!;
    expect(fetchAudioUrlMock).toHaveBeenCalledTimes(2);
    expect(second).not.toBe(first);
    expect(second.src).toBe('http://stream.example/b2.mp3');
    expect(second.muted).toBe(false);
    expect(first.muted).toBe(true);
    expect(first.volume).toBe(0);
    expect(first.hasAttribute('src')).toBe(false);
    expect(loadSpy).toHaveBeenCalledTimes(1);
    expect(pauseSpy).toHaveBeenCalled();

    // Хвост событий старого элемента не рулит новым треком.
    const ended = vi.spyOn(player, 'handleTrackEnded').mockImplementation(() => undefined);
    player.setAudioPlaying(true);
    first.dispatchEvent(new Event('ended'));
    first.dispatchEvent(new Event('pause'));
    expect(ended).not.toHaveBeenCalled();
    expect(player.audioPlaying).toBe(true);
  });

  it('offline-гейт: в офлайне без файла элемент глушится и ссылка не просится', async () => {
    const player = usePlayerStore();
    useAudioPlayback();

    player.state = {
      ...player.state,
      current_snapshot: trackA,
      is_playing: true,
      active_device_id: 'uuid-1',
    };
    await flushPromises();
    expect(fetchAudioUrlMock).toHaveBeenCalledTimes(1);

    // Офлайн + другой трек без файла: глушим, get-url не просим.
    useOnlineStore().isOnline = false;
    player.state = { ...player.state, current_snapshot: trackB };
    await flushPromises();

    expect(fetchAudioUrlMock).toHaveBeenCalledTimes(1);
    const el = getAudioElement()!;
    expect(el.hasAttribute('src')).toBe(false);
  });
});
