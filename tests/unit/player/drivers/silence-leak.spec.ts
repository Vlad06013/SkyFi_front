import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises } from '@vue/test-utils';
import { fetchAudioUrl } from '@/api/audio';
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
const trackC = { ...trackA, source_id: 'c3', title: 'C' } as const;

/**
 * Репро 2026-12-29 (кандидат на «тишину до перезапуска»): глушение
 * исходящего элемента (костыли от кряканья хвостов) срабатывает ДО
 * резолва ссылки; если резолв падает или перебивается, живой элемент
 * остаётся заглушенным, а снять глушение некому.
 */
describe('player/drivers/audio-driver: утечка глушения', () => {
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
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  });

  afterEach(() => {
    bindPlayerDispatcher(null);
    setAudioDriverEvents(() => undefined);
  });

  it('ФАКТ: упавший get-url следующего трека глушит играющий текущий навсегда (до смены трека)', async () => {
    const player = usePlayerStore();
    useAudioPlayback();

    player.state = {
      ...player.state,
      current_snapshot: trackA,
      is_playing: true,
      active_device_id: 'uuid-1',
    };
    await flushPromises();
    const first = getAudioElement()!;
    expect(first.muted).toBe(false);
    expect(player.audioPlaying).toBe(false); // jsdom: событие playing не ждём

    // Обычная смена: B играет в свежем элементе, старый снят.
    player.state = { ...player.state, current_snapshot: trackB };
    await flushPromises();
    const second = getAudioElement()!;
    expect(second).not.toBe(first);
    expect(second.muted).toBe(false);

    // Попытка уйти на C: get-url падает. silenceOutgoing УЖЕ заглушил
    // живой второй элемент, а commit не случился — текущим остался
    // элемент B, стор остался на C. Снять глушение некому: вотчер
    // отката на прежний ключ не стрелял, commitSource не случился.
    fetchAudioUrlMock.mockRejectedValueOnce(new Error('network dead'));
    player.state = { ...player.state, current_snapshot: trackC };
    await flushPromises();
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Стейт на C (он не применился в элемент), а элемент B — заглушён.
    expect(player.state.current_snapshot?.source_id).toBe('c3');
    expect(getAudioElement()).toBe(second);
    expect(second.muted).toBe(true);
    expect(second.volume).toBe(0);
    expect(player.state.is_playing).toBe(true);

    // Даже смена громкости не возвращает звук: вотчер видит silencedAt
    // и принудительно держит mute/0, НЕ восстанавливая громкость.
    player.setVolume(50);
    await flushPromises();
    expect(second.muted).toBe(true);
    expect(second.volume).toBe(0);

    // Лечение — только смена трека: свежий элемент рождается неглымм.
    fetchAudioUrlMock.mockImplementation(async (snapshot) => ({
      url: `http://stream.example/${snapshot.source_id}.mp3`,
      ttlSec: 600,
    }));
    player.state = { ...player.state, current_snapshot: trackA };
    await flushPromises();
    const third = getAudioElement()!;
    expect(third).not.toBe(second);
    expect(third.muted).toBe(false);
    expect(third.volume).toBe(0.5);
  });

  it('ФАКТ: откат на тот же трек снимает глушение (путь бага 65)', async () => {
    const player = usePlayerStore();
    useAudioPlayback();

    player.state = {
      ...player.state,
      current_snapshot: trackA,
      is_playing: true,
      active_device_id: 'uuid-1',
    };
    await flushPromises();
    const first = getAudioElement()!;

    // B грузится (глушим A), но до commit не доходит: вернулись на A.
    // Тот же ключ A → вотчер стреляет, путь отката возвращает звук.
    player.state = { ...player.state, current_snapshot: trackB };
    player.state = { ...player.state, current_snapshot: trackA };
    await flushPromises();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(getAudioElement()).toBe(first);
    expect(first.muted).toBe(false);
    expect(first.volume).toBe(0.72);
  });
});
