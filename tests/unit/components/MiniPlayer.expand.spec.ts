import { nextTick } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchEntityDetails } from '@/api/details';
import MiniPlayer from '@/components/MiniPlayer/MiniPlayer.vue';
import NowPlaying from '@/components/NowPlaying/NowPlaying.vue';
import { usePlayerStore } from '@/player/runtime/store';
import type { TrackSnapshot } from '@/types';

const routerPush = vi.fn().mockResolvedValue(undefined);

vi.mock('vue-router', async () => {
  const actual = await vi.importActual<typeof import('vue-router')>('vue-router');
  return {
    ...actual,
    useRoute: () => ({ name: 'library', path: '/library', params: {}, query: {} }),
    useRouter: () => ({ push: routerPush }),
  };
});

vi.mock('@/api/details', () => ({
  fetchEntityDetails: vi.fn(),
}));

function track(): TrackSnapshot {
  return {
    type: 'track',
    source_type: 'yandex_music',
    source_id: 't1',
    title: 'Кукушка',
    artists: [{ name: 'Кино', source_id: 'a1' }],
    duration_ms: 200000,
    cover_url: null,
    album: { title: 'Группа крови', source_id: 'al1' },
    stream_url: null,
  };
}

function pointer(type: string, x = 100): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperties(event, {
    clientX: { value: x },
    clientY: { value: 100 },
    pointerId: { value: 1 },
    pointerType: { value: 'touch' },
    button: { value: 0 },
  });
  return event;
}

describe('MiniPlayer + NowPlaying — разделение кликов', () => {
  beforeEach(() => {
    routerPush.mockClear();
    vi.mocked(fetchEntityDetails).mockReset();
    vi.mocked(fetchEntityDetails).mockResolvedValue({
      entity: { type: 'album', source_type: 'yandex_music', source_id: 'al1', title: 'A', artists: [], cover_url: null, year: null, track_count: 1 },
      tracks: { items: [], total: 0, has_more: false },
      albums: { items: [], total: 0, has_more: false },
    });
  });

  it('тап по бару открывает развёртку, а его хвостовой click не жмёт название трека в развёртке', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const player = usePlayerStore();
    player.state = { ...player.state, current_snapshot: track(), is_playing: false };

    const wrapper = mount(
      {
        components: { MiniPlayer, NowPlaying },
        template: '<div><MiniPlayer /><NowPlaying /></div>',
      },
      {
        attachTo: document.body,
        global: {
          plugins: [pinia],
          stubs: {
            ClipLikeMenu: true,
            ClipSpinner: true,
            ClipStrip: true,
            MediaOverlays: true,
            SeekBar: true,
            SnapshotRow: true,
          },
        },
      },
    );
    await nextTick();

    const trackEl = wrapper.get('.mp-track').element;
    Object.assign(trackEl, {
      setPointerCapture: () => undefined,
      releasePointerCapture: () => undefined,
      hasPointerCapture: () => false,
    });

    // Тап по обложке мини-плеера → открывается развёртка.
    wrapper.get('.mp-pane:nth-child(2) .thumb').element.dispatchEvent(pointer('pointerdown'));
    window.dispatchEvent(pointer('pointerup'));
    await flushPromises();
    expect(player.expanded).toBe(true);

    // Хвостовой click того же жеста приходит уже в открытую развёртку.
    await wrapper.get('.now-footer .p-track-link').trigger('click');
    await flushPromises();
    expect(fetchEntityDetails).not.toHaveBeenCalled();
    expect(routerPush).not.toHaveBeenCalled();
    expect(player.expanded).toBe(true);

    // Осознанный следующий тап по названию в развёртке работает как обычно.
    await wrapper.get('.now-footer .p-track-link').trigger('pointerdown');
    await wrapper.get('.now-footer .p-track-link').trigger('click');
    await vi.waitFor(() =>
      expect(routerPush).toHaveBeenCalledWith({
        path: '/album/yandex_music/al1',
        query: { track: 't1' },
      }),
    );
    wrapper.unmount();
  });
});
