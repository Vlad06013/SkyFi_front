import { beforeEach, describe, expect, it, vi } from 'vitest';
import { http } from '@/api/http';
import { fetchSimilarTracks } from '@/api/tracks';
import type { TrackSnapshot } from '@/types';

vi.mock('@/api/http', () => ({
  http: {
    post: vi.fn(),
  },
}));

const postMock = vi.mocked(http.post);

describe('api/tracks', () => {
  beforeEach(() => {
    postMock.mockReset();
  });

  it('POST tracks/similar: track-снапшот в теле и signal при отмене', async () => {
    postMock.mockResolvedValue({ tracks: [] });
    const snapshot = {
      type: 'track',
      source_type: 'yandex_music',
      source_id: '111',
      title: 'Radio Silence',
      artists: [{ name: 'Sum 41', source_id: '5950' }],
      duration_ms: 203310,
      cover_url: null,
      album: null,
      stream_url: null,
    } satisfies TrackSnapshot;
    const controller = new AbortController();

    await fetchSimilarTracks(snapshot, controller.signal);

    expect(postMock).toHaveBeenCalledWith('tracks/similar', snapshot, { signal: controller.signal });
  });
});
