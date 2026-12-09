import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import * as devicesApi from '@/api/devices';
import * as identity from '@/lib/device';
import { useAuthStore } from '@/stores/auth';
import { useDevicesStore } from '@/stores/devices';
import { useLayoutStore } from '@/stores/layout';
import { useOnlineStore } from '@/stores/online';
import type { PlayerDevice } from '@/types';

vi.mock('@/api/devices', () => ({
  fetchDevices: vi.fn(),
  activateDevice: vi.fn(),
  removeDevice: vi.fn(),
}));

vi.mock('@/lib/device', () => ({
  buildDeviceInput: vi.fn(),
  ensureDevice: vi.fn(),
  getDevice: vi.fn(),
  clearDevice: vi.fn(),
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => false },
}));

vi.mock('@capacitor/app', () => ({
  App: { addListener: vi.fn() },
}));

const fetchDevicesMock = vi.mocked(devicesApi.fetchDevices);
const ensureDeviceMock = vi.mocked(identity.ensureDevice);

const uuid = (n: number) => `9f1c7a2e-4b3d-4c8a-9e5f-2d6b0a1c4f7${n}`;

const device = (n: number, isOnline = true): PlayerDevice => ({
  device_uuid: uuid(n),
  name: `dev-${n}`,
  type: 'phone',
  last_seen_at: null,
  is_online: isOnline,
});

/** Флаш микротасков под фейковыми таймерами. */
async function flush() {
  await vi.advanceTimersByTimeAsync(0);
}

function login() {
  const auth = useAuthStore();
  auth.user = { id: 1, name: 'Влад', email: 'v@mail.ru', avatar_url: null };
  return auth;
}

describe('stores/devices', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.useFakeTimers();
    vi.clearAllMocks();
    ensureDeviceMock.mockResolvedValue({ uuid: 'uuid-1' });
    // Сид presence-списка — по умолчанию пустой.
    fetchDevicesMock.mockResolvedValue([]);
  });

  describe('список', () => {
    it('ensure грузит список и ставит loaded', async () => {
      fetchDevicesMock.mockResolvedValue([device(1), device(2)]);
      const store = useDevicesStore();

      await store.ensure();
      expect(store.devices).toHaveLength(2);
      expect(store.loaded).toBe(true);
    });

    it('неудача — loaded остаётся false, повторим при следующем открытии', async () => {
      fetchDevicesMock.mockRejectedValue(new Error('down'));
      const store = useDevicesStore();

      await store.ensure();
      expect(store.loaded).toBe(false);
      expect(store.devices).toHaveLength(0);
    });

    it('refresh перечитывает список даже после loaded', async () => {
      fetchDevicesMock.mockResolvedValue([device(1)]);
      const store = useDevicesStore();
      await store.ensure();
      expect(store.devices).toHaveLength(1);

      fetchDevicesMock.mockResolvedValue([device(1), device(2)]);
      await store.refresh();
      expect(store.devices).toHaveLength(2);
    });
  });

  describe('мутации списка (сокет-ивенты)', () => {
    it('applyConnected: добавляет новое и обновляет существующее', () => {
      const store = useDevicesStore();
      store.applyConnected(device(1));

      store.applyConnected({ ...device(1), name: 'переименовано' });
      expect(store.devices).toHaveLength(1);
      expect(store.devices[0].name).toBe('переименовано');

      store.applyConnected(device(2));
      expect(store.devices).toHaveLength(2);
    });

    it('applyDisconnected: сразу помечает офлайн и сверяет список с бэком', async () => {
      const store = useDevicesStore();
      store.loaded = true;
      store.devices = [device(1), device(2)];
      fetchDevicesMock.mockResolvedValue([device(1, false), device(2)]);

      store.applyDisconnected(uuid(1));
      expect(store.devices.find((d) => d.device_uuid === uuid(1))?.is_online).toBe(false);

      await flush();
      // Бэк сессию не удалял (флап сокета) — оба на месте, флаг с сервера.
      expect(store.devices).toHaveLength(2);
      expect(store.devices.find((d) => d.device_uuid === uuid(1))?.is_online).toBe(false);
    });
  });

  describe('сессия', () => {
    it('bindPresence: auth+online → registered, uuid гидрирован; список НЕ рефетчим (сидится из стейта плеера)', async () => {
      login();
      const online = useOnlineStore();
      online.isOnline = true;

      const store = useDevicesStore();
      store.bindPresence();
      await flush();

      expect(ensureDeviceMock).toHaveBeenCalledTimes(1);
      expect(store.myDeviceUuid).toBe('uuid-1');
      expect(store.registered).toBe(true);
      expect(fetchDevicesMock).not.toHaveBeenCalled();
    });

    it('applyServerDevices: сидит список из state.devices без запроса', () => {
      const store = useDevicesStore();
      store.applyServerDevices([device(1), device(2, false)]);

      expect(store.devices.map((d) => d.device_uuid)).toEqual([uuid(1), uuid(2)]);
      expect(store.loaded).toBe(true);
      expect(fetchDevicesMock).not.toHaveBeenCalled();
    });

    it('смена профиля интерфейса НЕ трогает сессию: тип устройства фиксируется при логине', async () => {
      login();
      useOnlineStore().isOnline = true;

      const store = useDevicesStore();
      store.bindPresence();
      await flush();
      expect(fetchDevicesMock).not.toHaveBeenCalled();

      await useLayoutStore().setProfile('car');
      await flush();
      expect(fetchDevicesMock).not.toHaveBeenCalled();
      expect(document.documentElement.dataset.layout).toBe('car');
      delete document.documentElement.dataset.layout;
    });

    it('ensurePresence: разлогинен — false, uuid не гидрируем', async () => {
      const store = useDevicesStore();

      await expect(store.ensurePresence()).resolves.toBe(false);
      expect(ensureDeviceMock).not.toHaveBeenCalled();
      expect(store.registered).toBe(false);
    });

    it('ensurePresence: залогинен без uuid — гидрирует локально и помечает сессию', async () => {
      login();
      const store = useDevicesStore();

      await expect(store.ensurePresence()).resolves.toBe(true);
      expect(store.myDeviceUuid).toBe('uuid-1');
      expect(store.registered).toBe(true);
      // Сети здесь нет: сессия создана логином, uuid — локальный.
      expect(fetchDevicesMock).not.toHaveBeenCalled();
    });

    it('logout → reset: список и uuid чистятся', async () => {
      const auth = login();
      useOnlineStore().isOnline = true;

      const store = useDevicesStore();
      store.bindPresence();
      await flush();
      expect(store.myDeviceUuid).toBe('uuid-1');

      auth.user = null;
      await flush();
      expect(store.myDeviceUuid).toBeNull();
      expect(store.registered).toBe(false);
      expect(store.devices).toHaveLength(0);
    });

    it('онлайн моргнул: сессия остаётся, запросов нет (список — из стейта плеера)', async () => {
      login();
      const online = useOnlineStore();
      online.isOnline = true;

      const store = useDevicesStore();
      store.bindPresence();
      await flush();

      online.isOnline = false;
      await flush();
      online.isOnline = true;
      await flush();
      expect(fetchDevicesMock).not.toHaveBeenCalled();
      expect(store.registered).toBe(true);
    });
  });
});
