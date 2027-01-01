import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { ensureAudio } from '@/player/drivers/elements';
import { loadSnapshot } from '@/player/drivers/audio/audio-driver';
import { bufferDeadOffline, noteOfflineBufferEnd } from '@/player/drivers/audio/audio-buffer';
import { initPlayerSession } from '@/player/runtime/session';
import { useDevicesStore } from '@/stores/devices';
import { useDownloadsStore } from '@/stores/downloads';
import { useOnlineStore } from '@/stores/online';
import { usePlayerStore } from '@/player/runtime/store';
import type { AnySnapshot } from '@/types';

vi.mock('@/stores/downloads', () => ({
  useDownloadsStore: vi.fn(),
  isDownloadAbort: () => false,
}));

const downloadsMock = vi.mocked(useDownloadsStore);

const waveTrack: AnySnapshot = {
  type: 'track',
  source_type: 'yandex_music',
  source_id: 'w1',
  title: 'wave track',
  artists: [{ name: 'Artist' }],
  duration_ms: 180_000,
  cover_url: null,
  album: null,
  stream_url: null,
};

const savedTrack: AnySnapshot = {
  type: 'track',
  source_type: 'yandex_music',
  source_id: 'd1',
  title: 'downloaded track',
  artists: [{ name: 'Artist' }],
  duration_ms: 180_000,
  cover_url: null,
  album: null,
  stream_url: null,
};

/**
 * Воспроизведение «встало на волне в мёртвой зоне» (2026-12-30, автобус).
 * Факт смерти буфера потока НИЧЕГО не запускает сам по себе: каждый
 * вход в офлайн-фолбэк сидит на гейте `isOnline === false`, а тот
 * флапает по часам Echo-сокета (полуоткрытый TCP в мобильной глушилке
 * держит «онлайн» десятки секунд). Пока сокет не объявил офлайн,
 * приложение с полностью мёртвым буфером сидит на волне в тишине.
 * Тест гоняет ОДИН мир дважды, меняя только isOnline.
 */
function wire(online: boolean) {
  setActivePinia(createPinia());
  // Есть что включить: один скачанный трек-кандидат.
  downloadsMock.mockReturnValue({
    isDownloaded: (snapshot: AnySnapshot) => snapshot.source_id === 'd1',
    items: [savedTrack],
    localUrl: vi.fn(async () => null),
  } as never);
  useDevicesStore().myDeviceUuid = 'uuid-1';
  const player = usePlayerStore();
  player.state = {
    ...player.state,
    current_snapshot: waveTrack,
    play_source: 'wave',
    is_playing: true,
    active_device_id: 'uuid-1',
  };
  useOnlineStore().isOnline = online;
  // Мост офлайн-сессии — заглушка: реальный play не нужен, важен сам вызов.
  const bridgeState = {
    current_snapshot: waveTrack as AnySnapshot | null,
    play_source: 'wave' as const,
    is_playing: true,
  };
  const play = vi.fn(async () => undefined);
  initPlayerSession({
    play: play as never,
    getState: () => bridgeState,
    patchState: (patch) => Object.assign(bridgeState, patch),
  });
  // Поток в элементе, буфера впереди нет (jsdom: buffered пуст), элемент
  // играл (не стартует) — иначе paused-гард bufferExhausted честно отсекает
  // «мёртвый буфер» как стартующую буферизацию.
  const el = ensureAudio();
  el.src = 'https://streams.example/w1.mp3';
  Object.defineProperty(el, 'paused', { value: false, configurable: true, writable: true });
  return { player, el, play };
}

describe('волна в мёртвой зоне: восстановление сидит на флаге isOnline', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('сокет ещё «онлайн» (полуоткрытый TCP): мёртвый буфер потока невидим, фолбэк отказан', () => {
    const { player, el, play } = wire(true);

    // Драйвер видит упор в край буфера — то, что каждые 800 мс зовёт stall-watch:
    expect(bufferDeadOffline(el)).toBe(false);
    noteOfflineBufferEnd(el);
    // Ничего не произошло: ни stalled-флага, ни попытки фолбэка.
    expect(player.playbackStalled).toBe(false);
    expect(player.continueOfflineDownloads({ force: true })).toBeNull();
    expect(play).not.toHaveBeenCalled();
    // Итог «встало»: всё ещё на волновом треке, проигрывание «играет».
    expect(player.state.current_snapshot?.source_id).toBe('w1');
    expect(player.state.play_source).toBe('wave');
    expect(player.state.is_playing).toBe(true);
  });

  it('тот же мир, но isOnline=false: тот же элемент и буфер — фолбэк срабатывает мгновенно', () => {
    const { player, el, play } = wire(false);

    expect(bufferDeadOffline(el)).toBe(true);
    noteOfflineBufferEnd(el);
    // Тот же вызов, тот же элемент — единственная разница в флаге онлайна.
    expect(player.playbackStalled).toBe(true);
    expect(play).toHaveBeenCalledTimes(1);
    const [start, source] = vi.mocked(play).mock.calls[0];
    expect(start.source_id).toBe('d1');
    expect(source).toBe('favorites');
  });

  it('OS-коннективити мертва (onLine=false): буферный факт сам переводит в офлайн и фолбэк идёт', () => {
    const { player, el, play } = wire(true);
    vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false);

    // Сокет ещё «онлайн» — по старому гейту факт был бы невидим до таймаута.
    expect(useOnlineStore().isOnline).toBe(true);
    expect(bufferDeadOffline(el)).toBe(false);
    noteOfflineBufferEnd(el);
    expect(useOnlineStore().isOnline).toBe(false);
    expect(player.playbackStalled).toBe(true);
    expect(play).toHaveBeenCalledTimes(1);
    const [start, source] = vi.mocked(play).mock.calls[0];
    expect(start.source_id).toBe('d1');
    expect(source).toBe('favorites');
  });
});

describe('волновой трек, ставший текущим под офлайном: автоуход из тупика (баг 78)', () => {
  let pauseSpy: ReturnType<typeof vi.spyOn> | null = null;
  beforeEach(() => {
    vi.clearAllMocks();
    // jsdom не умеет медиа-методы — глушим шум и следим за вызовами.
    pauseSpy = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  });

  it('loadSnapshot по неиграбельному треку: элемент глушится и сразу включается скачанное', async () => {
    const { player, el, play } = wire(false);
    expect(player.state.current_snapshot?.source_id).toBe('w1');
    // Тот же вход, что у вотчера драйвера: эффективный снапшот сменился на
    // волновой (нескачанный), а сеть уже мертва. Раньше драйвер глушил
    // элемент и оставлял тишину до ручного шага — ended без src не приходит.
    await loadSnapshot(waveTrack);
    expect(el.hasAttribute('src')).toBe(false);
    expect(pauseSpy).toHaveBeenCalled();
    expect(play).toHaveBeenCalledTimes(1);
    const [start, source] = vi.mocked(play).mock.calls[0];
    expect(start.source_id).toBe('d1');
    expect(source).toBe('favorites');
  });
});
