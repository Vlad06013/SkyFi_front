import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchAudioUrl } from '@/api/audio';
import { resolveUrl } from '@/lib/endpoints';
import { isOwnApiStream } from '@/lib/own-stream';
import { getSession } from '@/lib/session';
import { getCachedStream, cacheAudioUrl } from '@/lib/stream-url-cache';
import {
  isOwnedBlobUrl,
  releaseOwnedBlob,
  resolveAudioSource,
  type AudioSourceResult,
} from '@/player/runtime/source-resolver';
import { useDownloadsStore } from '@/stores/downloads';
import { useOnlineStore } from '@/stores/online';
import type { AnySnapshot, TrackSnapshot } from '@/types';

vi.mock('@/api/audio', () => ({ fetchAudioUrl: vi.fn() }));
vi.mock('@/lib/endpoints', () => ({ resolveUrl: vi.fn((url: string) => url) }));
vi.mock('@/lib/own-stream', () => ({ isOwnApiStream: vi.fn() }));
vi.mock('@/lib/session', () => ({ getSession: vi.fn() }));
vi.mock('@/lib/stream-url-cache', () => ({
  getCachedStream: vi.fn(),
  cacheAudioUrl: vi.fn(),
  invalidateStream: vi.fn(),
}));
vi.mock('@/stores/downloads', () => ({ useDownloadsStore: vi.fn() }));
vi.mock('@/stores/online', () => ({ useOnlineStore: vi.fn() }));

const fetchAudioUrlMock = vi.mocked(fetchAudioUrl);
const isOwnApiStreamMock = vi.mocked(isOwnApiStream);
const getSessionMock = vi.mocked(getSession);
const getCachedStreamMock = vi.mocked(getCachedStream);
const cacheAudioUrlMock = vi.mocked(cacheAudioUrl);
const downloadsMock = vi.mocked(useDownloadsStore);
const onlineMock = vi.mocked(useOnlineStore);

function track(id: string): TrackSnapshot {
  return {
    type: 'track',
    source_type: 'yandex_music',
    source_id: id,
    title: `track ${id}`,
    artists: [{ name: 'Artist' }],
    duration_ms: 180_000,
    cover_url: null,
    album: null,
    stream_url: null,
  };
}

function opts(over: Partial<Parameters<typeof resolveAudioSource>[1]> = {}) {
  return {
    signal: new AbortController().signal,
    localFailed: false,
    setLoading: vi.fn(),
    ...over,
  };
}

function world(over: { online?: boolean; downloaded?: boolean; local?: string | null } = {}) {
  downloadsMock.mockReturnValue({
    isDownloaded: () => over.downloaded === true,
    localUrl: vi.fn().mockResolvedValue(over.local ?? null),
  } as never);
  onlineMock.mockReturnValue({ isOnline: over.online === false ? false : true } as never);
}

beforeEach(() => {
  vi.clearAllMocks();
  world();
  releaseOwnedBlob();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('resolveAudioSource: локальный файл', () => {
  it('скачанный трек отдаётся с локальным URL без сети', async () => {
    world({ downloaded: true, local: 'file:///downloads/a.mp3' });
    const result = await resolveAudioSource(track('a'), opts());
    expect(result).toEqual({ status: 'ready', url: 'file:///downloads/a.mp3', local: true });
    expect(fetchAudioUrlMock).not.toHaveBeenCalled();
  });

  it('localFailed: локальный URL не просим (повтор попытки бессмысленен)', async () => {
    world({ downloaded: true, local: 'file:///downloads/a.mp3' });
    await resolveAudioSource(track('a'), opts({ localFailed: true }));
    expect(downloadsMock().localUrl).not.toHaveBeenCalled();
  });

  it('скачан, но локальный URL не открылся: local-broken, get-url не просим', async () => {
    world({ downloaded: true, local: null });
    const result = await resolveAudioSource(track('a'), opts());
    expect(result).toEqual({ status: 'local-broken' });
    expect(fetchAudioUrlMock).not.toHaveBeenCalled();
  });
});

describe('resolveAudioSource: офлайн', () => {
  it('не скачан и офлайн — играть нечем, спиннер не поднимался', async () => {
    world({ online: false });
    const setLoading = vi.fn();
    const result = await resolveAudioSource(track('a'), opts({ setLoading }));
    expect(result).toEqual({ status: 'offline-unplayable' });
    expect(setLoading).not.toHaveBeenCalled();
    expect(fetchAudioUrlMock).not.toHaveBeenCalled();
  });
});

describe('resolveAudioSource: сеть', () => {
  it('тёплая ссылка из кеша — без get-url', async () => {
    getCachedStreamMock.mockReturnValue({ kind: 'audio', url: 'https://cdn/yandex/a.mp3', expiresAt: Date.now() + 60_000 } as never);
    const setLoading = vi.fn();
    const result = await resolveAudioSource(track('a'), opts({ setLoading }));
    expect(result).toEqual({ status: 'ready', url: 'https://cdn/yandex/a.mp3', local: false });
    expect(fetchAudioUrlMock).not.toHaveBeenCalled();
    expect(setLoading).toHaveBeenNthCalledWith(1, true);
    expect(setLoading).toHaveBeenLastCalledWith(false);
  });

  it('кеш пуст: get-url → кладём в кеш → отдаём', async () => {
    getCachedStreamMock.mockReturnValue(null);
    fetchAudioUrlMock.mockResolvedValue({ url: 'https://cdn/yandex/b.mp3', ttlSec: 300 });
    isOwnApiStreamMock.mockReturnValue(false);
    const result = await resolveAudioSource(track('b'), opts());
    expect(result).toEqual({ status: 'ready', url: 'https://cdn/yandex/b.mp3', local: false });
    expect(cacheAudioUrlMock).toHaveBeenCalledWith(expect.anything(), 'https://cdn/yandex/b.mp3', 300);
  });

  it('свой поток: качаем с Bearer в blob, повторный вызов — из кеша blob', async () => {
    getCachedStreamMock.mockReturnValue(null);
    fetchAudioUrlMock.mockResolvedValue({ url: 'https://api.skyfi/uploads/9/stream', ttlSec: 300 });
    isOwnApiStreamMock.mockReturnValue(true);
    getSessionMock.mockResolvedValue({ token: 'tok', user: { id: 1, name: 'n', email: 'e', avatar_url: null } });
    const blobUrl = 'blob:https://localhost/owned';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, blob: () => Promise.resolve(new Blob(['x'])) }));
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn().mockReturnValue(blobUrl), revokeObjectURL: vi.fn() }));

    const first = (await resolveAudioSource(track('a'), opts())) as Extract<AudioSourceResult, { status: 'ready' }>;
    expect(first.status).toBe('ready');
    expect(first.url).toBe(blobUrl);
    expect(vi.mocked(fetch)).toHaveBeenCalledWith(
      'https://api.skyfi/uploads/9/stream',
      expect.objectContaining({ headers: { Authorization: 'Bearer tok' } }),
    );
    expect(isOwnedBlobUrl(blobUrl)).toBe(true);

    const second = (await resolveAudioSource(track('a'), opts())) as Extract<AudioSourceResult, { status: 'ready' }>;
    expect(second.url).toBe(blobUrl);
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
  });

  it('свой поток вернул не-2xx — ошибка наружу (тост покажет стор)', async () => {
    getCachedStreamMock.mockReturnValue(null);
    fetchAudioUrlMock.mockResolvedValue({ url: 'https://api.skyfi/uploads/9/stream', ttlSec: 300 });
    isOwnApiStreamMock.mockReturnValue(true);
    getSessionMock.mockResolvedValue({ token: 'tok', user: { id: 1, name: 'n', email: 'e', avatar_url: null } });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 500 }));
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(), revokeObjectURL: vi.fn() }));
    await expect(resolveAudioSource(track('a'), opts())).rejects.toThrow('stream HTTP 500');
  });
});
