import { beforeEach, describe, expect, it, vi } from 'vitest';

const listeners = new Map<string, () => void>();
const addListenerMock = vi.fn(async (name: string, cb: () => void) => {
  listeners.set(name, cb);
  return { remove: vi.fn() };
});

let nativePlatform = true;

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => nativePlatform },
  registerPlugin: () => ({
    addListener: (name: string, cb: () => void) => addListenerMock(name, cb),
  }),
}));

import { onAudioBecomingNoisy } from '@/lib/audio-focus';

describe('lib/audio-focus', () => {
  beforeEach(() => {
    listeners.clear();
    vi.clearAllMocks();
    nativePlatform = true;
  });

  it('на нативе подписывается на becomingNoisy и дёргает обработчик', async () => {
    const run = vi.fn();
    onAudioBecomingNoisy(run);
    await Promise.resolve();
    expect(addListenerMock).toHaveBeenCalledWith('becomingNoisy', expect.any(Function));

    listeners.get('becomingNoisy')?.();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('в браузере не подписывается', () => {
    nativePlatform = false;
    onAudioBecomingNoisy(vi.fn());
    expect(addListenerMock).not.toHaveBeenCalled();
  });
});
