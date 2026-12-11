import { nextTick } from 'vue';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { waveStationId, waveStationName } from '@/api/wave';
import Home from '@/pages/Home/Home.vue';
import { useOnlineStore } from '@/stores/online';
import { usePlayerStore } from '@/stores/player';
import type { PlaySource, TrackSnapshot } from '@/types';

vi.mock('vue-router', async () => {
  const actual = await vi.importActual<typeof import('vue-router')>('vue-router');
  return {
    ...actual,
    useRoute: () => ({ name: 'home', path: '/home' }),
    useRouter: () => ({ push: vi.fn() }),
  };
});

function track(sourceId: string): TrackSnapshot {
  return {
    type: 'track',
    source_type: 'yandex_music',
    source_id: sourceId,
    title: sourceId,
    artists: [{ name: 'a' }],
    duration_ms: 180000,
    cover_url: null,
    album: null,
    stream_url: null,
  };
}

function mountHome(source: PlaySource, station = 'Хиты') {
  const pinia = createPinia();
  setActivePinia(pinia);
  const player = usePlayerStore();
  player.state = {
    ...player.state,
    current_snapshot: track('t1'),
    play_source: source,
    is_playing: false,
  };
  waveStationName.value = station;
  const wrapper = mount(Home, {
    global: {
      plugins: [pinia],
      stubs: { WavePlasma: true, WaveStations: true },
    },
  });
  return { wrapper, player };
}

describe('pages/Home — пилюля станции', () => {
  afterEach(() => {
    waveStationId.value = null;
    waveStationName.value = '';
  });

  it('показывается в волне и скрывается при игре избранного или плейлиста', async () => {
    const { wrapper, player } = mountHome('wave');
    await nextTick();
    expect(wrapper.get('.wave-station').text()).toContain('Хиты');
    expect(wrapper.find('.wave-return').exists()).toBe(false);

    player.state = { ...player.state, play_source: 'favorites' };
    await nextTick();
    expect(wrapper.find('.wave-station').exists()).toBe(false);
    expect(wrapper.get('.wave-return').text()).toBe('В волну');

    player.state = { ...player.state, play_source: 'playlist' };
    await nextTick();
    expect(wrapper.find('.wave-station').exists()).toBe(false);

    player.state = { ...player.state, play_source: 'wave' };
    await nextTick();
    expect(wrapper.get('.wave-station').text()).toContain('Хиты');
  });

  it('в офлайне вне волны нет ни пилюли станции, ни кнопки возврата', async () => {
    const { wrapper } = mountHome('favorites');
    useOnlineStore().isOnline = false;
    await nextTick();
    expect(wrapper.find('.wave-station').exists()).toBe(false);
    expect(wrapper.find('.wave-return').exists()).toBe(false);
  });
});
