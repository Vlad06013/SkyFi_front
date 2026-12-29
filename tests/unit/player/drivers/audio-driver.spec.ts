import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises } from '@vue/test-utils';
import { fetchAudioUrl } from '@/api/audio';
import { ApiError } from '@/api/http';
import { createAudioDriver, setAudioDriverEvents, useAudioPlayback } from '@/player/drivers/audio/audio-driver';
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

describe('player/drivers/audio-driver', () => {
  let pauseSpy: ReturnType<typeof vi.spyOn>;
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
    playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  });

  afterEach(() => {
    bindPlayerDispatcher(null);
    setAudioDriverEvents(() => undefined);
  });

  it('смена трека: старый играет, пока новый буферизуется; обмен по canplay', async () => {
    const player = usePlayerStore();
    useAudioPlayback();

    // Трек A: ссылка уходит, pending-элемент ждёт canplay.
    player.state = {
      ...player.state,
      current_snapshot: trackA,
      is_playing: true,
      active_device_id: 'uuid-1',
    };
    await flushPromises();

    const first = withSrc()!;
    expect(fetchAudioUrlMock).toHaveBeenCalledTimes(1);
    expect(first.src).toBe('http://stream.example/a1.mp3');
    expect(playSpy).not.toHaveBeenCalled();

    // canplay: обмен, старт.
    swapIn();
    await flushPromises();
    expect(getAudioElement()).toBe(first);
    expect(playSpy).toHaveBeenCalledTimes(1);
    pauseSpy.mockClear();

    // Трек B: старый НЕ тронут, пока новый буферизуется.
    player.state = { ...player.state, current_snapshot: trackB };
    await flushPromises();

    const second = withSrc()!;
    expect(fetchAudioUrlMock).toHaveBeenCalledTimes(2);
    expect(second).not.toBe(first);
    expect(second.src).toBe('http://stream.example/b2.mp3');
    expect(second.muted).toBe(false);
    expect(pauseSpy).not.toHaveBeenCalled();

    // canplay: пауза старого и старт нового одним стеком.
    swapIn();
    await flushPromises();
    expect(getAudioElement()).toBe(second);
    expect(pauseSpy).toHaveBeenCalledTimes(1);
    expect(first.isConnected).toBe(false);
    expect(second.volume).toBeCloseTo(0.72, 2);

    // Хвостовые события старого элемента не рулят новым треком.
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

  it('упор в край буфера офлайн-волны уходит в скачанное, пауза элемента play не снимает', async () => {
    const player = usePlayerStore();
    useAudioPlayback();
    player.state = {
      ...player.state,
      current_snapshot: trackA,
      is_playing: true,
      active_device_id: 'uuid-1',
      play_source: 'wave',
    };
    await flushPromises();

    const el = getAudioElement()!;
    // Уход в офлайн с запасом буфера трек не срывает — мрёт именно край.
    stubBuffered(el, { duration: 180, currentTime: 10, bufferedEnd: 40 });
    useOnlineStore().isOnline = false;
    await flushPromises();
    stubBuffered(el, { duration: 180, currentTime: 30, bufferedEnd: 30 });
    const fallback = vi.spyOn(player, 'continueOfflineDownloads').mockImplementation(() => undefined);
    const hardware = vi.spyOn(player, 'hardwareTransport').mockResolvedValue(undefined);

    el.dispatchEvent(new Event('waiting'));
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(player.playbackStalled).toBe(true);

    el.dispatchEvent(new Event('pause'));
    expect(hardware).not.toHaveBeenCalled();
    expect(player.state.is_playing).toBe(true);
    expect(fallback).toHaveBeenCalledTimes(2);
  });

  it('дырка буфера у конца файла — не конец трека: waiting включает скачанное', async () => {
    const player = usePlayerStore();
    useAudioPlayback();
    player.state = {
      ...player.state,
      current_snapshot: trackA,
      is_playing: true,
      active_device_id: 'uuid-1',
      play_source: 'wave',
    };
    await flushPromises();

    const el = getAudioElement()!;
    stubBuffered(el, { duration: 180, currentTime: 10, bufferedEnd: 40 });
    useOnlineStore().isOnline = false;
    await flushPromises();
    // До длительности 1 с, но последней секунды в буфере нет — ended не придёт.
    stubBuffered(el, { duration: 180, currentTime: 179, bufferedEnd: 179 });
    const fallback = vi.spyOn(player, 'continueOfflineDownloads').mockImplementation(() => undefined);

    el.dispatchEvent(new Event('waiting'));
    expect(fallback).toHaveBeenCalledTimes(1);
  });

  it('файл добуферизован до конца: waiting у края не срывает ended', async () => {
    const player = usePlayerStore();
    useAudioPlayback();
    player.state = {
      ...player.state,
      current_snapshot: trackA,
      is_playing: true,
      active_device_id: 'uuid-1',
      play_source: 'wave',
    };
    await flushPromises();

    const el = getAudioElement()!;
    stubBuffered(el, { duration: 180, currentTime: 10, bufferedEnd: 40 });
    useOnlineStore().isOnline = false;
    await flushPromises();
    stubBuffered(el, { duration: 180, currentTime: 179, bufferedEnd: 179.9 });
    const fallback = vi.spyOn(player, 'continueOfflineDownloads').mockImplementation(() => undefined);

    el.dispatchEvent(new Event('waiting'));
    expect(fallback).not.toHaveBeenCalled();
  });

  it('seek на край буфера офлайн-волны уходит в скачанное', async () => {
    const player = usePlayerStore();
    useAudioPlayback();
    player.state = {
      ...player.state,
      current_snapshot: trackA,
      is_playing: true,
      active_device_id: 'uuid-1',
      play_source: 'wave',
      position_seconds: 10,
    };
    await flushPromises();

    const el = getAudioElement()!;
    stubBuffered(el, { duration: 180, currentTime: 10, bufferedEnd: 30 });
    useOnlineStore().isOnline = false;
    await flushPromises();
    const fallback = vi.spyOn(player, 'continueOfflineDownloads').mockImplementation(() => undefined);

    // 8e: seek исполняет PlaybackDriver по эффекту ядра (без счётчика mediaSeek).
    createAudioDriver().seek(30);
    await flushPromises();

    expect(fallback).toHaveBeenCalledTimes(1);
  });

  it('мёртвая зона (баг 65): get-url падает по сети до флага офлайна → force-фолбэк в скачанное', async () => {
    const player = usePlayerStore();
    useAudioPlayback();
    fetchAudioUrlMock.mockRejectedValue(new ApiError(null, 'network', 'Нет соединения.'));
    const fallback = vi.spyOn(player, 'continueOfflineDownloads').mockResolvedValue(undefined);

    player.state = {
      ...player.state,
      current_snapshot: trackA,
      is_playing: true,
      active_device_id: 'uuid-1',
      play_source: 'wave',
    };
    await flushPromises();

    expect(useOnlineStore().isOnline).toBe(false);
    expect(fallback).toHaveBeenCalledWith({ force: true });
  });

  it('мёртвая зона (баг 65): откат на играющий трек не трогает элемент', async () => {
    const player = usePlayerStore();
    useAudioPlayback();
    let rejectB: ((cause: unknown) => void) | null = null;
    fetchAudioUrlMock.mockImplementation(async (snapshot) => {
      if (snapshot.source_id === 'b2') {
        return new Promise((_resolve, reject) => {
          rejectB = reject;
        });
      }
      return { url: `http://stream.example/${snapshot.source_id}.mp3`, ttlSec: 600 };
    });
    // Фолбэк мокаем пустышкой: смоделируем откат стора на прежний трек сами.
    vi.spyOn(player, 'continueOfflineDownloads').mockResolvedValue(undefined);

    player.state = {
      ...player.state,
      current_snapshot: trackA,
      is_playing: true,
      active_device_id: 'uuid-1',
    };
    await flushPromises();
    swapIn();
    await flushPromises();
    pauseSpy.mockClear();
    const el = getAudioElement()!;
    expect(el.muted).toBe(false);
    expect(el.volume).toBeCloseTo(0.72, 2);

    // B летит: старый элемент НЕ глушен и НЕ на паузе — играет дальше.
    player.state = { ...player.state, current_snapshot: trackB };
    await flushPromises();
    expect(pauseSpy).not.toHaveBeenCalled();
    expect(el.muted).toBe(false);
    expect(el.volume).toBeCloseTo(0.72, 2);

    // Стор откатил состояние на трек A, который всё ещё играет.
    player.state = { ...player.state, current_snapshot: trackA, is_playing: true };
    await flushPromises();
    rejectB?.(new ApiError(null, 'network', 'Нет соединения.'));
    await flushPromises();

    expect(getAudioElement()).toBe(el);
    expect(pauseSpy).not.toHaveBeenCalled();
    expect(el.muted).toBe(false);
    expect(el.volume).toBeCloseTo(0.72, 2);
  });

  it('переход с локального файла (баг 69): старый играет, пока новый буферизуется', async () => {
    const player = usePlayerStore();
    useAudioPlayback();
    const localA = 'http://localhost/_capacitor_file_/a.mp3';
    const localB = 'http://localhost/_capacitor_file_/b.mp3';
    const playableSpy = vi.spyOn(await import('@/lib/download-files'), 'isLocalPlaybackUrl')
      .mockImplementation((url) => url === localA || url === localB);
    fetchAudioUrlMock
      .mockResolvedValueOnce({ url: localA, ttlSec: 600 })
      .mockResolvedValueOnce({ url: localB, ttlSec: 600 });

    player.state = {
      ...player.state,
      current_snapshot: trackA,
      is_playing: true,
      active_device_id: 'uuid-1',
    };
    await flushPromises();
    swapIn();
    await flushPromises();
    const first = getAudioElement()!;
    expect(first.muted).toBe(false);
    pauseSpy.mockClear();

    player.state = { ...player.state, current_snapshot: trackB };
    await flushPromises();

    const second = withSrc()!;
    expect(second).not.toBe(first);
    expect(second.src).toBe(localB);
    // Старый не глушен и не в паузе — звучит, пока новый буферизуется.
    expect(first.muted).toBe(false);
    expect(first.volume).toBeCloseTo(0.72, 2);
    expect(pauseSpy).not.toHaveBeenCalled();

    // Обмен: старый отпущен (вышел из DOM), новый — текущий.
    swapIn();
    await flushPromises();
    expect(getAudioElement()).toBe(second);
    expect(first.isConnected).toBe(false);
    playableSpy.mockRestore();
  });

  it('driver.play/pause: приказы ядра управляют элементом без вотчера is_playing', async () => {
    const player = usePlayerStore();
    useAudioPlayback();
    player.state = {
      ...player.state,
      current_snapshot: trackA,
      is_playing: true,
      active_device_id: 'uuid-1',
    };
    await flushPromises();
    swapIn();
    await flushPromises();
    expect(getAudioElement()).not.toBeNull();
    playSpy.mockClear();
    pauseSpy.mockClear();

    // Элемент молчит при is_playing=true (рассинхрон/автоплей): resume ядра будит его.
    createAudioDriver().play();
    expect(playSpy).toHaveBeenCalledTimes(1);

    // Пауза ядра останавливает элемент, не дожидаясь смены снапшота.
    createAudioDriver().pause();
    expect(pauseSpy).toHaveBeenCalledTimes(1);
  });
});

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

function stubBuffered(
  el: HTMLAudioElement,
  state: { duration: number; currentTime: number; bufferedEnd: number },
) {
  Object.defineProperty(el, 'duration', { configurable: true, get: () => state.duration });
  Object.defineProperty(el, 'currentTime', {
    configurable: true,
    get: () => state.currentTime,
    set: (value: number) => {
      state.currentTime = value;
    },
  });
  Object.defineProperty(el, 'buffered', {
    configurable: true,
    get: () => ({
      length: 1,
      start: () => 0,
      end: () => state.bufferedEnd,
    }),
  });
}
