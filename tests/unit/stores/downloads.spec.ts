import { effect } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Capacitor } from '@capacitor/core';
import { fetchAudioFile } from '@/api/audio';
import { fetchEntityDetails } from '@/api/details';
import { loadDownloadDb, saveTrackRecord } from '@/lib/download-db';
import { downloadTrackFile, fetchEntityDetailsNative, openDownload, saveCoverFromUrl, writeDownload } from '@/lib/download-files';
import { downloadService } from '@/lib/download-service';
import { useDownloadsStore } from '@/stores/downloads';
import { useOnlineStore } from '@/stores/online';
import type { AlbumSnapshot, EntityDetailsPayload, TrackSnapshot } from '@/types';

vi.mock('@capacitor/core', async (importOriginal) => {
  const original = await importOriginal<typeof import('@capacitor/core')>();
  return {
    ...original,
    Capacitor: { ...original.Capacitor, isNativePlatform: vi.fn(() => false) },
  };
});
vi.mock('@/api/audio', () => ({ fetchAudioFile: vi.fn() }));
vi.mock('@/api/details', () => ({ fetchEntityDetails: vi.fn() }));
vi.mock('@/lib/endpoints', () => ({ resolveUrl: (url?: string | null) => url ?? '' }));
vi.mock('@/lib/download-service', () => ({
  downloadService: { start: vi.fn().mockResolvedValue(undefined), stop: vi.fn().mockResolvedValue(undefined) },
}));
vi.mock('@/lib/endpoints', () => ({ resolveUrl: (url?: string | null) => url ?? '' }));
vi.mock('@/lib/download-files', () => ({
  downloadTrackFile: vi.fn(),
  fetchEntityDetailsNative: vi.fn(),
  openDownload: vi.fn(),
  removeDownload: vi.fn().mockResolvedValue(undefined),
  saveCoverFromUrl: vi.fn(),
  writeDownload: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/lib/download-db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/download-db')>()),
  loadDownloadDb: vi.fn(),
  saveTrackRecord: vi.fn().mockResolvedValue(undefined),
  saveLinkRecord: vi.fn().mockResolvedValue(undefined),
  deleteTrackRecord: vi.fn().mockResolvedValue(undefined),
  deleteLinkRecord: vi.fn().mockResolvedValue(undefined),
  saveCollectionRecord: vi.fn().mockResolvedValue(undefined),
  deleteCollectionRecord: vi.fn().mockResolvedValue(undefined),
}));

function track(id: string): TrackSnapshot {
  return {
    type: 'track',
    source_type: 'yandex_music',
    source_id: id,
    title: id,
    artists: [{ name: 'a' }],
    duration_ms: 180000,
    cover_url: 'https://cdn.test/cover.jpg',
    album: null,
    stream_url: null,
  };
}

describe('stores/downloads — индекс скачанных', () => {
  beforeEach(() => {
    vi.mocked(loadDownloadDb).mockResolvedValue({ tracks: [], collections: [], links: [] });
    vi.mocked(fetchAudioFile).mockResolvedValue(new ArrayBuffer(16));
    vi.mocked(downloadTrackFile).mockReset();
    vi.mocked(downloadTrackFile).mockResolvedValue(16);
    vi.mocked(fetchEntityDetails).mockReset();
    vi.mocked(fetchEntityDetailsNative).mockReset();
    vi.mocked(Capacitor.isNativePlatform).mockReturnValue(false);
    vi.mocked(saveCoverFromUrl).mockResolvedValue('image/jpeg');
    vi.mocked(openDownload).mockResolvedValue('blob:cover');
    vi.mocked(downloadService.start).mockClear();
    vi.mocked(downloadService.stop).mockClear();
    vi.stubGlobal(
      'Image',
      class {
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        set src(_value: string) {
          queueMicrotask(() => this.onload?.());
        }
      },
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('на телефоне файл качает нативный запрос, не axios', async () => {
    vi.mocked(Capacitor.isNativePlatform).mockReturnValue(true);
    vi.mocked(downloadTrackFile).mockResolvedValue(1234);
    setActivePinia(createPinia());
    const downloads = useDownloadsStore();
    await downloads.hydrate();
    const snap = track('native1');

    await downloads.downloadTrack(snap);

    expect(downloadTrackFile).toHaveBeenCalledTimes(1);
    expect(downloadTrackFile).toHaveBeenCalledWith(expect.any(String), snap, expect.any(String), expect.any(AbortSignal));
    expect(fetchAudioFile).not.toHaveBeenCalled();
    expect(writeDownload).not.toHaveBeenCalled();
    expect(saveTrackRecord).toHaveBeenCalledWith(
      expect.objectContaining({ key: 'track:yandex_music:native1', bytes: 1234 }),
    );
    expect(downloads.isDownloaded(snap)).toBe(true);
  });

  it('foreground-сервис: старт с закачкой, отложенный стоп после неё', async () => {
    vi.mocked(Capacitor.isNativePlatform).mockReturnValue(true);
    setActivePinia(createPinia());
    const downloads = useDownloadsStore();
    await downloads.hydrate();

    vi.useFakeTimers();
    try {
      const pending = downloads.downloadTrack(track('svc1'));
      // Стоп отложен на ~2 с: сразу после завершения сервис ещё жив
      await vi.advanceTimersByTimeAsync(100);
      expect(downloadService.start).toHaveBeenCalledTimes(1);
      expect(downloadService.stop).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2500);
      await pending;
      expect(downloadService.stop).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('скачать всё держит сервис весь прогон и гасит после', async () => {
    vi.mocked(Capacitor.isNativePlatform).mockReturnValue(true);
    setActivePinia(createPinia());
    const downloads = useDownloadsStore();
    await downloads.hydrate();

    vi.useFakeTimers();
    try {
      const pending = downloads.downloadAllTracks([track('bulk1'), track('bulk2')]);
      await vi.advanceTimersByTimeAsync(2500);
      await pending;
      expect(downloadService.start).toHaveBeenCalled();
      expect(downloadService.stop).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('скрытая страница не стопорит прогон: кадра в фоне нет, ждём таймер', async () => {
    vi.mocked(Capacitor.isNativePlatform).mockReturnValue(true);
    setActivePinia(createPinia());
    const downloads = useDownloadsStore();
    await downloads.hydrate();
    // Фон WebView: кадров нет — rAF не сработает никогда.
    const hiddenSpy = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    vi.stubGlobal('requestAnimationFrame', () => 0);
    try {
      await downloads.downloadAllTracks([track('bg1'), track('bg2'), track('bg3')]);
      expect(downloads.isDownloaded(track('bg1'))).toBe(true);
      expect(downloads.isDownloaded(track('bg2'))).toBe(true);
      expect(downloads.isDownloaded(track('bg3'))).toBe(true);
      expect(downloadTrackFile).toHaveBeenCalledTimes(3);
    } finally {
      hiddenSpy.mockRestore();
    }
  });

  it('на телефоне коллекция листает детали нативным запросом, не axios', async () => {
    vi.mocked(Capacitor.isNativePlatform).mockReturnValue(true);
    const inner = track('col1');
    const album: AlbumSnapshot = {
      type: 'album',
      source_type: 'yandex_music',
      source_id: 'alb1',
      title: 'Album',
      artists: [{ name: 'a' }],
      year: null,
      cover_url: null,
      track_count: 1,
    };
    const payload: EntityDetailsPayload = {
      entity: album,
      tracks: { items: [inner], total: 1, has_more: false },
      albums: { items: [], total: 0, has_more: false },
    };
    vi.mocked(fetchEntityDetailsNative).mockResolvedValue(payload);
    setActivePinia(createPinia());
    const downloads = useDownloadsStore();
    await downloads.hydrate();

    await downloads.downloadCollection(album);

    expect(fetchEntityDetailsNative).toHaveBeenCalled();
    expect(fetchEntityDetails).not.toHaveBeenCalled();
    expect(downloadTrackFile).toHaveBeenCalledTimes(1);
    expect(downloads.isDownloaded(inner)).toBe(true);
    expect(downloads.isEntityDownloaded('album', 'yandex_music', 'alb1')).toBe(true);
  });

  it('веб качает через axios и пишет файл writeDownload', async () => {
    setActivePinia(createPinia());
    const downloads = useDownloadsStore();
    await downloads.hydrate();
    const snap = track('web1');

    await downloads.downloadTrack(snap);

    expect(downloadTrackFile).not.toHaveBeenCalled();
    expect(fetchAudioFile).toHaveBeenCalledTimes(1);
    expect(writeDownload).toHaveBeenCalledTimes(1);
    expect(downloads.isDownloaded(snap)).toBe(true);
  });

  it('завершение закачки обновляет только свой ключ, не пересчитывая чужие строки', async () => {
    setActivePinia(createPinia());
    const downloads = useDownloadsStore();
    await downloads.hydrate();
    const first = track('t1');
    const other = track('t2');

    let firstRuns = 0;
    let otherRuns = 0;
    const stopFirst = effect(() => {
      downloads.isDownloaded(first);
      firstRuns += 1;
    });
    const stopOther = effect(() => {
      downloads.isDownloaded(other);
      otherRuns += 1;
    });
    expect(firstRuns).toBe(1);
    expect(otherRuns).toBe(1);

    await downloads.downloadTrack(first);
    expect(downloads.isDownloaded(first)).toBe(true);
    expect(firstRuns).toBe(2);
    expect(otherRuns).toBe(1);
    expect(writeDownload).toHaveBeenCalledTimes(1);
    expect(saveTrackRecord).toHaveBeenCalledWith(
      expect.objectContaining({ key: 'track:yandex_music:t1', coverPath: expect.stringContaining('covers/') }),
    );

    await downloads.removeTrack(first);
    expect(downloads.isDownloaded(first)).toBe(false);
    expect(firstRuns).toBe(3);
    expect(otherRuns).toBe(1);
    stopFirst();
    stopOther();
  });

  it('hydrate наполняет индекс из базы', async () => {
    vi.mocked(loadDownloadDb).mockResolvedValue({
      tracks: [
        {
          key: 'track:yandex_music:saved',
          snapshot: track('saved'),
          path: 'tracks/saved.mp3',
          bytes: 10,
          coverPath: null,
          coverMime: null,
          downloadedAt: 1,
          searchQuery: 'saved',
        },
      ],
      collections: [],
      links: [],
    });
    setActivePinia(createPinia());
    const downloads = useDownloadsStore();
    await downloads.hydrate();
    expect(downloads.isDownloaded(track('saved'))).toBe(true);
    expect(downloads.isDownloaded(track('missing'))).toBe(false);
  });

  it('hydrate онлайн сам запускает докачку недостающих обложек (баг 70): трек не перекачается', async () => {
    vi.mocked(Capacitor.isNativePlatform).mockReturnValue(false);
    vi.mocked(loadDownloadDb).mockResolvedValue({
      tracks: [
        {
          key: 'track:yandex_music:old1',
          snapshot: track('old1'),
          path: 'tracks/old1.mp3',
          bytes: 10,
          coverPath: null,
          coverMime: null,
          downloadedAt: 1,
          searchQuery: 'old1',
        },
      ],
      collections: [],
      links: [],
    });
    setActivePinia(createPinia());
    useOnlineStore().isOnline = true;
    const downloads = useDownloadsStore();
    await downloads.hydrate();
    await flushPromises();

    expect(saveCoverFromUrl).toHaveBeenCalled();
    expect(fetchAudioFile).not.toHaveBeenCalled();
    expect(downloadTrackFile).not.toHaveBeenCalled();
    expect(downloads.isDownloaded(track('old1'))).toBe(true);
  });
});
