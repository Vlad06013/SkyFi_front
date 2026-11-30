import { describe, expect, it, vi } from 'vitest';
import { coverSize, warmCoverImages } from '@/lib/cover';
import { resolveUrl } from '@/lib/endpoints';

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
