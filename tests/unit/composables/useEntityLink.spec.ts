import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchEntityDetails } from '@/api/details';
import { ApiError } from '@/api/http';
import { useEntityLink } from '@/composables/useEntityLink';
import { useDownloadsStore } from '@/stores/downloads';
import { useToastStore } from '@/stores/toast';
import type { TrackSnapshot } from '@/types';

const push = vi.fn().mockResolvedValue(undefined);

vi.mock('vue-router', () => ({
  useRouter: () => ({ push }),
}));

vi.mock('@/api/details', () => ({
  fetchEntityDetails: vi.fn(),
}));

vi.mock('@/lib/endpoints', () => ({
  resolveUrl: (url?: string | null) => url ?? '',
}));

function track(overrides: Partial<TrackSnapshot> = {}): TrackSnapshot {
  return {
    type: 'track',
    source_type: 'yandex_music',
    source_id: 't1',
    title: 'Трек',
    artists: [{ name: 'Исполнитель', source_id: 'a1' }],
    duration_ms: 180000,
    cover_url: null,
    album: { title: 'Альбом', source_id: 'al1' },
    stream_url: null,
    ...overrides,
  };
}

function payload(type: 'artist' | 'album', id: string) {
  return {
    entity: {
      type,
      source_type: 'yandex_music',
      source_id: id,
      title: id,
      artists: [],
      cover_url: null,
    },
    tracks: { items: [], total: 0, has_more: false },
    albums: { items: [], total: 0, has_more: false },
  };
}

describe('composables/useEntityLink', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    push.mockClear();
    vi.mocked(fetchEntityDetails).mockReset();
  });

  it('проверяет артиста через /details и ведёт на его деталку', async () => {
    vi.mocked(fetchEntityDetails).mockResolvedValue(payload('artist', 'a1') as never);
    const onNavigate = vi.fn();
    const { openArtist } = useEntityLink(onNavigate);

    await openArtist(track());

    expect(fetchEntityDetails).toHaveBeenCalledWith(
      { type: 'artist', source_type: 'yandex_music', source_id: 'a1' },
      { page: 1, limit: 1 },
    );
    expect(onNavigate).toHaveBeenCalledTimes(1);
    expect(push).toHaveBeenCalledWith({ path: '/artist/yandex_music/a1' });
    expect(useToastStore().toast).toBeNull();
  });

  it('неуспешный ответ по артисту тостит «Исполнитель не найден» и не уводит со страницы', async () => {
    vi.mocked(fetchEntityDetails).mockRejectedValue(new ApiError(404, 'not-found', 'Не найдено.'));
    const onNavigate = vi.fn();
    const { openArtist } = useEntityLink(onNavigate);

    await openArtist(track({ source_type: 'upload', artists: [{ name: 'Загрузка', source_id: 'u1' }] }));

    expect(onNavigate).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
    expect(useToastStore().toast).toMatchObject({ title: 'Исполнитель не найден', error: true });
  });

  it('без source_id у артиста тостит сразу, без запроса', async () => {
    const { openArtist } = useEntityLink();

    await openArtist(track({ artists: [{ name: 'Без id' }] }));

    expect(fetchEntityDetails).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
    expect(useToastStore().toast?.title).toBe('Исполнитель не найден');
  });

  it('берёт первого артиста с source_id из соавторов', async () => {
    vi.mocked(fetchEntityDetails).mockResolvedValue(payload('artist', 'a2') as never);
    const { openArtist } = useEntityLink();

    await openArtist(track({ artists: [{ name: 'Без id' }, { name: 'Второй', source_id: 'a2' }] }));

    expect(fetchEntityDetails).toHaveBeenCalledWith(
      expect.objectContaining({ source_id: 'a2' }),
      expect.anything(),
    );
  });

  it('альбом открывается после проверки, при ошибке тостит «Альбом не найден»', async () => {
    vi.mocked(fetchEntityDetails).mockResolvedValueOnce(payload('album', 'al1') as never);
    const { openAlbum } = useEntityLink();

    await openAlbum(track());
    expect(push).toHaveBeenCalledWith({ path: '/album/yandex_music/al1' });

    vi.mocked(fetchEntityDetails).mockRejectedValueOnce(new ApiError(422, 'validation', 'Ошибка'));
    await openAlbum(track({ album: { title: 'Чужой', source_id: 'al2' } }));
    expect(push).toHaveBeenCalledTimes(1);
    expect(useToastStore().toast?.title).toBe('Альбом не найден');

    await openAlbum(track({ album: { title: 'Без id' } }));
    expect(useToastStore().toast?.title).toBe('Альбом не найден');
  });

  it('в офлайне без сети честно пишет про соединение, а скачанный альбом открывает из базы', async () => {
    vi.mocked(fetchEntityDetails).mockRejectedValue(new ApiError(null, 'offline', 'Нет соединения.'));
    const { openArtist, openAlbum } = useEntityLink();

    await openArtist(track());
    expect(useToastStore().toast?.title).toBe('Нет соединения с сервером');
    expect(push).not.toHaveBeenCalled();

    vi.spyOn(useDownloadsStore(), 'savedCollectionOf').mockReturnValue({
      snapshot: payload('album', 'al1').entity as never,
      tracks: [],
      complete: true,
    });
    vi.mocked(fetchEntityDetails).mockClear();
    await openAlbum(track());
    expect(fetchEntityDetails).not.toHaveBeenCalled();
    expect(push).toHaveBeenCalledWith({ path: '/album/yandex_music/al1' });
  });

  it('openTrackAlbum ведёт на альбом с выделенным треком в query', async () => {
    vi.mocked(fetchEntityDetails).mockResolvedValue(payload('album', 'al1') as never);
    const onNavigate = vi.fn();
    const { openTrackAlbum } = useEntityLink(onNavigate);

    await openTrackAlbum(track());

    expect(push).toHaveBeenCalledWith({
      path: '/album/yandex_music/al1',
      query: { track: 't1' },
    });
    expect(onNavigate).toHaveBeenCalledTimes(1);

    await openTrackAlbum(track({ type: 'video' } as never));
    expect(push).toHaveBeenCalledTimes(1);
  });
});
