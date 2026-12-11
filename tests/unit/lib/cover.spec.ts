import { describe, expect, it, vi } from 'vitest';
import { effect } from 'vue';
import { clearLocalCover, coverForContext, coverSize, setLocalCover, warmCoverImages } from '@/lib/cover';
import { resolveUrl } from '@/lib/endpoints';
import type { TrackSnapshot } from '@/types';

const track = {
  type: 'track',
  source_type: 'yandex_music',
  source_id: '1',
  title: 't',
  artists: [],
  duration_ms: 1,
  cover_url: 'https://music-avatars.music.yandex.net/get-music-content/1/abc/200x200',
  album: null,
  stream_url: null,
} as TrackSnapshot;

describe('lib/cover: coverSize', () => {
  it('переписывает размер яндекс-обложки под контекст', () => {
    const url = 'https://avatars.yandex.net/get-music-content/42108/4e50e6dc.p.6964/200x200';
    expect(coverSize(url, 600)).toBe(
      'https://avatars.yandex.net/get-music-content/42108/4e50e6dc.p.6964/600x600',
    );
    expect(coverSize(url, 1000)).toBe(
      'https://avatars.yandex.net/get-music-content/42108/4e50e6dc.p.6964/1000x1000',
    );
  });

  it('переписывает music-avatars.music.yandex.net — хост, который шлёт бэк', () => {
    const url = 'https://music-avatars.music.yandex.net/get-music-content/113160/04620d87.a.4811970-5/200x200';
    expect(coverSize(url, 1000)).toBe(
      'https://music-avatars.music.yandex.net/get-music-content/113160/04620d87.a.4811970-5/1000x1000',
    );
  });

  it('принимает orig и mds-хост', () => {
    expect(coverSize('https://avatars.mds.yandex.net/get-music-content/1/abc/orig', 400)).toBe(
      'https://avatars.mds.yandex.net/get-music-content/1/abc/400x400',
    );
  });

  it('чужие URL и нестандартные пути не трогает', () => {
    expect(coverSize('https://avatars.dzeninfra.ru/get-zen_doc/271828/pub_x/orig', 600)).toBe(
      'https://avatars.dzeninfra.ru/get-zen_doc/271828/pub_x/orig',
    );
    expect(coverSize('https://avatars.yandex.net/get-music-content/42108/hash', 600)).toBe(
      'https://avatars.yandex.net/get-music-content/42108/hash',
    );
    expect(coverSize('', 600)).toBe('');
    expect(coverSize('not-a-url', 600)).toBe('not-a-url');
  });
});

describe('lib/cover: warmCoverImages', () => {
  it('ставит в загрузку обложки резолва и не повторяет тот же URL', () => {
    const srcs: string[] = [];
    vi.stubGlobal(
      'Image',
      class {
        decoding = '';
        set src(value: string) {
          srcs.push(value);
        }
      },
    );
    const thumb = 'https://i.ytimg.com/vi/abc/hqdefault.jpg';
    const relative = '/yt-resource/cover/1.jpg';
    warmCoverImages([null, '', thumb, relative, thumb]);
    expect(srcs).toEqual([thumb, resolveUrl(relative)]);

    warmCoverImages([thumb]);
    expect(srcs).toEqual([thumb, resolveUrl(relative)]);
    vi.unstubAllGlobals();
  });
});

describe('lib/cover: coverForContext', () => {
  it('офлайн без прогретого крупного размера берёт ссылку мини-плеера', () => {
    expect(coverForContext(track, 1000, true)).toBe(track.cover_url);
    expect(coverForContext(track, 1000, false)).toBe(coverSize(track.cover_url!, 1000));
  });

  it('скачанная обложка и офлайн, и онлайн — локальный файл', () => {
    setLocalCover('track:yandex_music:1', 'blob:local-cover');
    expect(coverForContext(track, 1000, true)).toBe('blob:local-cover');
    expect(coverForContext(track, 1000, false)).toBe('blob:local-cover');
    clearLocalCover('track:yandex_music:1');
  });

  it('чужая обложка не пересчитывает эту', () => {
    setLocalCover('track:yandex_music:1', 'blob:local-cover');
    let runs = 0;
    const stop = effect(() => {
      coverForContext(track, 600, false);
      runs += 1;
    });
    const touched = runs;
    setLocalCover('track:yandex_music:2', 'blob:other');
    expect(runs).toBe(touched);
    setLocalCover('track:yandex_music:1', 'blob:next');
    expect(runs).toBe(touched + 1);
    stop();
    clearLocalCover('track:yandex_music:1');
    clearLocalCover('track:yandex_music:2');
  });

  it('прогретый крупный размер остаётся и в офлайне', () => {
    let loaded: (() => void) | null = null;
    vi.stubGlobal(
      'Image',
      class {
        decoding = '';
        onload: (() => void) | null = null;
        set src(_value: string) {
          loaded = this.onload;
        }
      },
    );
    const large = coverSize(track.cover_url!, 1000);
    warmCoverImages([large]);
    expect(coverForContext(track, 1000, true)).toBe(track.cover_url);
    loaded?.();
    expect(coverForContext(track, 1000, true)).toBe(large);
    vi.unstubAllGlobals();
  });
});
