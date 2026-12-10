import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import { confirmQrLogin, fetchQrPreview } from '@/api/qr';
import { ApiError } from '@/api/http';
import QrConfirm from '@/pages/QrConfirm/QrConfirm.vue';

const routerMocks = vi.hoisted(() => ({
  replace: vi.fn(),
  back: vi.fn(),
  query: {} as Record<string, string>,
}));

vi.mock('vue-router', async () => {
  const actual = await vi.importActual<typeof import('vue-router')>('vue-router');
  return {
    ...actual,
    useRouter: () => ({ replace: routerMocks.replace, back: routerMocks.back }),
    useRoute: () => ({ query: routerMocks.query }),
  };
});

vi.mock('@/api/qr', () => ({
  startQrLogin: vi.fn(),
  fetchQrPreview: vi.fn(),
  fetchQrStatus: vi.fn(),
  confirmQrLogin: vi.fn(),
}));

const previewMock = vi.mocked(fetchQrPreview);
const confirmMock = vi.mocked(confirmQrLogin);

function mountPage() {
  const pinia = createPinia();
  setActivePinia(pinia);
  return mount(QrConfirm, { global: { plugins: [pinia] } });
}

describe('pages/QrConfirm', () => {
  beforeEach(() => {
    routerMocks.query = {};
    previewMock.mockResolvedValue({ device: null });
  });

  it('preview: показывает имя устройства B перед подтверждением', async () => {
    routerMocks.query = { code: 'ABC123' };
    previewMock.mockResolvedValue({
      device: { device_uuid: 'uuid-tv', name: 'ТВ гостиной', type: 'tv' },
    });
    confirmMock.mockResolvedValue({ status: 'confirmed' });
    const wrapper = mountPage();
    await flushPromises();

    expect(previewMock).toHaveBeenCalledWith('ABC123');
    expect(wrapper.text()).toContain('Войти на устройстве?');
    expect(wrapper.text()).toContain('ТВ гостиной');

    await wrapper.find('button.btn-primary').trigger('click');
    await flushPromises();

    expect(confirmMock).toHaveBeenCalledWith('ABC123');
    expect(wrapper.text()).toContain('Вход подтверждён');
  });

  it('preview: 404 (кода нет) → сразу «код не найден»', async () => {
    routerMocks.query = { code: 'OLD' };
    previewMock.mockRejectedValue(new ApiError(404, 'not-found', 'QR-код не найден.'));
    const wrapper = mountPage();
    await flushPromises();

    expect(wrapper.text()).toContain('Код не найден или устарел');
  });

  it('подтверждение: 404 → состояние «код не найден»', async () => {
    routerMocks.query = { code: 'OLD' };
    confirmMock.mockRejectedValue(new ApiError(404, 'not-found', 'QR-код не найден.'));
    const wrapper = mountPage();
    await flushPromises();

    await wrapper.find('button.btn-primary').trigger('click');
    await flushPromises();

    expect(wrapper.text()).toContain('Код не найден или устарел');
  });

  it('без code → редирект на /home', () => {
    mountPage();
    expect(routerMocks.replace).toHaveBeenCalledWith('/home');
  });
});
