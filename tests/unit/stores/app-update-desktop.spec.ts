import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { fetchAppUpdate } from '@/api/app-updates';
import { BUNDLE_VERSION } from '@/lib/bundle-version';
import { useAppUpdateStore } from '@/stores/app-update';
import { useToastStore } from '@/stores/toast';
import type { AppUpdatePayload } from '@/types/app-update';

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => false },
  registerPlugin: () => ({}),
}));

const bridge = vi.hoisted(() => ({
  getInfo: vi.fn(),
  download: vi.fn(),
  applyUpdate: vi.fn(),
  notifyAppReady: vi.fn(),
  openExternal: vi.fn(),
  onProgress: vi.fn(),
}));

const updater = vi.hoisted(() => ({
  download: vi.fn(),
  set: vi.fn(),
  addListener: vi.fn(),
}));

vi.mock('@capgo/capacitor-updater', () => ({
  CapacitorUpdater: updater,
}));

vi.mock('@/api/app-updates', () => ({
  fetchAppUpdate: vi.fn(),
}));

const update = (partial: Partial<AppUpdatePayload> = {}): AppUpdatePayload => ({
  kind: 'bundle',
  version: '1.1.0',
  url: 'https://example.test/app-updates/download/5?signature=x',
  sha256: 'abc',
  size_bytes: 1000,
  mandatory: false,
  notes: 'починили плеер',
  ...partial,
});

describe('app update — десктоп (Electron)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    (window as unknown as { skyfiDesktop: unknown }).skyfiDesktop = bridge;
    bridge.getInfo.mockReset();
    bridge.download.mockReset();
    bridge.download.mockResolvedValue(undefined);
    bridge.applyUpdate.mockReset();
    bridge.applyUpdate.mockResolvedValue(undefined);
    bridge.notifyAppReady.mockReset();
    bridge.openExternal.mockReset();
    bridge.onProgress.mockReset();
    bridge.onProgress.mockResolvedValue(() => undefined);
    updater.download.mockReset();
    updater.set.mockReset();
    vi.mocked(fetchAppUpdate).mockReset();
  });

  afterEach(() => {
    delete (window as unknown as { skyfiDesktop?: unknown }).skyfiDesktop;
  });

  it('проверка: платформа из сборки, без shell и apk=1', async () => {
    vi.mocked(fetchAppUpdate).mockResolvedValue(null);
    const store = useAppUpdateStore();
    expect(store.inDesktop).toBe(true);
    expect(store.updatesEnabled).toBe(true);
    await store.check(true);
    expect(fetchAppUpdate).toHaveBeenCalledWith(BUNDLE_VERSION, null, 'ubuntu-dev');
    expect(useToastStore().toast?.title).toBe('Обновлений нет');
    expect(store.idle).toBe(`бандл ${BUNDLE_VERSION} · ubuntu-dev`);
  });

  it('оффер бандла: качает через мост и перезапускает приложение', async () => {
    vi.mocked(fetchAppUpdate).mockResolvedValue(update());
    const store = useAppUpdateStore();
    await store.check();
    expect(store.promptOpen).toBe(true);
    expect(store.promptTitle).toBe('Обновить до 1.1.0?');
    await store.accept();
    expect(bridge.download).toHaveBeenCalledWith({
      url: update().url,
      sha256: 'abc',
      version: '1.1.0',
    });
    expect(updater.download).not.toHaveBeenCalled();
    expect(bridge.applyUpdate).toHaveBeenCalled();
    expect(store.promptOpen).toBe(false);
    expect(useToastStore().toast?.title).toBe('Обновление скачано');
  });

  it('обрыв скачивания: тост, диалог открыт, перезапуска нет', async () => {
    bridge.download.mockRejectedValue(new Error('Сервер ответил 502'));
    vi.mocked(fetchAppUpdate).mockResolvedValue(update());
    const store = useAppUpdateStore();
    await store.check();
    await store.accept();
    expect(store.promptOpen).toBe(true);
    expect(bridge.applyUpdate).not.toHaveBeenCalled();
    expect(useToastStore().toast?.title).toBe('Не удалось скачать обновление');
  });

  it('оффер оболочки на десктопе не применяется — честный тост', async () => {
    vi.mocked(fetchAppUpdate).mockResolvedValue(update({ kind: 'apk', version: '1.2.0' }));
    const store = useAppUpdateStore();
    await store.check();
    await store.accept();
    expect(bridge.download).not.toHaveBeenCalled();
    expect(bridge.applyUpdate).not.toHaveBeenCalled();
    expect(store.promptOpen).toBe(false);
    expect(store.pending).toBeNull();
    expect(useToastStore().toast?.title).toBe('Обновление оболочки недоступно');
  });

  it('обязательный бандл нельзя закрыть', async () => {
    vi.mocked(fetchAppUpdate).mockResolvedValue(update({ mandatory: true }));
    const store = useAppUpdateStore();
    await store.check();
    expect(store.promptTitle).toBe('Нужно обновление 1.1.0');
    store.dismiss();
    expect(store.promptOpen).toBe(true);
  });
});
