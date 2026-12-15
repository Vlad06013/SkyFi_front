import { XhrLoader } from 'hls.js';
import { afterEach, describe, expect, it } from 'vitest';
import { warmLoader } from '@/player/drivers/video/hls-driver';
import { clearWarmBodies, rememberWarmBody } from '@/player/drivers/video/hls-warm';

const url = 'https://cdn.example/seg.mp4';

function loadWarm(onSuccess: () => void, onAbort?: () => void) {
  const Loader = warmLoader(XhrLoader);
  const loader = new Loader({});
  const bytes = new Uint8Array([9, 8, 7]).buffer;
  rememberWarmBody(url, bytes);
  loader.load(
    { url, responseType: 'arraybuffer', type: 'media-fragment' },
    { loadPolicy: { maxTimeToFirstByteMs: 1000, maxLoadTimeMs: 1000, timeoutRetry: null, errorRetry: null } },
    { onSuccess, onError() {}, onTimeout() {}, onAbort },
  );
  return loader;
}

describe('hls warm loader', () => {
  afterEach(() => clearWarmBodies());

  it('не отдаёт тело внутри load(): синхронный onSuccess рвёт следующий клип', async () => {
    let delivered = false;
    loadWarm(() => {
      delivered = true;
    });
    expect(delivered).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(delivered).toBe(true);
  });

  it('отмена до тика тело не отдаёт', async () => {
    let delivered = false;
    const loader = loadWarm(() => {
      delivered = true;
    });
    loader.abort();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(delivered).toBe(false);
  });
});
