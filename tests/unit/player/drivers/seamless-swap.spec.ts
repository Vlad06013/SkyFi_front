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
const trackC = { ...trackA, source_id: 'c3', title: 'C' } as const;

/**
 * Бесшовная смена трека (2026-12-29, вместо бывшего глушения хвостов):
 * текущий элемент играет, пока свежий буферизует новый источник; обмен
 * по canplay. Неудачная смена ничего не трогает — старый звучит дальше.
 */
describe('player/drivers/audio-driver: бесшовный обмен', () => {
  let pauseSpy: ReturnType<typeof vi.spyOn>;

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
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  });

  afterEach(() => {
    bindPlayerDispatcher(null);
    setAudioDriverEvents(() => undefined);
  });

  async function playing(setup: () => void) {
    const player = usePlayerStore();
    useAudioPlayback();
    setup();
    await flushPromises();
    swapIn();
    await flushPromises();
    pauseSpy.mockClear();
    return player;
  }

  /** Pending-элемент — последний <audio> в хосте с установленным src
   *  (текущий, уже звучащий, тоже держит src — он раньше в DOM). */
  function withSrc(): HTMLAudioElement | null {
    const all = document.querySelectorAll<HTMLAudioElement>('#skyfi-audio audio[src]');
    return all[all.length - 1] ?? null;
  }

  /** Досылаем canplay pending-элементу: драйвер делает обмен. */
  function swapIn(): void {
    withSrc()?.dispatchEvent(new Event('canplay'));
  }

  it('упавший get-url: новый элемент не создаётся, старый играет дальше', async () => {
    const player = await playing(() => {
      usePlayerStore().state = {
        ...usePlayerStore().state,
        current_snapshot: trackA,
        is_playing: true,
        active_device_id: 'uuid-1',
      };
    });
    const el = getAudioElement()!;

    fetchAudioUrlMock.mockRejectedValueOnce(new Error('network dead'));
    player.state = { ...player.state, current_snapshot: trackB };
    await flushPromises();

    // Ни паузы, ни mute: неудачная смена ничего не тронула.
    expect(pauseSpy).not.toHaveBeenCalled();
    expect(el.muted).toBe(false);
    expect(el.volume).toBeCloseTo(0.72, 2);
    expect(getAudioElement()).toBe(el);
  });

  it('быстрое листание: недогруженный pending выбрасывается, старый играет; обмен — по последнему', async () => {
    const player = await playing(() => {
      usePlayerStore().state = {
        ...usePlayerStore().state,
        current_snapshot: trackA,
        is_playing: true,
        active_device_id: 'uuid-1',
      };
    });
    const el = getAudioElement()!;

    // B ещё буферизуется — тапнули C: pending B уходит в помойку,
    // от прежнего трека отрываемся сразу (повторный тап = листаем дальше).
    player.state = { ...player.state, current_snapshot: trackB };
    await flushPromises();
    const pendingB = withSrc()!;
    expect(pendingB).not.toBe(el);
    player.state = { ...player.state, current_snapshot: trackC };
    await flushPromises();

    expect(withSrc()).not.toBe(pendingB);
    expect(pendingB.isConnected).toBe(false);
    expect(pauseSpy).toHaveBeenCalledTimes(1);
    expect(getAudioElement()).toBe(el);
    expect(el.muted).toBe(false);

    // Готов только C: обмен на него (releaseAudio дожимает уже паузу — 2-й вызов).
    swapIn();
    await flushPromises();
    expect(getAudioElement()).toBe(withSrc());
    expect(getAudioElement()).not.toBe(el);
    expect(pauseSpy).toHaveBeenCalledTimes(2);
  });

  it('откат стора на играющий трек: pending сброшен, элемент не тронут', async () => {
    const player = await playing(() => {
      usePlayerStore().state = {
        ...usePlayerStore().state,
        current_snapshot: trackA,
        is_playing: true,
        active_device_id: 'uuid-1',
      };
    });
    const el = getAudioElement()!;

    player.state = { ...player.state, current_snapshot: trackB };
    await flushPromises();
    const pendingB = withSrc()!;
    expect(pendingB).not.toBe(el);

    // Стор вернулся на A (бывший путь бага 65): B сбрасываем, A играет.
    player.state = { ...player.state, current_snapshot: trackA };
    await flushPromises();

    // Pending не осталось: единственный элемент со src — играющий A.
    expect(withSrc()).toBe(el);
    expect(pendingB.isConnected).toBe(false);
    expect(getAudioElement()).toBe(el);
    expect(el.muted).toBe(false);
    expect(el.volume).toBeCloseTo(0.72, 2);
  });

  it('фон (document.hidden): pending кикается muted-play, своп садится на стартовую позицию', async () => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    try {
      const playSpy = vi.mocked(HTMLMediaElement.prototype.play);
      const player = await playing(() => {
        usePlayerStore().state = {
          ...usePlayerStore().state,
          current_snapshot: trackA,
          is_playing: true,
          active_device_id: 'uuid-1',
        };
      });

      player.state = { ...player.state, current_snapshot: trackB };
      await flushPromises();
      const pendingB = withSrc()!;
      // Кик загрузки: буферизующийся элемент играет в mute — WebView
      // не откладывает его загрузку до разворота, звука нет.
      expect(playSpy).toHaveBeenCalled();
      expect(pendingB.muted).toBe(true);
      expect(pauseSpy).not.toHaveBeenCalled();

      // jsdom не переводит paused: эмулируем реально играющий (muted) элемент.
      Object.defineProperty(pendingB, 'paused', { configurable: true, get: () => false });

      // canplay → обмен: размучен, позиция на старте, стор слышит звучание.
      swapIn();
      await flushPromises();
      const current = getAudioElement()!;
      expect(current).toBe(pendingB);
      expect(current.muted).toBe(false);
      expect(current.currentTime).toBe(0);
      expect(player.audioPlaying).toBe(true);
    } finally {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    }
  });

  it('кик в фоне + своп до playing: mute не переживает обмен', async () => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    try {
      const player = await playing(() => {
        usePlayerStore().state = {
          ...usePlayerStore().state,
          current_snapshot: trackA,
          is_playing: true,
          active_device_id: 'uuid-1',
        };
      });

      player.state = { ...player.state, current_snapshot: trackB };
      await flushPromises();
      const pendingB = withSrc()!;
      expect(pendingB.muted).toBe(true);

      // canplay пришёл раньше playing (jsdom paused не переводит):
      // своп по «паузному» пути — muted не должен остаться.
      swapIn();
      await flushPromises();
      const current = getAudioElement()!;
      expect(current).toBe(pendingB);
      expect(current.muted).toBe(false);
    } finally {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    }
  });

  it('пауза из шторки, пока pending буферизуется: подогретый элемент глушится', async () => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    try {
      const player = await playing(() => {
        usePlayerStore().state = {
          ...usePlayerStore().state,
          current_snapshot: trackA,
          is_playing: true,
          active_device_id: 'uuid-1',
        };
      });

      player.state = { ...player.state, current_snapshot: trackB };
      await flushPromises();
      const pendingB = withSrc()!;
      expect(pendingB.muted).toBe(true);
      // jsdom не переводит paused: эмулируем реально играющий (muted) элемент.
      Object.defineProperty(pendingB, 'paused', { configurable: true, get: () => false });

      // Пауза влетела, пока B буферизовался: своп глушит его, стор уже paused.
      player.state = { ...player.state, is_playing: false };
      swapIn();
      await flushPromises();
      expect(pendingB.isConnected).toBe(false);
      expect(getAudioElement()).not.toBe(pendingB);
      expect(player.audioPlaying).toBe(false);
    } finally {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    }
  });
});
