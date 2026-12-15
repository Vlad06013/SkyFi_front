import { computed, defineComponent, onBeforeUnmount, ref, watch, type PropType } from 'vue';
import { removeFavorite } from '@/api/favorites';
import { isOfflineError } from '@/api/http';
import { fetchSimilarTracks } from '@/api/tracks';
import CoverSlot from '@/components/CoverSlot/CoverSlot.vue';
import SourceBadge from '@/components/SourceBadge/SourceBadge.vue';
import { toggleSnapshotLike } from '@/composables/useSnapshotLike';
import { artistsLine, coverVar, trackCover } from '@/lib/cover';
import { PLAY_SOURCE_SINGLE } from '@/lib/play-sources';
import { useFavoritesStore } from '@/stores/favorites';
import { useOnlineStore } from '@/stores/online';
import { playOrToggle } from '@/player/adapters/ui';
import { usePlayerStore } from '@/player/runtime/store';
import { useToastStore } from '@/stores/toast';
import type { SnapshotSource, TrackSnapshot, WithFavorite } from '@/types';

export default defineComponent({
  name: 'SimilarTracks',
  components: { CoverSlot, SourceBadge },
  props: {
    track: { type: Object as PropType<TrackSnapshot | null>, default: null },
    sourceType: { type: String as PropType<SnapshotSource>, required: true },
    trackId: { type: String, required: true },
  },
  setup(props) {
    const player = usePlayerStore();
    const online = useOnlineStore();
    const favorites = useFavoritesStore();
    const toast = useToastStore();
    const items = ref<Array<WithFavorite<TrackSnapshot>>>([]);
    const loading = ref(false);
    const likeBusy = ref(false);
    let request = 0;
    let abort: AbortController | null = null;
    let loadedKey = '';

    const enabled = computed(
      () => props.sourceType === 'yandex_music' && Boolean(props.trackId) && online.isOnline !== false,
    );

    async function load() {
      const seed = props.track;
      if (!enabled.value || !seed || seed.type !== 'track' || seed.source_id !== props.trackId) return;
      const key = `${props.sourceType}:${props.trackId}`;
      if (key === loadedKey) return;
      loadedKey = key;
      const mine = ++request;
      abort?.abort();
      items.value = [];
      const controller = new AbortController();
      abort = controller;
      loading.value = true;
      try {
        const payload = await fetchSimilarTracks(seed, controller.signal);
        if (mine !== request) return;
        const seen = new Set<string>();
        items.value = (payload?.tracks ?? []).filter((item) => {
          if (item?.type !== 'track' || !item.source_id) return false;
          const id = `${item.source_type}:${item.source_id}`;
          if (seen.has(id)) return false;
          seen.add(id);
          return true;
        });
      } catch {
        // 422 (не Яндекс / не подключён), сеть или пустая выдача — блок просто скрыт.
        if (mine === request) items.value = [];
      } finally {
        if (mine === request) loading.value = false;
      }
    }

    watch(
      () => [enabled.value, props.trackId, props.track?.source_id] as const,
      (_next, prev) => {
        if (!enabled.value || (prev && prev[1] !== props.trackId)) {
          loadedKey = '';
          items.value = [];
        }
        void load();
      },
      { immediate: true },
    );

    function isPlaying(item: TrackSnapshot) {
      const snap = player.current;
      return (
        player.isPlaying &&
        snap?.type === 'track' &&
        snap.source_type === item.source_type &&
        snap.source_id === item.source_id
      );
    }

    function play(item: TrackSnapshot) {
      void playOrToggle(item, PLAY_SOURCE_SINGLE, { contextItems: items.value });
    }

    function isLiked(item: WithFavorite<TrackSnapshot>) {
      // Пока полный список избранного не поднят, опираемся и на is_favorite выдачи.
      if (favorites.loaded) return favorites.has(item);
      return favorites.has(item) || Boolean(item.is_favorite);
    }

    async function toggleLike(item: WithFavorite<TrackSnapshot>) {
      if (likeBusy.value) return;
      if (!isLiked(item) || online.isOnline === false) {
        toggleSnapshotLike(item);
        return;
      }
      likeBusy.value = true;
      try {
        // Сервер прислал is_favorite=true, но в локальном списке трека ещё нет — снимаем напрямую.
        if (favorites.has(item)) await favorites.remove(item);
        else await removeFavorite(item);
        item.is_favorite = false;
        toast.show(item.title, 'убрано из избранного');
      } catch (error) {
        if (!isOfflineError(error)) {
          toast.show(error instanceof Error ? error.message : 'Не удалось обновить избранное', '', true);
        }
      } finally {
        likeBusy.value = false;
      }
    }

    onBeforeUnmount(() => {
      request += 1;
      abort?.abort();
    });

    return { items, loading, artistsLine, coverVar, trackCover, isPlaying, play, isLiked, toggleLike };
  },
});
