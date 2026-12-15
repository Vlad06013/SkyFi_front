import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  audioForVariant,
  clearWarmBodies,
  forgetWarmUrl,
  isUnmeteredConnection,
  parseMasterPlaylist,
  parseMediaPlaylistStart,
  pickVariant,
  readWarmBody,
  rememberWarmBody,
  startupHeight,
  warmHlsStart,
} from '@/player/drivers/video/hls-warm';

const MASTER = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="group/1",NAME="Default",DEFAULT=YES,URI="/yt-resource/hls-seg?u=audio"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="group/2",NAME="Дубляж",DEFAULT=NO,URI="/yt-resource/hls-seg?u=dub"
#EXT-X-STREAM-INF:BANDWIDTH=500000,RESOLUTION=640x360,CODECS="avc1.4d401f,mp4a.40.2",AUDIO="group/1"
/yt-resource/hls-seg?u=v360
#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720,CODECS="avc1.64001F,mp4a.40.2",AUDIO="group/1"
/yt-resource/hls-seg?u=v720
#EXT-X-STREAM-INF:BANDWIDTH=8000000,RESOLUTION=1920x1080
/yt-resource/hls-seg?u=v1080
`;

const MEDIA = `#EXTM3U
#EXT-X-TARGETDURATION:5
#EXT-X-MAP:URI="/yt-resource/hls-seg?u=init"
#EXTINF:5.005,
/yt-resource/hls-seg?u=seg1
#EXTINF:5.005,
/yt-resource/hls-seg?u=seg2
#EXTINF:5.005,
/yt-resource/hls-seg?u=seg3
#EXT-X-ENDLIST
`;

describe('drivers/video/hls-warm: parseMasterPlaylist', () => {
  it('ступени с высотами и битрейтами, URI строкой ниже', () => {
    const master = parseMasterPlaylist(MASTER);
    expect(master.variants).toEqual([
      { height: 360, bandwidth: 500000, uri: '/yt-resource/hls-seg?u=v360', audioGroup: 'group/1' },
      { height: 720, bandwidth: 2500000, uri: '/yt-resource/hls-seg?u=v720', audioGroup: 'group/1' },
      { height: 1080, bandwidth: 8000000, uri: '/yt-resource/hls-seg?u=v1080', audioGroup: null },
    ]);
  });

  it('аудиодорожка — дефолтная из EXT-X-MEDIA', () => {
    expect(parseMasterPlaylist(MASTER).audioUri).toBe('/yt-resource/hls-seg?u=audio');
  });

  it('без EXT-X-MEDIA звука нет — null', () => {
    const master = parseMasterPlaylist('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nv.m3u8\n');
    expect(master.audioUri).toBeNull();
    expect(audioForVariant(master, master.variants[0])).toBeNull();
  });

  it('несколько DEFAULT=YES: берём группу, на которую ссылается ступень', () => {
    const master = parseMasterPlaylist(`#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="233",NAME="Default",DEFAULT=YES,URI="/a233"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="234",NAME="Default",DEFAULT=YES,URI="/a234"
#EXT-X-STREAM-INF:BANDWIDTH=8000000,RESOLUTION=1920x1080,AUDIO="234"
/v1080
`);
    const variant = pickVariant(master.variants, 1080);
    expect(master.audioUri).toBe('/a233');
    expect(audioForVariant(master, variant)).toBe('/a234');
  });
});

describe('drivers/video/hls-warm: parseMediaPlaylistStart', () => {
  it('init из EXT-X-MAP и первые N сегментов', () => {
    expect(parseMediaPlaylistStart(MEDIA, 2)).toEqual({
      initUri: '/yt-resource/hls-seg?u=init',
      segmentUris: ['/yt-resource/hls-seg?u=seg1', '/yt-resource/hls-seg?u=seg2'],
    });
  });

  it('без EXT-X-MAP init отсутствует', () => {
    const start = parseMediaPlaylistStart('#EXTM3U\n#EXTINF:4,\nseg.ts\n', 1);
    expect(start).toEqual({ initUri: null, segmentUris: ['seg.ts'] });
  });
});

describe('drivers/video/hls-warm: pickVariant', () => {
  const variants = parseMasterPlaylist(MASTER).variants;

  it('точное попадание по высоте', () => {
    expect(pickVariant(variants, 720)?.height).toBe(720);
  });

  it('между ступенями — высшая не выше желаемой', () => {
    expect(pickVariant(variants, 480)?.height).toBe(360);
  });

  it('желаемая выше всех — верхняя ступень', () => {
    expect(pickVariant(variants, 2160)?.height).toBe(1080);
  });

  it('желаемая ниже всех — нижняя ступень', () => {
    expect(pickVariant(variants, 240)?.height).toBe(360);
  });

  it('без высот — по максимальному битрейту', () => {
    const flat = [
      { height: null, bandwidth: 100, uri: 'a' },
      { height: null, bandwidth: 300, uri: 'b' },
    ];
    expect(pickVariant(flat, 720)?.uri).toBe('b');
  });
});

describe('drivers/video/hls-warm: isUnmeteredConnection', () => {
  it('без Network Information API сеть считается обычной', () => {
    expect(isUnmeteredConnection()).toBe(true);
  });
});

describe('drivers/video/hls-warm: startupHeight', () => {
  it('на Wi-Fi стартуем с выбранной высоты, хоть 4K', () => {
    expect(startupHeight(2160, true)).toBe(2160);
  });

  it('на мобильной сети первый сегмент не выше 720', () => {
    expect(startupHeight(2160, false)).toBe(720);
    expect(startupHeight(480, false)).toBe(480);
  });
});

describe('drivers/video/hls-warm: память прогрева', () => {
  it('сегмент читается по той же ссылке, по u= и по Range', () => {
    clearWarmBodies();
    const url = 'https://host/yt-resource/hls-seg?u=videoplayback%3Fid%3D1';
    const bytes = new Uint8Array([1, 2, 3, 4]).buffer;
    rememberWarmBody(url, bytes);
    expect(readWarmBody(url)).toBe(bytes);
    expect(readWarmBody('https://other/hls-seg?ch=2&u=videoplayback%3Fid%3D1')).toBe(bytes);
    expect(new Uint8Array(readWarmBody(url, 1, 3) as ArrayBuffer)).toEqual(new Uint8Array([2, 3]));
    expect(readWarmBody('https://host/hls-seg?u=other')).toBeNull();
    clearWarmBodies();
  });

  it('ошибка сегмента выкидывает его тело, повтор идёт в сеть', () => {
    clearWarmBodies();
    const url = 'https://host/yt-resource/hls-seg?u=videoplayback%3Fid%3D9';
    rememberWarmBody(url, new Uint8Array([1]).buffer);
    forgetWarmUrl('https://other/hls-seg?u=videoplayback%3Fid%3D9');
    expect(readWarmBody(url)).toBeNull();
  });
});

const DUAL_DEFAULT_MASTER = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="233",NAME="Default",DEFAULT=YES,URI="/a233"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="234",NAME="Default",DEFAULT=YES,URI="/a234"
#EXT-X-STREAM-INF:BANDWIDTH=8000000,RESOLUTION=1920x1080,AUDIO="234"
/v1080
`;

describe('drivers/video/hls-warm: warmHlsStart', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    clearWarmBodies();
  });

  it('греет аудиогруппу ступени, а не первую DEFAULT=YES', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', async (input: string) => {
      const url = String(input);
      urls.push(url);
      if (url.endsWith('/master.m3u8')) return new Response(DUAL_DEFAULT_MASTER);
      if (url.endsWith('/v1080') || url.endsWith('/a234')) {
        return new Response('#EXTM3U\n#EXT-X-MAP:URI="/init"\n#EXTINF:4,\n/seg\n');
      }
      return new Response(new Uint8Array([1]));
    });

    await warmHlsStart('https://cdn.example/master.m3u8', 1080);

    expect(urls.some((url) => url.endsWith('/a234'))).toBe(true);
    expect(urls.some((url) => url.endsWith('/a233'))).toBe(false);
  });

  it('отмена родителя останавливает набор и не качает хвост', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', (_input: string, init?: { signal?: AbortSignal }) => {
      urls.push(String(_input));
      return new Promise((_resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) {
          reject(new DOMException('The operation was aborted.', 'AbortError'));
          return;
        }
        signal?.addEventListener('abort', () => {
          reject(new DOMException('The operation was aborted.', 'AbortError'));
        });
      });
    });

    const controller = new AbortController();
    const pending = warmHlsStart('https://cdn.example/master.m3u8', 1080, controller.signal);
    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(urls).toEqual(['https://cdn.example/master.m3u8']);
  });
});
