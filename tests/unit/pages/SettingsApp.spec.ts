import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import type { Pinia } from 'pinia';
import { mount } from '@vue/test-utils';
import SettingRow from '@/components/SettingRow/SettingRow.vue';
import SettingsApp from '@/pages/SettingsApp/SettingsApp.vue';

vi.mock('vue-router', async () => {
  const actual = await vi.importActual<typeof import('vue-router')>('vue-router');
  return {
    ...actual,
    useRoute: () => ({ name: 'settings-app' }),
  };
});

let pinia: Pinia;

function mountPage() {
  return mount(SettingsApp, {
    global: {
      plugins: [pinia],
      stubs: {
        AppBar: true,
        AppConfirm: true,
        AppSheet: { template: '<div><slot /></div>' },
        SeekBar: { template: '<div class="seek-stub" />' },
      },
    },
  });
}

describe('pages/SettingsApp', () => {
  beforeEach(() => {
    pinia = createPinia();
    setActivePinia(pinia);
  });

  it('интерфейс: автомагнитола ставит data-layout, «Как сейчас» снимает', async () => {
    const wrapper = mountPage();
    const car = wrapper.findAll('button').find((button) => button.text() === 'Автомагнитола');
    await car!.trigger('click');
    await wrapper.vm.$nextTick();
    await Promise.resolve();
    expect(document.documentElement.dataset.layout).toBe('car');

    const auto = wrapper.findAll('button').find((button) => button.text() === 'Как сейчас');
    await auto!.trigger('click');
    await wrapper.vm.$nextTick();
    await Promise.resolve();
    expect(document.documentElement.dataset.layout).toBeUndefined();
  });

  it('APK: «Скачать приложение» открывает шит, «Android · APK» скачивает установщик с бэка', async () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    const wrapper = mountPage();

    const downloadRow = wrapper.findAllComponents(SettingRow).find((row) => row.props('title') === 'Скачать приложение');
    expect(downloadRow).toBeDefined();
    await downloadRow!.trigger('click');

    const apkRow = wrapper.findAllComponents(SettingRow).find((row) => row.props('title') === 'Android · APK');
    expect(apkRow).toBeDefined();
    await apkRow!.trigger('click');

    expect(open).toHaveBeenCalledWith(
      'http://91.228.31.47:4915/storage/app-downloads/android/SkyFi-latest.apk',
      '_blank',
      'noopener',
    );
  });

  it('в шите три прод-платформы и dev-группа ubuntu/windows', async () => {
    const wrapper = mountPage();

    const downloadRow = wrapper.findAllComponents(SettingRow).find((row) => row.props('title') === 'Скачать приложение');
    await downloadRow!.trigger('click');

    const titles = wrapper.findAllComponents(SettingRow).map((row) => row.props('title'));
    expect(titles).toContain('Ubuntu · deb');
    expect(titles).toContain('Windows · exe');
    expect(titles).toContain('Ubuntu · dev');
    expect(titles).toContain('Windows · dev');
    expect(wrapper.text()).toContain('Dev-канал');
  });

  it('диагностика сети: шит открывается с пустым журналом', async () => {
    const wrapper = mountPage();

    const netlogRow = wrapper.findAllComponents(SettingRow).find((row) => row.props('title') === 'Диагностика сети');
    expect(netlogRow).toBeDefined();
    await netlogRow!.trigger('click');

    expect(wrapper.text()).toContain('Пока пусто');
  });
});
