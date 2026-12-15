import { computed, defineComponent, nextTick, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { storeToRefs } from 'pinia';
import AppBar from '@/components/AppBar/AppBar.vue';
import MediaOverlays from '@/components/MediaOverlays/MediaOverlays.vue';
import CoverSlot from '@/components/CoverSlot/CoverSlot.vue';
import SimilarTracks from '@/components/SimilarTracks/SimilarTracks.vue';
import SnapshotRow from '@/components/SnapshotRow/SnapshotRow.vue';
import SourceBadge from '@/components/SourceBadge/SourceBadge.vue';
import { useMediaMenu } from '@/composables/useMediaMenu';
import { useEntityDetails } from '@/composables/useEntityDetails';
import { coverVar, artistsLine, snapshotCover, trackCover } from '@/lib/cover';
import { PLAY_SOURCE_ALBUM } from '@/lib/play-sources';
import { playOrToggle, playSnapshot } from '@/player/adapters/ui';
import { usePlayerStore } from '@/player/runtime/store';
import { useFavoritesStore } from '@/stores/favorites';
import type { AlbumSnapshot, SnapshotSource, TrackSnapshot } from '@/types';

export default defineComponent({
  name: 'AlbumPage',
  components: { AppBar, CoverSlot, MediaOverlays, SimilarTracks, SnapshotRow, SourceBadge },
  setup() {
    const route = useRoute();
    const player = usePlayerStore();
    const { current } = storeToRefs(player);
    const favorites = useFavoritesStore();
    const { entity, tracks, hasMore, loading, loadingMore, error, retry, loadMore, sentinel } =
      useEntityDetails('album');
    const album = computed(() => entity.value as AlbumSnapshot | null);

    const { open, items, top, right, sheet, entity: menuEntity, openSnapshotMenu, closeMenu, run } =
      useMediaMenu();

    /** Трек, с названия которого пришли в альбом: подсвечиваем и строим по нему «Похожие треки». */
    const highlightTrackId = computed(() => String(route.query.track ?? ''));
    const sourceType = computed(() => String(route.params.source ?? '') as SnapshotSource);
    const seedTrack = computed<TrackSnapshot | null>(() => {
      const id = highlightTrackId.value;
      if (!id) return null;
      const snap = current.value;
      if (snap?.type === 'track' && snap.source_id === id && snap.source_type === sourceType.value) return snap;
      return tracks.value.find((track) => track.source_id === id && track.source_type === sourceType.value) ?? null;
    });

    const rootEl = ref<HTMLElement | null>(null);
    let scrolledFor = '';
    watch([highlightTrackId, loading], async () => {
      const id = highlightTrackId.value;
      if (!id || loading.value || scrolledFor === id) return;
      await nextTick();
      const row = rootEl.value?.querySelector('.track-row.is-highlighted');
      if (!(row instanceof HTMLElement)) return;
      scrolledFor = id;
      row.scrollIntoView({ block: 'center', behavior: 'smooth' });
    });

    function playAll() {
      const first = tracks.value[0];
      if (first) void playSnapshot(first, PLAY_SOURCE_ALBUM, { contextItems: tracks.value });
    }

    function isPlaying(track: { source_id: string }) {
      return current.value?.type === 'track' && current.value.source_id === track.source_id;
    }

    return {
      album,
      tracks,
      playSourceAlbum: PLAY_SOURCE_ALBUM,
      hasMore,
      loading,
      loadingMore,
      error,
      retry,
      loadMore,
      sentinel,
      favorites,
      playOrToggle,
      playAll,
      isPlaying,
      highlightTrackId,
      seedTrack,
      rootEl,
      coverVar,
      artistsLine,
      snapshotCover,
      trackCover,
      openSnapshotMenu,
      open,
      items,
      top,
      right,
      sheet,
      entity: menuEntity,
      closeMenu,
      run,
    };
  },
});
