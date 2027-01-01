import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises } from '@vue/test-utils';
import { fetchAudioUrl } from '@/api/audio';
import { setAudioDriverEvents, useAudioPlayback } from '@/player/drivers/audio/audio-driver';
import { getAudioElement } from '@/player/drivers/elements';
import { bindPlayerDispatcher } from '@/player/runtime/dispatcher';
import { useAuthStore } from '@/stores/auth';
import { useDevicesStore } from '@/stores/devices';
import { useOnlineStore } from '@/stores/online';
import { usePlayerStore } from '@/player/runtime/store';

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
    items: [],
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

/**
 * Репро 2026-12-30 (пассажир автобуса, фон): платформа (WebView) режет
 * фоновый play() нового элемента — отказ не AbortError и не NotAllowedError,
 * лечения нет: стор уверен, что воспроизведение идёт, а элемент молчит.
 * Пара фиксирует поведение: «отклонён → залипание / принят → звучание» —
 * как отправная точка для будущего фикса (как баг 80: стена платформы,
 * обхода пока нет). Файл был потерян в откате схемы переходов (баг 81),
 * восстановлен по записи бага 78.
 */
describe('player/drivers/audio-driver: фоновый play() режется платформой (баг 78)', () => {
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
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => undefined);
  });

  afterEach(() => {
    bindPlayerDispatcher(null);
    setAudioDriverEvents(() => undefined);
  });

  it('ФАКТ: play() отклонён (не автоплей-ошибка) — залипание: стор «играет», звука нет, повторный canplay бьётся о тот же отказ', async () => {
    const player = usePlayerStore();
    useAudioPlayback();
    const playSpy = vi
      .spyOn(HTMLMediaElement.prototype, 'play')
      .mockRejectedValue(new DOMException('dead decoder', 'NotSupportedError'));

    player.state = {
      ...player.state,
      current_snapshot: trackA,
      is_playing: true,
      active_device_id: 'uuid-1',
    };
    await flushPromises();
    // Старт A доехал до play() и был отклонён той же платформенной стеной.
    expect(playSpy).toHaveBeenCalledTimes(1);
    expect(player.audioPlaying).toBe(false);

    // Автопереход на B: свежий элемент, play() снова отклонён.
    player.state = { ...player.state, current_snapshot: trackB };
    await flushPromises();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(playSpy).toHaveBeenCalledTimes(2);

    // Залипание: никто не лечит — стор уверен, что играем, элемент молчит.
    expect(player.audioPlaying).toBe(false);
    expect(player.state.is_playing).toBe(true);
    expect(player.state.current_snapshot?.source_id).toBe('b2');
    // Единственная видимая реакция драйвера — снятие прогрева.
    expect(player.streamWarming).toBe(false);

    // Платформа догрузила буфер и шлёт canplay — tryPlay бьётся о тот же
    // отказ снова: исход не меняется.
    getAudioElement()!.dispatchEvent(new Event('canplay'));
    await flushPromises();
    expect(playSpy).toHaveBeenCalledTimes(3);
    expect(player.audioPlaying).toBe(false);
    expect(player.state.is_playing).toBe(true);
  });

  it('принятый play() — звучание: playing доводит факты звучания в стор', async () => {
    const player = usePlayerStore();
    useAudioPlayback();
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);

    player.state = {
      ...player.state,
      current_snapshot: trackA,
      is_playing: true,
      active_device_id: 'uuid-1',
    };
    await flushPromises();
    expect(playSpy).toHaveBeenCalledTimes(1);

    // Платформа приняла play() — playing снимает прогрев и поднимает
    // флаг реального звука: залипания нет.
    getAudioElement()!.dispatchEvent(new Event('playing'));
    await flushPromises();
    expect(player.streamWarming).toBe(false);
    expect(player.audioPlaying).toBe(true);
    expect(player.playbackStalled).toBe(false);
  });
});
