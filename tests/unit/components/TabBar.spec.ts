import { beforeEach, describe, expect, it } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';
import TabBar from '@/components/TabBar/TabBar.vue';
import SettingRow from '@/components/SettingRow/SettingRow.vue';

const router = createRouter({
  history: createMemoryHistory(),
  routes: [
    { path: '/home', component: { template: '<div />' } },
    { path: '/search', component: { template: '<div />' } },
    { path: '/library', component: { template: '<div />' } },
    { path: '/friends', component: { template: '<div />' } },
    { path: '/chats', component: { template: '<div />' } },
    { path: '/settings/profile', component: { template: '<div />' } },
    { path: '/settings/devices', component: { template: '<div />' } },
    { path: '/settings/accounts', component: { template: '<div />' } },
    { path: '/settings/app', component: { template: '<div />' } },
  ],
});

function mountBar() {
  return mount(TabBar, {
    global: {
      plugins: [createPinia(), router],
      stubs: {
        AppSheet: { props: ['open', 'title'], template: '<div v-if="open"><slot /></div>' },
      },
    },
  });
}

describe('components/TabBar', () => {
  beforeEach(async () => {
    setActivePinia(createPinia());
    await router.replace('/home');
    await router.isReady();
    await flushPromises();
  });

  it('настройки — кнопка (не роут): открывает шит-меню из четырёх секций', async () => {
    const wrapper = mountBar();

    const settingsTab = wrapper.find('button.tab.is-settings');
    expect(settingsTab.exists()).toBe(true);
    // Меню закрыто — пунктов нет.
    expect(wrapper.findAllComponents(SettingRow)).toHaveLength(0);

    await settingsTab.trigger('click');

    const rows = wrapper.findAllComponents(SettingRow);
    expect(rows.map((row) => row.props('title'))).toEqual(['Профиль', 'Устройства', 'Аккаунты', 'Приложение']);
  });

  it('пункт меню ведёт на свою подстраницу и закрывает шит', async () => {
    const wrapper = mountBar();
    await wrapper.find('button.tab.is-settings').trigger('click');

    const devicesRow = wrapper.findAllComponents(SettingRow).find((row) => row.props('title') === 'Устройства');
    await devicesRow!.trigger('click');
    await flushPromises();

    expect(router.currentRoute.value.path).toBe('/settings/devices');
    expect(wrapper.findAllComponents(SettingRow)).toHaveLength(0);
  });

  it('на подстранице /settings/* таб «Настройки» подсвечен', async () => {
    await router.push('/settings/profile');
    await flushPromises();
    const wrapper = mountBar();

    expect(wrapper.find('button.tab.is-settings').classes()).toContain('on');
    // Остальные табы не подсвечены.
    expect(wrapper.find('a.tab.on').exists()).toBe(false);
  });
});
