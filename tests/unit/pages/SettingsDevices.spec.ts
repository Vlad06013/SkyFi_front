import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import type { Pinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import * as devicesApi from '@/api/devices';
import * as identity from '@/lib/device';
import { useAuthStore } from '@/stores/auth';
import { useDevicesStore } from '@/stores/devices';
import { useOnlineStore } from '@/stores/online';
import { usePlayerStore } from '@/player/runtime/store';
import SettingsDevices from '@/pages/SettingsDevices/SettingsDevices.vue';
import QrScannerSheet from '@/components/QrScannerSheet/QrScannerSheet.vue';
import type { PlayerDevice } from '@/types';

const routerMocks = vi.hoisted(() => ({
  push: vi.fn(),
  replace: vi.fn(),
}));

vi.mock('vue-router', async () => {
  const actual = await vi.importActual<typeof import('vue-router')>('vue-router');
  return {
    ...actual,
    useRouter: () => ({ push: routerMocks.push, replace: routerMocks.replace }),
    useRoute: () => ({ name: 'settings-devices' }),
  };
});

vi.mock('@/api/devices', () => ({
  fetchDevices: vi.fn(),
  activateDevice: vi.fn(),
  removeDevice: vi.fn(),
}));

vi.mock('@/lib/session', () => ({
  getSession: vi.fn(),
  setSession: vi.fn(),
  clearSession: vi.fn(),
}));

vi.mock('@/lib/device', () => ({
  buildDeviceInput: vi.fn(),
  ensureDevice: vi.fn(),
  getDevice: vi.fn(),
  clearDevice: vi.fn(),
}));

const removeDeviceMock = vi.mocked(devicesApi.removeDevice);
const ensureDeviceMock = vi.mocked(identity.ensureDevice);

const device = (n: number, isOnline = true): PlayerDevice => ({
  device_uuid: `uuid-${n}`,
  name: `dev-${n}`,
  type: n === 3 ? 'tv' : 'phone',
  last_seen_at: null,
  is_online: isOnline,
});

let pinia: Pinia;

function mountPage() {
  return mount(SettingsDevices, {
    global: {
      plugins: [pinia],
      stubs: {
        AppBar: true,
        AppConfirm: {
          props: ['open', 'title', 'message', 'confirmLabel'],
          emits: ['confirm', 'close'],
          template: '<button v-if="open" class="confirm-yes" @click="$emit(\'confirm\')">confirm</button>',
        },
        QrScannerSheet: { props: ['open'], template: '<div class="qr-scanner-stub" />' },
      },
    },
  });
}

function seed() {
  const auth = useAuthStore();
  auth.user = { id: 1, name: 'Влад', email: 'v@mail.ru', avatar_url: null };
  auth.token = 't1';
  const devices = useDevicesStore();
  devices.loaded = true;
  devices.myDeviceUuid = 'uuid-1';
  devices.devices = [device(1), device(2, false), device(3)];
  const player = usePlayerStore();
  player.state = { ...player.state, active_device_id: 'uuid-3' };
}

describe('pages/SettingsDevices', () => {
  beforeEach(() => {
    pinia = createPinia();
    setActivePinia(pinia);
    ensureDeviceMock.mockResolvedValue({ uuid: 'uuid-1' });
    seed();
  });

  it('список: имена, пометка своего, онлайн/офлайн, «играет сейчас»', () => {
    const wrapper = mountPage();

    expect(wrapper.text()).toContain('dev-1');
    expect(wrapper.text()).toContain('dev-2');
    expect(wrapper.text()).toContain('dev-3');

    expect(wrapper.text()).toContain('это устройство');
    expect(wrapper.text()).toContain('играет сейчас');
    expect(wrapper.text()).toContain('онлайн');
    expect(wrapper.text()).toContain('офлайн');
    expect(wrapper.text()).toContain('ТВ');
  });

  it('кнопка «выйти» у другого устройства: DELETE с эхо-полями, сессия пропадает', async () => {
    removeDeviceMock.mockResolvedValue({ message: 'ok' });
    vi.mocked(devicesApi.fetchDevices).mockResolvedValue([device(1), device(3)]);
    const wrapper = mountPage();

    const rows = wrapper.findAll('.dev-row');
    // dev-2 — второй в списке, офлайн.
    await rows[1].find('button[aria-label="выйти с устройства"]').trigger('click');
    await wrapper.find('.confirm-yes').trigger('click');
    await flushPromises();

    expect(removeDeviceMock).toHaveBeenCalledWith('uuid-2', {
      origin_device_id: 'uuid-1',
      command_id: expect.any(String),
    });
    const devices = useDevicesStore();
    expect(devices.devices.map((d) => d.device_uuid)).toEqual(['uuid-1', 'uuid-3']);
  });

  it('выход со своего устройства: DELETE + локальная чистка и на /login', async () => {
    removeDeviceMock.mockResolvedValue({ message: 'ok' });
    const wrapper = mountPage();

    const rows = wrapper.findAll('.dev-row');
    await rows[0].find('button[aria-label="выйти с устройства"]').trigger('click');
    await wrapper.find('.confirm-yes').trigger('click');
    await flushPromises();

    expect(removeDeviceMock).toHaveBeenCalledWith('uuid-1', {
      origin_device_id: 'uuid-1',
      command_id: expect.any(String),
    });
    expect(useAuthStore().isAuthed).toBe(false);
    expect(routerMocks.replace).toHaveBeenCalledWith('/login');
  });

  it('сканер: тап открывает шит сканера', async () => {
    const wrapper = mountPage();
    expect(wrapper.text()).toContain('Сканировать QR');
    await wrapper.find('.set-row[role="button"]').trigger('click');
    expect(wrapper.findComponent(QrScannerSheet).props('open')).toBe(true);
  });

  it('офлайн: кнопки выхода и сканера задизейблены', async () => {
    useOnlineStore().isOnline = false;
    const wrapper = mountPage();

    const buttons = wrapper.findAll('button[aria-label="выйти с устройства"]');
    expect(buttons.length).toBeGreaterThan(0);
    buttons.forEach((button) => expect(button.attributes('disabled')).toBeDefined());

    await wrapper.find('.set-row[role="button"]').trigger('click');
    expect(wrapper.findComponent(QrScannerSheet).props('open')).toBe(false);
  });
});
