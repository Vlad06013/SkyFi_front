import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearOfflineSession,
  continueOfflineDownloads,
  downloadedFavorites,
  initPlayerSession,
  isOfflinePlayable,
  isOfflineSession,
  leavingOfflineWave,
  markOfflineSession,
  resetPlayerSession,
  shouldResumeWaveAfterCurrent,
  type SessionBridge,
} from '@/player/runtime/session';
import { useDownloadsStore } from '@/stores/downloads';
import { useFavoritesStore } from '@/stores/favorites';
import { useOnlineStore } from '@/stores/online';
import { useToastStore } from '@/stores/toast';
import type { AnySnapshot, TrackSnapshot } from '@/types';

vi.mock('@/stores/online', () => ({ useOnlineStore: vi.fn() }));
vi.mock('@/stores/downloads', () => ({ useDownloadsStore: vi.fn() }));
vi.mock('@/stores/favorites', () => ({ useFavoritesStore: vi.fn() }));
vi.mock('@/stores/toast', () => ({ useToastStore: vi.fn() }));

const onlineMock = vi.mocked(useOnlineStore);
const downloadsMock = vi.mocked(useDownloadsStore);
const favoritesMock = vi.mocked(useFavoritesStore);
const toastMock = vi.mocked(useToastStore);

function track(id: string, sourceType: AnySnapshot['source_type'] = 'yandex_music'): TrackSnapshot {
  return {
    type: 'track',
    source_type: sourceType,
    source_id: id,
    title: `track ${id}`,
    artists: [{ name: 'Artist' }],
    duration_ms: 180_000,
    cover_url: null,
    album: null,
    stream_url: null,
  };
}

/** Состояние моков: что скачано и что в избранном. */
function mockWorld(opts: { online?: boolean; downloaded?: TrackSnapshot[]; favorites?: TrackSnapshot[] } = {}) {
  onlineMock.mockReturnValue({ isOnline: opts.online === false ? false : true } as never);
  const downloaded = opts.downloaded ?? [];
  downloadsMock.mockReturnValue({
    isDownloaded: (snapshot: AnySnapshot) => downloaded.some((item) => item.source_id === snapshot.source_id),
    items: downloaded,
  } as never);
  favoritesMock.mockReturnValue({ tracks: opts.favorites ?? [] } as never);
  toastMock.mockReturnValue({ show: vi.fn() } as never);
}

/** Мост-заглушка: запоминает play, позволяет менять стейт между вызовами. */
function mockBridge(over: Partial<SessionBridge> = {}) {
  const state = { current_snapshot: null as AnySnapshot | null, play_source: 'wave' as const, is_playing: true };
  const bridge: SessionBridge = {
    play: vi.fn().mockResolvedValue(undefined),
    getState: () => state,
    patchState: (patch) => Object.assign(state, patch),
    ...over,
  };
  initPlayerSession(bridge);
  return { bridge, state };
}

beforeEach(() => {
  resetPlayerSession();
  vi.clearAllMocks();
});

describe('флаги сессии', () => {
  it('mark/clear/is: расхождение открывается и закрывается', () => {
    expect(isOfflineSession()).toBe(false);
    markOfflineSession();
    expect(isOfflineSession()).toBe(true);
    clearOfflineSession();
    expect(isOfflineSession()).toBe(false);
  });

  it('resetPlayerSession гасит расхождение и флаг возврата в волну', () => {
    markOfflineSession();
    resetPlayerSession();
    expect(isOfflineSession()).toBe(false);
    expect(shouldResumeWaveAfterCurrent()).toBe(false);
  });
});

describe('isOfflinePlayable', () => {
  it('только скачанный трек; видео не играбельно офлайн', () => {
    mockWorld({ downloaded: [track('a')] });
    expect(isOfflinePlayable(track('a'))).toBe(true);
    expect(isOfflinePlayable(track('b'))).toBe(false);
    expect(
      isOfflinePlayable({
        type: 'video',
        source_type: 'youtube',
        source_id: 'a',
        title: 'v',
        artists: [],
        duration_ms: 1000,
        cover_url: null,
        watch_url: null,
      }),
    ).toBe(false);
  });
});

describe('leavingOfflineWave', () => {
  it('волна + нескачанный текущий + офлайн', () => {
    mockWorld({ online: false, downloaded: [] });
    const { state } = mockBridge();
    state.current_snapshot = track('w1');
    expect(leavingOfflineWave()).toBe(true);
  });

  it('не волна / скачанный / онлайн — нет', () => {
    mockWorld({ online: false, downloaded: [track('w1')] });
    const { state } = mockBridge();
    state.current_snapshot = track('w1');
    expect(leavingOfflineWave()).toBe(false);
    state.play_source = 'favorites';
    state.current_snapshot = track('x');
    expect(leavingOfflineWave()).toBe(false);
  });
});

describe('downloadedFavorites (кандидаты офлайн-фолбэка)', () => {
  it('избранное задаёт порядок, скачанное достраивает список', () => {
    const favA = track('a');
    const favB = track('b');
    const extraC = track('c');
    mockWorld({ downloaded: [favA, favB, extraC], favorites: [favB, favA] });
    expect(downloadedFavorites().map((item) => item.source_id)).toEqual(['b', 'a', 'c']);
  });

  it('фикс «волна → офлайн»: избранное пусто — кандидаты из скачанного', () => {
    mockWorld({ downloaded: [track('x'), track('y')], favorites: [] });
    expect(downloadedFavorites().map((item) => item.source_id)).toEqual(['x', 'y']);
  });

  it('дубли по ключу не проходят', () => {
    const same = track('a');
    mockWorld({ downloaded: [same], favorites: [track('a')] });
    expect(downloadedFavorites()).toHaveLength(1);
  });
});

describe('continueOfflineDownloads', () => {
  it('онлайн — ничего не делает', async () => {
    mockWorld({ online: true, downloaded: [track('a')] });
    mockBridge();
    expect(continueOfflineDownloads({ force: true })).toBeNull();
  });

  it('уже играем скачанное из избранного — не трогаем', async () => {
    mockWorld({ online: false, downloaded: [track('a')] });
    const { bridge, state } = mockBridge();
    state.current_snapshot = track('a');
    state.play_source = 'favorites';
    expect(continueOfflineDownloads({ force: true })).toBeNull();
    expect(bridge.play).not.toHaveBeenCalled();
  });

  it('пауза без force — не стартует', () => {
    mockWorld({ online: false, downloaded: [track('a')] });
    const { bridge, state } = mockBridge();
    state.is_playing = false;
    expect(continueOfflineDownloads()).toBeNull();
    expect(bridge.play).not.toHaveBeenCalled();
  });

  it('force: играет первого кандидата из избранного со списком контекста', async () => {
    const a = track('a');
    const b = track('b');
    mockWorld({ online: false, downloaded: [a, b] });
    const { bridge, state } = mockBridge();
    state.current_snapshot = track('w1');
    state.play_source = 'wave';
    const pending = continueOfflineDownloads({ force: true });
    expect(pending).not.toBeNull();
    await pending;
    expect(bridge.play).toHaveBeenCalledWith(a, 'favorites', { contextItems: [a, b] });
  });

  it('успешный фолбэк ставит флаг возврата в волну', async () => {
    const a = track('a');
    mockWorld({ online: false, downloaded: [a] });
    const { bridge, state } = mockBridge();
    // play имитирует реальный стор: трек приземлился.
    bridge.play = vi.fn().mockImplementation(async () => {
      state.current_snapshot = a;
      state.play_source = 'favorites';
    }) as never;
    await continueOfflineDownloads({ force: true });
    expect(shouldResumeWaveAfterCurrent()).toBe(true);
  });

  it('кандидатов нет: авто-вызов снимает залипший is_playing', async () => {
    mockWorld({ online: false, downloaded: [] });
    const { state } = mockBridge();
    state.current_snapshot = track('w1');
    state.play_source = 'wave';
    await continueOfflineDownloads({ force: true });
    expect(state.is_playing).toBe(false);
  });

  it('кандидатов нет, ручной вызов: тост вместо правки стейта', async () => {
    mockWorld({ online: false, downloaded: [] });
    const { state } = mockBridge();
    const show = vi.fn();
    toastMock.mockReturnValue({ show } as never);
    state.is_playing = false;
    await continueOfflineDownloads({ force: true, manual: true });
    expect(show).toHaveBeenCalled();
    expect(state.is_playing).toBe(false);
  });

  it('летящий фолбэк дедуплицируется: второй вызов тот же промис', () => {
    mockWorld({ online: false, downloaded: [track('a')] });
    mockBridge({ play: vi.fn().mockReturnValue(new Promise(() => undefined)) });
    const first = continueOfflineDownloads({ force: true });
    const second = continueOfflineDownloads({ force: true });
    expect(second).toBe(first);
  });
});
