import { computed } from 'vue';
import { isOfflineError } from '@/api/http';
import { useFavoritesStore } from '@/stores/favorites';
import { useToastStore } from '@/stores/toast';
import type { AnySnapshot } from '@/types';

export function toggleSnapshotLike(snapshot: AnySnapshot | null | undefined) {
  if (!snapshot) return;
  const favorites = useFavoritesStore();
  const toast = useToastStore();
  void favorites
    .toggle(snapshot)
    .then((added) => {
      // null — действие подавлено (новый лайк в офлайне): тихо.
      if (added === null) return;
      toast.show(snapshot.title, added ? 'добавлено в избранное' : 'убрано из избранного');
    })
    .catch((error: unknown) => {
      if (isOfflineError(error)) return;
      toast.show(error instanceof Error ? error.message : 'Не удалось обновить избранное', '', true);
    });
}

export function useSnapshotLike(source: () => AnySnapshot | null | undefined) {
  const favorites = useFavoritesStore();
  const liked = computed(() => favorites.has(source()));

  function toggleLike() {
    toggleSnapshotLike(source());
  }

  return { liked, toggleLike };
}
