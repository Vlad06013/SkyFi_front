import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { mount } from '@vue/test-utils';
import SettingsAccounts from '@/pages/SettingsAccounts/SettingsAccounts.vue';
import YandexCard from '@/components/YandexCard/YandexCard.vue';
import YoutubeCard from '@/components/YoutubeCard/YoutubeCard.vue';

vi.mock('vue-router', async () => {
  const actual = await vi.importActual<typeof import('vue-router')>('vue-router');
  return {
    ...actual,
    useRoute: () => ({ name: 'settings-accounts' }),
  };
});

describe('pages/SettingsAccounts', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it('секция сервисов: карточки Яндекса и YouTube на месте', () => {
    const wrapper = mount(SettingsAccounts, {
      global: {
        plugins: [createPinia()],
        stubs: { AppBar: true, YandexCard: true, YoutubeCard: true },
      },
    });

    expect(wrapper.text()).toContain('Сервисы');
    expect(wrapper.findComponent(YandexCard).exists()).toBe(true);
    expect(wrapper.findComponent(YoutubeCard).exists()).toBe(true);
  });
});
