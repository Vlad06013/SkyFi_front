import { beforeEach, describe, expect, it, vi } from 'vitest';

const nativeApp = vi.hoisted(() => ({
  getInfo: vi.fn(),
}));

vi.mock('@capacitor/app', () => ({
  App: nativeApp,
}));

const prefs = vi.hoisted(() => ({
  store: new Map<string, string>(),
  get: vi.fn(async ({ key }: { key: string }) => ({ value: prefs.store.get(key) ?? null })),
  set: vi.fn(async ({ key, value }: { key: string; value: string }) => {
    prefs.store.set(key, value);
  }),
}));

vi.mock('@capacitor/preferences', () => ({
  Preferences: prefs,
}));

const ATTEMPT_TIMEOUT_MS = 2_000;
const RETRY_DELAY_MS = 500;

async function importFresh() {
  vi.resetModules();
  return import('@/lib/shell-info');
}

describe('shell-info', () => {
  beforeEach(() => {
    nativeApp.getInfo.mockReset();
    prefs.store.clear();
    prefs.get.mockClear();
    prefs.set.mockClear();
  });

  it('читает версию и applicationId, кладёт в кеш', async () => {
    nativeApp.getInfo.mockResolvedValue({ version: '1.1.5', id: 'com.skyfi.app' });
    const { getShellInfo } = await importFresh();
    await expect(getShellInfo()).resolves.toEqual({ version: '1.1.5', appId: 'com.skyfi.app' });
    expect(prefs.set).toHaveBeenCalled();
    expect(JSON.parse(prefs.store.get('skyfi.shell-info') ?? '{}')).toEqual({
      version: '1.1.5',
      appId: 'com.skyfi.app',
    });
  });

  it('нормализует versionName до semver', async () => {
    nativeApp.getInfo.mockResolvedValue({ version: '1.1', id: 'com.skyfi.app' });
    const { getShellInfo } = await importFresh();
    await expect(getShellInfo()).resolves.toMatchObject({ version: '1.1.0' });
  });

  it('канал сборки: prod, dev, неизвестный', async () => {
    const { shellPlatform } = await importFresh();
    expect(shellPlatform('com.skyfi.app')).toBe('android');
    expect(shellPlatform('com.skyfi.app.dev')).toBe('android-dev');
    expect(shellPlatform(null)).toBe('android');
    expect(shellPlatform(undefined)).toBe('android');
  });

  it('результат читается один раз на процесс', async () => {
    nativeApp.getInfo.mockResolvedValue({ version: '1.1.5', id: 'com.skyfi.app' });
    const { getShellInfo } = await importFresh();
    await getShellInfo();
    await getShellInfo();
    expect(nativeApp.getInfo).toHaveBeenCalledTimes(1);
  });

  it('getInfo отвечает ошибкой — повторяет и в итоге берёт кеш', async () => {
    prefs.store.set('skyfi.shell-info', JSON.stringify({ version: '1.1.4', appId: 'com.skyfi.app' }));
    nativeApp.getInfo.mockRejectedValue(new Error('not implemented'));
    const { getShellInfo } = await importFresh();
    await expect(getShellInfo()).resolves.toEqual({ version: '1.1.4', appId: 'com.skyfi.app' });
    expect(nativeApp.getInfo).toHaveBeenCalledTimes(3);
  });

  it('getInfo завис — ждёт ретраи, без кеша честно null (не выдумывает версию)', async () => {
    vi.useFakeTimers();
    try {
      nativeApp.getInfo.mockImplementation(() => new Promise(() => undefined));
      const { getShellInfo } = await importFresh();
      const pending = getShellInfo();
      // 3 попытки по ATTEMPT_TIMEOUT_MS с паузами RETRY_DELAY_MS.
      await vi.advanceTimersByTimeAsync(ATTEMPT_TIMEOUT_MS * 3 + RETRY_DELAY_MS * 2 + 100);
      await expect(pending).resolves.toBeNull();
      expect(nativeApp.getInfo).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('битый кеш не роняет — null', async () => {
    prefs.store.set('skyfi.shell-info', '{not-json');
    nativeApp.getInfo.mockRejectedValue(new Error('not implemented'));
    const { getShellInfo } = await importFresh();
    await expect(getShellInfo()).resolves.toBeNull();
  });
});
