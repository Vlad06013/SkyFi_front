import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import type { Pinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import * as authApi from '@/api/auth';
import { useAuthStore } from '@/stores/auth';
import { useOnlineStore } from '@/stores/online';
import SettingRow from '@/components/SettingRow/SettingRow.vue';
import SettingsProfile from '@/pages/SettingsProfile/SettingsProfile.vue';

const routerMocks = vi.hoisted(() => ({
  replace: vi.fn(),
}));

vi.mock('vue-router', async () => {
  const actual = await vi.importActual<typeof import('vue-router')>('vue-router');
  return {
    ...actual,
    useRouter: () => ({ replace: routerMocks.replace, push: vi.fn() }),
    useRoute: () => ({ name: 'settings-profile' }),
  };
});

vi.mock('@/api/auth', () => ({
  login: vi.fn(),
  register: vi.fn(),
  fetchUser: vi.fn(),
  logout: vi.fn(),
  forgotPassword: vi.fn(),
  resetPassword: vi.fn(),
  updateProfile: vi.fn(),
  uploadAvatar: vi.fn(),
  deleteAvatar: vi.fn(),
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

const updateProfileMock = vi.mocked(authApi.updateProfile);
const uploadAvatarMock = vi.mocked(authApi.uploadAvatar);
const logoutMock = vi.mocked(authApi.logout);
const forgotMock = vi.mocked(authApi.forgotPassword);
const resetMock = vi.mocked(authApi.resetPassword);

const user = { id: 1, name: 'Влад', email: 'vlad@mail.ru', avatar_url: null };

let pinia: Pinia;

function mountPage() {
  return mount(SettingsProfile, {
    global: {
      plugins: [pinia],
      stubs: {
        AppBar: true,
        AppSheet: { props: ['open', 'title'], template: '<div v-if="open"><slot /></div>' },
      },
    },
  });
}

describe('pages/SettingsProfile', () => {
  beforeEach(() => {
    pinia = createPinia();
    setActivePinia(pinia);
    const auth = useAuthStore();
    auth.user = user;
    auth.token = 't1';
  });

  it('сохранение имени шлёт PATCH через стор', async () => {
    updateProfileMock.mockResolvedValue({ ...user, name: 'Владик' });
    const wrapper = mountPage();

    await wrapper.find('button[aria-label="изменить имя"]').trigger('click');
    await wrapper.find('form input').setValue('Владик');
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();

    expect(updateProfileMock).toHaveBeenCalledWith('Владик');
    expect(useAuthStore().user?.name).toBe('Владик');
  });

  it('загрузка аватара шлёт файл', async () => {
    uploadAvatarMock.mockResolvedValue({ ...user, avatar_url: 'https://img/a.png' });
    const wrapper = mountPage();
    const file = new File(['x'], 'a.png', { type: 'image/png' });

    const input = wrapper.find('input[type="file"]');
    Object.defineProperty(input.element, 'files', { value: [file] });
    await input.trigger('change');
    await flushPromises();

    expect(uploadAvatarMock).toHaveBeenCalledWith(file);
    expect(useAuthStore().user?.avatar_url).toBe('https://img/a.png');
  });

  it('выход зовёт API, чистит состояние и редиректит', async () => {
    logoutMock.mockResolvedValue({ message: 'Выход выполнен успешно' });
    const wrapper = mountPage();

    await wrapper.find('.logout-wrap button').trigger('click');
    await flushPromises();

    expect(logoutMock).toHaveBeenCalledTimes(1);
    expect(useAuthStore().isAuthed).toBe(false);
    expect(routerMocks.replace).toHaveBeenCalledWith('/login');
  });

  it('сброс пароля: код → новый пароль → сессия закрывается, редирект на логин', async () => {
    forgotMock.mockResolvedValue({ message: 'Код отправлен' });
    resetMock.mockResolvedValue({ message: 'Пароль обновлён' });
    const wrapper = mountPage();

    // Шаг 1: email предзаполнен, отправка кода.
    const passRow = wrapper.findAllComponents(SettingRow).find((row) => row.props('title') === 'Сбросить пароль');
    await passRow!.trigger('click');
    const passForm = wrapper.find('form');
    expect(passForm.find('input[type="email"]').element.value).toBe('vlad@mail.ru');
    await passForm.trigger('submit.prevent');
    await flushPromises();

    expect(forgotMock).toHaveBeenCalledWith('vlad@mail.ru');
    expect(wrapper.text()).toContain('После сброса все устройства выйдут');

    // Шаг 2: код и новый пароль.
    await wrapper.find('input[inputmode="numeric"]').setValue('123456');
    const inputs = wrapper.findAll('input[type="password"]');
    await inputs[0].setValue('newsecret1');
    await inputs[1].setValue('newsecret1');
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();

    expect(resetMock).toHaveBeenCalledWith({
      email: 'vlad@mail.ru',
      code: '123456',
      password: 'newsecret1',
      password_confirmation: 'newsecret1',
    });
    // Бэк отозвал все токены: локальная сессия закрыта, на логин.
    expect(useAuthStore().isAuthed).toBe(false);
    expect(routerMocks.replace).toHaveBeenCalledWith('/login');
  });

  it('офлайн: карандаш и аватар задизейблены (баг 25)', async () => {
    useOnlineStore().isOnline = false;
    const wrapper = mountPage();

    expect(wrapper.find('button[aria-label="изменить имя"]').attributes('disabled')).toBeDefined();
    expect(wrapper.find('.pic-plus').classes()).toContain('is-disabled');

    const input = wrapper.find('input[type="file"]');
    const clickSpy = vi.spyOn(input.element, 'click');
    await wrapper.find('.pic-plus').trigger('click');
    expect(clickSpy).not.toHaveBeenCalled();
  });
});
