import { effect } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchAudioFile } from '@/api/audio';
import { loadDownloadDb, saveTrackRecord } from '@/lib/download-db';
import { openDownload, saveCoverFromUrl, writeDownload } from '@/lib/download-files';
import { useDownloadsStore } from '@/stores/downloads';
import type { TrackSnapshot } from '@/types';

vi.mock('@/api/audio', () => ({ fetchAudioFile: vi.fn() }));
vi.mock('@/lib/endpoints', () => ({ resolveUrl: (url?: string | null) => url ?? '' }));
vi.mock('@/lib/download-files', () => ({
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
    vi.mocked(saveCoverFromUrl).mockResolvedValue('image/jpeg');
    vi.mocked(openDownload).mockResolvedValue('blob:cover');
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
