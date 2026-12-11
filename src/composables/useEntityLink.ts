import { ref } from 'vue';
import { useRouter } from 'vue-router';
import { fetchEntityDetails, type DetailsEntityType } from '@/api/details';
import { isOfflineError } from '@/api/http';
import { useDownloadsStore } from '@/stores/downloads';
import { useToastStore } from '@/stores/toast';
import type { AnySnapshot, SnapshotSource } from '@/types';

const entityPaths: Record<DetailsEntityType, string> = {
  artist: '/artist',
  album: '/album',
  playlist: '/playlist',
};

/**
 * Переход на деталку артиста/альбома из плеера. Сначала лёгкая проверка
 * /details: у загрузок, SkyFi и видео сущности на бэке может не быть —
 * тогда остаёмся в плеере и тостим «не найден», а не открываем страницу
 * с ошибкой. Целиком скачанный альбом открывается из локальной базы.
 */
export function useEntityLink(onNavigate?: () => void) {
  const router = useRouter();
  const toast = useToastStore();
  const downloads = useDownloadsStore();
  const pending = ref(false);

  async function openEntity(
    type: DetailsEntityType,
    sourceType: SnapshotSource | undefined,
    sourceId: string | undefined,
    notFoundTitle: string,
    highlightTrackId?: string,
  ) {
    if (pending.value) return;
    if (!sourceType || !sourceId) {
      toast.show(notFoundTitle, '', true);
      return;
    }
    const target = {
      path: `${entityPaths[type]}/${sourceType}/${sourceId}`,
      ...(highlightTrackId ? { query: { track: highlightTrackId } } : {}),
    };
    if (type === 'album' && downloads.savedCollectionOf('album', sourceType, sourceId)?.complete) {
      onNavigate?.();
      await router.push(target);
      return;
    }
    pending.value = true;
    try {
      const payload = await fetchEntityDetails({ type, source_type: sourceType, source_id: sourceId }, { page: 1, limit: 1 });
      if (!payload?.entity) throw new Error('empty entity');
      onNavigate?.();
      await router.push(target);
    } catch (cause) {
      if (isOfflineError(cause)) toast.show('Нет соединения с сервером', '', true);
      else toast.show(notFoundTitle, '', true);
    } finally {
      pending.value = false;
    }
  }

  function openArtist(snapshot: AnySnapshot | null | undefined) {
    if (!snapshot) return Promise.resolve();
    const artist = snapshot.artists?.find((item) => item.source_id) ?? snapshot.artists?.[0];
    return openEntity('artist', snapshot.source_type, artist?.source_id, 'Исполнитель не найден');
  }

  function openAlbum(snapshot: AnySnapshot | null | undefined) {
    if (!snapshot || snapshot.type !== 'track') return Promise.resolve();
    return openEntity('album', snapshot.source_type, snapshot.album?.source_id, 'Альбом не найден');
  }

  function openTrackAlbum(snapshot: AnySnapshot | null | undefined) {
    if (!snapshot || snapshot.type !== 'track') return Promise.resolve();
    return openEntity('album', snapshot.source_type, snapshot.album?.source_id, 'Альбом не найден', snapshot.source_id);
  }

  return { entityLinkPending: pending, openArtist, openAlbum, openTrackAlbum };
}
