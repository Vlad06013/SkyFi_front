import { describe, expect, it } from 'vitest';
import { clipPlaybackVideoFor, clipActiveFor, effectiveSnapshotFor } from '@/player/runtime/clips/selection';
import { clipQualityOptions, clampQualityToStreams, normalizeHlsHeights } from '@/player/runtime/clips/quality';
import { pickAvailableAudioTrack } from '@/player/runtime/clips/tracks';
import type { ClipAudioTrack } from '@/player/drivers/video/hls-driver';
import type { TrackSnapshot, VideoSnapshot } from '@/types';

const track: TrackSnapshot = {
  type: 'track',
  source_type: 'yandex_music',
  source_id: 't1',
  title: 'трек',
  artists: [{ name: 'артист' }],
  duration_ms: 200000,
  cover_url: null,
  album: null,
  stream_url: null,
};

const otherTrack: TrackSnapshot = { ...track, source_id: 't2' };

const video: VideoSnapshot = {
  type: 'video',
  source_type: 'youtube',
  source_id: 'v1',
  title: 'ролик',
  artists: [{ name: 'канал' }],
  duration_ms: 150000,
  cover_url: null,
  watch_url: null,
};

describe('runtime/clips/selection', () => {
  it('чистое видео играет всегда, даже без режима клипов', () => {
    expect(clipPlaybackVideoFor(video, false, null, null)).toEqual(video);
    expect(clipActiveFor(clipPlaybackVideoFor(video, false, null, null))).toBe(true);
  });

  it('клип действует, только пока трек тот же и режим включён', () => {
    const key = 'yandex_music:t1';
    expect(clipPlaybackVideoFor(track, true, video, key)).toBe(video);
    // Режим выключен.
    expect(clipPlaybackVideoFor(track, false, video, key)).toBeNull();
    // Трек сменился — ключ не совпал.
    expect(clipPlaybackVideoFor(otherTrack, true, video, key)).toBeNull();
    // Клип не приехал.
    expect(clipPlaybackVideoFor(track, true, null, key)).toBeNull();
  });

  it('эффективный снапшот: клип подменяет трек, без клипа — сам трек', () => {
    const withClip = clipPlaybackVideoFor(track, true, video, 'yandex_music:t1');
    expect(effectiveSnapshotFor(withClip, track)).toBe(video);
    expect(effectiveSnapshotFor(null, track)).toBe(track);
    expect(effectiveSnapshotFor(null, null)).toBeNull();
  });
});

describe('runtime/clips/quality', () => {
  const ladder = [360, 720, 1080];
  const streams = [
    { quality: 360, url: 'a' },
    { quality: 720, url: 'b' },
  ];

  it('HLS-режим: пункты — высоты манифеста по убыванию, без дублей', () => {
    expect(clipQualityOptions(ladder, streams, [1080, 720, 720, 360])).toEqual([1080, 720, 360]);
  });

  it('прогрессив: лестница, дополненная качествами потоков', () => {
    expect(clipQualityOptions(ladder, [{ quality: 480, url: 'c' }], [])).toEqual([1080, 720, 480, 360]);
  });

  it('кламп по потокам: выбор вне списка → максимум; пустой список не трогает', () => {
    expect(clampQualityToStreams(1080, streams)).toBe(720);
    expect(clampQualityToStreams(360, streams)).toBe(360);
    expect(clampQualityToStreams(1080, [])).toBe(1080);
  });

  it('высоты манифеста: дедуп по убыванию, недоступный выбор → максимум', () => {
    expect(normalizeHlsHeights([720, 1080, 1080], 720)).toEqual({ heights: [1080, 720], quality: 720 });
    expect(normalizeHlsHeights([360, 720], 1080)).toEqual({ heights: [720, 360], quality: 720 });
    expect(normalizeHlsHeights([], 1080)).toEqual({ heights: [], quality: 1080 });
  });
});

describe('runtime/clips/tracks', () => {
  const tracks: ClipAudioTrack[] = [
    { id: '0', label: 'Default', lang: 'ru', default: true },
    { id: '1', label: 'Дубляж', lang: 'en', default: false },
  ];

  it('выбранная жива — остаётся; пропала из списка — сброс на default', () => {
    expect(pickAvailableAudioTrack('1', tracks)).toBe('1');
    expect(pickAvailableAudioTrack('7', tracks)).toBeNull();
    expect(pickAvailableAudioTrack(null, tracks)).toBeNull();
  });
});
