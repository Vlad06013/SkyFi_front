import { computed, ref } from 'vue';
import { storeToRefs } from 'pinia';
import { trackClipLine, videoClipLine } from '@/lib/clip-caption';
import { toggleSnapshotLike, useSnapshotLike } from '@/composables/useSnapshotLike';
import { useFavoritesStore } from '@/stores/favorites';
import { usePlayerStore } from '@/player/runtime/store';

const rowPx = 38.2;
const chromePx = 18;

/**
 * Клип, подменивший аудио трека: в стейте остаётся трек, а звучит
 * видеоснапшот резолва. Чистое видео из поиска сюда не попадает —
 * у него нет отдельного трека.
 */
export function useResolvedClip() {
  const player = usePlayerStore();
  const { current, clipPlaybackVideo } = storeToRefs(player);
  const favorites = useFavoritesStore();
  const direct = useSnapshotLike(() => player.current);

  const pair = computed(() => {
    const track = current.value;
    const video = clipPlaybackVideo.value;
    if (!track || track.type !== 'track' || !video) return null;
    return { track, video };
  });

  const trackLine = computed(() => (pair.value ? trackClipLine(pair.value.track) : ''));
  const videoLine = computed(() => (pair.value ? videoClipLine(pair.value.video) : ''));
  const trackLiked = computed(() => (pair.value ? favorites.has(pair.value.track) : false));
  const videoLiked = computed(() => (pair.value ? favorites.has(pair.value.video) : false));
  const liked = computed(() => (pair.value ? trackLiked.value || videoLiked.value : direct.liked.value));

  const likeMenu = ref<{ top: number; right: number } | null>(null);

  function onHeart(event: MouseEvent) {
    if (!pair.value) {
      direct.toggleLike();
      return;
    }
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    const height = Math.ceil(2 * rowPx) + chromePx;
    const spaceBelow = window.innerHeight - rect.bottom - 12;
    const top =
      spaceBelow < height && rect.top > height
        ? Math.max(12, rect.top - height - 4)
        : Math.min(rect.bottom + 4, window.innerHeight - height - 12);
    likeMenu.value = { top, right: Math.max(12, window.innerWidth - rect.right) };
  }

  function closeLikeMenu() {
    likeMenu.value = null;
  }

  function likeSide(side: 'track' | 'video') {
    const snapshot = side === 'track' ? pair.value?.track : pair.value?.video;
    likeMenu.value = null;
    if (snapshot) toggleSnapshotLike(snapshot);
  }

  return {
    pair,
    trackLine,
    videoLine,
    trackLiked,
    videoLiked,
    liked,
    likeMenu,
    onHeart,
    closeLikeMenu,
    likeSide,
  };
}
