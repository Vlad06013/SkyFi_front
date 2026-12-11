import { effect } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Capacitor } from '@capacitor/core';
import { fetchAudioFile } from '@/api/audio';
import { loadDownloadDb, saveTrackRecord } from '@/lib/download-db';
import { downloadTrackFile, openDownload, saveCoverFromUrl, writeDownload } from '@/lib/download-files';
import { downloadService } from '@/lib/download-service';
import { useDownloadsStore } from '@/stores/downloads';
import type { TrackSnapshot } from '@/types';

vi.mock('@capacitor/core', async (importOriginal) => {
  const original = await importOriginal<typeof import('@capacitor/core')>();
  return {
    ...original,
    Capacitor: { ...original.Capacitor, isNativePlatform: vi.fn(() => false) },
  };
});
vi.mock('@/api/audio', () => ({ fetchAudioFile: vi.fn() }));
vi.mock('@/lib/endpoints', () => ({ resolveUrl: (url?: string | null) => url ?? '' }));
vi.mock('@/lib/download-service', () => ({
  downloadService: { start: vi.fn().mockResolvedValue(undefined), stop: vi.fn().mockResolvedValue(undefined) },
}));
vi.mock('@/lib/endpoints', () => ({ resolveUrl: (url?: string | null) => url ?? '' }));
vi.mock('@/lib/download-files', () => ({
  downloadTrackFile: vi.fn(),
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
});
