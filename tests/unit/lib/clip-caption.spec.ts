import { describe, expect, it } from 'vitest';
import { snapshotCaption, trackClipLine, videoClipLine } from '@/lib/clip-caption';
import type { TrackSnapshot, VideoSnapshot } from '@/types';

const track: TrackSnapshot = {
  type: 'track',
  source_type: 'yandex_music',
  source_id: 't1',
  title: 'Кукушка',
  artists: [{ name: 'Виктор Цой' }],
  duration_ms: 200000,
  cover_url: null,
  album: null,
  stream_url: null,
};

const video: VideoSnapshot = {
  type: 'video',
  source_type: 'youtube',
  source_id: 'v1',
  title: 'Кукушка',
  artists: [{ name: 'Кино' }],
  duration_ms: 200000,
  cover_url: null,
  watch_url: null,
};

describe('clip-caption', () => {
  it('склеивает исполнителя и название', () => {
    expect(trackClipLine(track)).toBe('Трек: Виктор Цой Кукушка');
    expect(videoClipLine(video)).toBe('Видео: Кино Кукушка');
  });

  it('без исполнителя оставляет название', () => {
    expect(snapshotCaption({ ...track, artists: [] })).toBe('Кукушка');
    expect(trackClipLine({ ...video, artists: [], title: 'ролик' })).toBe('Трек: ролик');
  });
});
