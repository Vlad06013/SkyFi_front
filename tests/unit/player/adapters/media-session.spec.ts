import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { MediaSession } from '@capgo/capacitor-media-session';
import { bindMediaSession } from '@/player/adapters/media-session';
import { usePlayerStore } from '@/player/runtime/store';

const handlers = new Map<string, (details: unknown) => void>();

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => true, getPlatform: () => 'android' },
  registerPlugin: () => ({ addListener: vi.fn(() => Promise.resolve({ remove: vi.fn() })) }),
}));

vi.mock('@capgo/capacitor-media-session', () => ({
  MediaSession: {
    setActionHandler: vi.fn(({ action }: { action: string }, cb: (details: unknown) => void) => {
      handlers.set(action, cb);
      return Promise.resolve();
    }),
    setMetadata: vi.fn(() => Promise.resolve()),
    setPlaybackState: vi.fn(() => Promise.resolve()),
    setPositionState: vi.fn(() => Promise.resolve()),
  },
}));

describe('player/adapters/media-session', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    handlers.clear();
    vi.clearAllMocks();
  });

  it('нативная сторона съедает вызов на событие: handler перерегистрируется после каждого нажатия', async () => {
    const player = usePlayerStore();
    const hardware = vi.spyOn(player, 'hardwareTransport').mockResolvedValue(undefined);
    bindMediaSession();

    const setMock = vi.mocked(MediaSession.setActionHandler);
    const pauseCalls = () => setMock.mock.calls.filter(([a]) => a.action === 'pause').length;
    expect(pauseCalls()).toBe(1);

    // Первое нажатие (гарнитура/кнопка шторки): обработчик отработал,
    // но нативный PluginCall закрыт — сразу подняли новый.
    handlers.get('pause')?.({ action: 'pause' });
    expect(hardware).toHaveBeenCalledWith('pause');
    expect(pauseCalls()).toBe(2);

    // Второе нажатие проходит по новой регистрации — не «No handler».
    handlers.get('pause')?.({ action: 'pause' });
    expect(hardware).toHaveBeenCalledTimes(2);
    expect(pauseCalls()).toBe(3);
  });

  it('seekto перерегистрируется и передаёт позицию', () => {
    const player = usePlayerStore();
    const seek = vi.spyOn(player, 'seek').mockImplementation(() => undefined);
    bindMediaSession();

    handlers.get('seekto')?.({ action: 'seekto', seekTime: 42 });
    expect(seek).toHaveBeenCalledWith(42);
    handlers.get('seekto')?.({ action: 'seekto', seekTime: 43 });
    expect(seek).toHaveBeenCalledWith(43);
  });
});
