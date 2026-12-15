import { nextTick } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { waveStationId, waveStationName, waveStationPending, WAVE_STATION_DEFAULT } from '@/api/wave';
import Home from '@/pages/Home/Home.vue';
import { useOnlineStore } from '@/stores/online';
import { usePlayerStore } from '@/player/runtime/store';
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
    waveStationPending.value = null;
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

  it('сброс станции крестиком: сразу спиннер на обложке, откат при ошибке', async () => {
    const { wrapper, player } = mountHome('wave');
    waveStationId.value = 'user:hits';
    waveStationName.value = 'Хиты';
    let resolveSelect!: (ok: boolean) => void;
    const select = vi
      .spyOn(player, 'selectWaveStation')
      .mockImplementation(() => new Promise((ok) => { resolveSelect = ok; }));
    await nextTick();

    await wrapper.get('.wave-station-x').trigger('click');

    expect(select).toHaveBeenCalledWith(WAVE_STATION_DEFAULT);
    // Оптимистично: пилюля сразу «Моя волна», спиннер на обложке крутится.
    expect(waveStationName.value).toBe('Моя волна');
    expect(waveStationPending.value).toBe(WAVE_STATION_DEFAULT);
    expect(wrapper.get('.wave-disc').find('.clip-spinner').exists()).toBe(true);

    resolveSelect(true);
    await flushPromises();
    expect(waveStationPending.value).toBeNull();
    expect(wrapper.get('.wave-disc').find('.clip-spinner').exists()).toBe(false);

    // Ошибка: подпись и выбор откатываются, спиннер гаснет.
    waveStationId.value = 'user:hits';
    waveStationName.value = 'Хиты';
    await nextTick();
    await wrapper.get('.wave-station-x').trigger('click');
    expect(waveStationPending.value).toBe(WAVE_STATION_DEFAULT);
    resolveSelect(false);
    await flushPromises();
    expect(waveStationPending.value).toBeNull();
    expect(waveStationId.value).toBe('user:hits');
    expect(waveStationName.value).toBe('Хиты');
  });

  it('в офлайне вне волны нет ни пилюли станции, ни кнопки возврата', async () => {
    const { wrapper } = mountHome('favorites');
    useOnlineStore().isOnline = false;
    await nextTick();
    expect(wrapper.find('.wave-station').exists()).toBe(false);
    expect(wrapper.find('.wave-return').exists()).toBe(false);
  });
});
