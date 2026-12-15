import { nextTick } from 'vue';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchEntityDetails } from '@/api/details';
import NowPlaying from '@/components/NowPlaying/NowPlaying.vue';
import { usePlayerStore } from '@/player/runtime/store';
import { useToastStore } from '@/stores/toast';
import type { TrackSnapshot } from '@/types';

const routerPush = vi.fn().mockResolvedValue(undefined);

vi.mock('vue-router', async () => {
  const actual = await vi.importActual<typeof import('vue-router')>('vue-router');
  return {
    ...actual,
    useRoute: () => ({ name: 'home', path: '/home' }),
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

function mountExpanded() {
  const pinia = createPinia();
  setActivePinia(pinia);
  const player = usePlayerStore();
  player.state = { ...player.state, current_snapshot: track(), is_playing: false };
  player.expanded = true;
  const wrapper = mount(NowPlaying, {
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
  });
  return { wrapper, player };
}

function detailsPayload(type: 'artist' | 'album', id: string) {
  return {
    entity: { type, source_type: 'yandex_music', source_id: id, title: id, artists: [], cover_url: null },
    tracks: { items: [], total: 0, has_more: false },
    albums: { items: [], total: 0, has_more: false },
  };
}

describe('components/NowPlaying — ссылки на артиста и альбом', () => {
  beforeEach(() => {
    routerPush.mockClear();
    vi.mocked(fetchEntityDetails).mockReset();
  });

  it('исполнитель и альбом кликабельны, при переходе развёртка сворачивается', async () => {
    vi.mocked(fetchEntityDetails)
      .mockResolvedValueOnce(detailsPayload('artist', 'a1') as never)
      .mockResolvedValueOnce(detailsPayload('album', 'al1') as never);
    const { wrapper, player } = mountExpanded();
    await nextTick();

    const links = wrapper.findAll('.now-footer .p-entity-link');
    expect(links.map((link) => link.text())).toEqual(['Кино', 'Группа крови']);

    await links[0].trigger('click');
    await vi.waitFor(() => expect(routerPush).toHaveBeenCalledWith({ path: '/artist/yandex_music/a1' }));
    expect(player.expanded).toBe(false);

    player.expanded = true;
    await nextTick();
    await wrapper.findAll('.now-footer .p-entity-link')[1].trigger('click');
    await vi.waitFor(() => expect(routerPush).toHaveBeenCalledWith({ path: '/album/yandex_music/al1' }));
    expect(player.expanded).toBe(false);
    wrapper.unmount();
  });

  it('клик по названию трека ведёт на альбом с ?track= и сворачивает развёртку', async () => {
    vi.mocked(fetchEntityDetails).mockResolvedValue(detailsPayload('album', 'al1') as never);
    const { wrapper, player } = mountExpanded();
    await nextTick();

    await wrapper.get('.now-footer .p-track-link').trigger('click');
    await vi.waitFor(() =>
      expect(routerPush).toHaveBeenCalledWith({
        path: '/album/yandex_music/al1',
        query: { track: 't1' },
      }),
    );
    expect(player.expanded).toBe(false);
    wrapper.unmount();
  });

  it('при ошибке сервера развёртка остаётся открытой и показывает тост', async () => {
    vi.mocked(fetchEntityDetails).mockRejectedValue(new Error('422'));
    const { wrapper, player } = mountExpanded();
    await nextTick();

    const links = wrapper.findAll('.now-footer .p-entity-link');
    await links[0].trigger('click');
    await vi.waitFor(() => expect(useToastStore().toast?.title).toBe('Исполнитель не найден'));
    expect(player.expanded).toBe(true);

    await links[1].trigger('click');
    await vi.waitFor(() => expect(useToastStore().toast?.title).toBe('Альбом не найден'));
    expect(player.expanded).toBe(true);
    expect(routerPush).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it('без альбома ссылка альбома не рисуется', async () => {
    const { wrapper, player } = mountExpanded();
    player.state = { ...player.state, current_snapshot: { ...track(), album: null } };
    await nextTick();

    const links = wrapper.findAll('.now-footer .p-entity-link');
    expect(links.map((link) => link.text())).toEqual(['Кино']);
    expect(wrapper.get('.now-footer .p-artist').text()).toBe('Кино');
    wrapper.unmount();
  });
});
