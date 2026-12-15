import { nextTick } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { addFavorite, removeFavorite } from '@/api/favorites';
import { ApiError } from '@/api/http';
import { fetchSimilarTracks } from '@/api/tracks';
import SimilarTracks from '@/components/SimilarTracks/SimilarTracks.vue';
import { PLAY_SOURCE_SINGLE } from '@/lib/play-sources';
import { usePlayerStore } from '@/player/runtime/store';
import { useToastStore } from '@/stores/toast';
import type { TrackSnapshot, WithFavorite } from '@/types';

vi.mock('@/api/tracks', () => ({
  fetchSimilarTracks: vi.fn(),
}));

vi.mock('@/api/favorites', () => ({
  fetchFavorites: vi.fn(),
  addFavorite: vi.fn().mockResolvedValue({ message: 'ok', is_favorite: true }),
  removeFavorite: vi.fn().mockResolvedValue({ message: 'ok' }),
  moveFavorite: vi.fn(),
}));

function track(id: string, isFavorite = false): WithFavorite<TrackSnapshot> {
  return {
    type: 'track',
    source_type: 'yandex_music',
    source_id: id,
    title: `Трек ${id}`,
    artists: [{ name: 'Исполнитель' }],
    duration_ms: 180000,
    cover_url: null,
    album: null,
    stream_url: null,
    is_favorite: isFavorite,
  };
}

describe('components/SimilarTracks', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.mocked(fetchSimilarTracks).mockReset();
  });

  it('рисует «Похожие треки», убирает дубли и по тапу играет трек без повторного запроса', async () => {
    vi.mocked(fetchSimilarTracks).mockResolvedValue({ tracks: [track('s1'), track('s1'), track('s2')] });
    const player = usePlayerStore();
    player.state = { ...player.state, current_snapshot: track('t1'), is_playing: true };
    const play = vi.spyOn(player, 'playOrToggle').mockResolvedValue(undefined);
    const wrapper = mount(SimilarTracks, {
      props: { track: track('t1'), sourceType: 'yandex_music', trackId: 't1' },
    });
    await nextTick();
    await vi.waitFor(() => expect(wrapper.findAll('.similar-item')).toHaveLength(2));

    expect(wrapper.get('.similar-title').text()).toBe('Похожие треки');
    expect(fetchSimilarTracks).toHaveBeenCalledTimes(1);

    await wrapper.findAll('.similar-item')[1].trigger('click');
    expect(play).toHaveBeenCalledWith(track('s2'), PLAY_SOURCE_SINGLE, {
      contextItems: [track('s1'), track('s2')],
    });

    player.state = { ...player.state, current_snapshot: track('s2') };
    await nextTick();
    expect(fetchSimilarTracks).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });

  it('не запрашивает для других источников и молча скрывается при 422 или пустой выдаче', async () => {
    const upload = mount(SimilarTracks, {
      props: { track: track('t1'), sourceType: 'upload', trackId: 't1' },
    });
    await nextTick();
    expect(fetchSimilarTracks).not.toHaveBeenCalled();
    expect(upload.find('.similar').exists()).toBe(false);
    upload.unmount();

    vi.mocked(fetchSimilarTracks).mockRejectedValue(new ApiError(422, 'validation', 'Яндекс не подключён'));
    const failed = mount(SimilarTracks, {
      props: { track: track('t1'), sourceType: 'yandex_music', trackId: 't1' },
    });
    await vi.waitFor(() => expect(fetchSimilarTracks).toHaveBeenCalledTimes(1));
    await nextTick();
    expect(failed.find('.similar').exists()).toBe(false);
    expect(useToastStore().toast).toBeNull();
    failed.unmount();

    vi.mocked(fetchSimilarTracks).mockResolvedValue({ tracks: [] });
    const empty = mount(SimilarTracks, {
      props: { track: track('t1'), sourceType: 'yandex_music', trackId: 't1' },
    });
    await vi.waitFor(() => expect(fetchSimilarTracks).toHaveBeenCalledTimes(2));
    await nextTick();
    expect(empty.find('.similar').exists()).toBe(false);
    empty.unmount();
  });

  it('сердечки отражают is_favorite и переключают лайк без запуска трека', async () => {
    vi.mocked(fetchSimilarTracks).mockResolvedValue({ tracks: [track('s1', true), track('s2', false)] });
    const player = usePlayerStore();
    player.state = { ...player.state, current_snapshot: track('t1'), is_playing: true };
    const play = vi.spyOn(player, 'playOrToggle').mockResolvedValue(undefined);
    const wrapper = mount(SimilarTracks, {
      props: { track: track('t1'), sourceType: 'yandex_music', trackId: 't1' },
    });
    await vi.waitFor(() => expect(wrapper.findAll('.similar-like')).toHaveLength(2));

    const hearts = wrapper.findAll('.similar-like');
    expect(hearts[0].classes()).toContain('liked');
    expect(hearts[1].classes()).not.toContain('liked');

    // У s1 сервер прислал is_favorite=true: тап снимает лайк напрямую, трек не играет.
    await hearts[0].trigger('click');
    await flushPromises();
    expect(removeFavorite).toHaveBeenCalledWith(expect.objectContaining({ source_id: 's1' }));
    expect(play).not.toHaveBeenCalled();
    expect(wrapper.findAll('.similar-like')[0].classes()).not.toContain('liked');
    expect(useToastStore().toast?.who).toBe('убрано из избранного');

    // У s2 лайка не было: тап добавляет в избранное через стор.
    await wrapper.findAll('.similar-like')[1].trigger('click');
    await flushPromises();
    expect(addFavorite).toHaveBeenCalledWith(expect.objectContaining({ source_id: 's2' }));
    expect(play).not.toHaveBeenCalled();
    expect(wrapper.findAll('.similar-like')[1].classes()).toContain('liked');
    expect(useToastStore().toast?.who).toBe('добавлено в избранное');
    wrapper.unmount();
  });
});
