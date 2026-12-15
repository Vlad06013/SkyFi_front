import { computed, defineComponent, onBeforeUnmount, ref, watch, type PropType } from 'vue';
import AppConfirm from '@/components/AppConfirm/AppConfirm.vue';
import AppSheet from '@/components/AppSheet/AppSheet.vue';
import SnapshotRow from '@/components/SnapshotRow/SnapshotRow.vue';
import { fetchSearchV2 } from '@/api/search';
import { bindVideo } from '@/api/videos';
import { isOfflineError } from '@/api/http';
import { artistsLine, trackCover } from '@/lib/cover';
import { fold } from '@/lib/download-search';
import { resolveUrl } from '@/lib/endpoints';
import { useFavoritesStore } from '@/stores/favorites';
import { usePlayerStore } from '@/player/runtime/store';
import { useToastStore } from '@/stores/toast';
import type { MenuEntity } from '@/lib/media-menu';
import type { TrackSnapshot, VideoSnapshot } from '@/types';

const PAGE = 30;
const SEARCH_MIN = 2;

const resources = [
  { id: 'youtube' as const, label: 'YouTube' },
  { id: 'dzen' as const, label: 'Дзен' },
];

function sideLabel(artist: string, title: string) {
  const who = artist.trim();
  const name = title.trim();
  if (!who || who === name) return name;
  return `${who} ${name}`;
}

/** Текст подтверждения: «Привязать видео (исполнитель название) к треку (…)». */
export function bindConfirmText(
  video: { artist: string; title: string },
  track: { artist: string; title: string },
) {
  return `Привязать видео (${sideLabel(video.artist, video.title)}) к треку (${sideLabel(track.artist, track.title)})`;
}

export default defineComponent({
  name: 'BindPicker',
  components: { AppConfirm, AppSheet, SnapshotRow },
  props: {
    mode: { type: String as PropType<'bind-track' | 'bind-video' | null>, default: null },
    entity: { type: Object as PropType<MenuEntity>, required: true },
  },
  emits: ['close'],
  setup(props, { emit }) {
    const favorites = useFavoritesStore();
    const player = usePlayerStore();
    const toast = useToastStore();

    const query = ref('');
    /** Фильтр «Моё» применяется только по кнопке, не по мере ввода. */
    const appliedQuery = ref('');
    const focused = ref(false);
    const shown = ref(PAGE);
    const resource = ref<(typeof resources)[number]['id']>('youtube');
    const videos = ref<VideoSnapshot[]>([]);
    const page = ref(1);
    const hasMore = ref(false);
    const loading = ref(false);
    const loadingMore = ref(false);
    const error = ref<string | null>(null);
    const searched = ref(false);
    const pending = ref<{ track: TrackSnapshot; video: VideoSnapshot } | null>(null);
    const sending = ref(false);

    let generation = 0;
    let searchAbort: AbortController | null = null;

    const title = computed(() => (props.mode === 'bind-track' ? 'Моё' : props.mode === 'bind-video' ? 'Привязать видео' : ''));

    const needle = computed(() => fold(appliedQuery.value));
    const filteredTracks = computed(() => {
      const q = needle.value;
      const tracks = favorites.tracks;
      if (!q) return tracks;
      return tracks.filter((track) =>
        [track.title, track.album?.title, ...track.artists.map((artist) => artist.name)].some(
          (part) => part && fold(part).includes(q),
        ),
      );
    });
    const visibleTracks = computed(() => filteredTracks.value.slice(0, shown.value));

    const confirmText = computed(() => {
      const pair = pending.value;
      if (!pair) return null;
      return bindConfirmText(
        { artist: artistsLine(pair.video.artists), title: pair.video.title },
        { artist: artistsLine(pair.track.artists), title: pair.track.title },
      );
    });

    function seedQuery() {
      return sideLabel(props.entity.artist, props.entity.title);
    }

    function resetSearch() {
      searchAbort?.abort();
      searchAbort = null;
      generation += 1;
      videos.value = [];
      page.value = 1;
      hasMore.value = false;
      loading.value = false;
      loadingMore.value = false;
      error.value = null;
      searched.value = false;
    }

    watch(
      () => props.mode,
      (mode) => {
        query.value = mode ? seedQuery() : '';
        appliedQuery.value = '';
        focused.value = false;
        shown.value = PAGE;
        resource.value = 'youtube';
        pending.value = null;
        sending.value = false;
        resetSearch();
      },
    );

    function abortSearch() {
      searchAbort?.abort();
      searchAbort = null;
    }

    async function search(nextPage: number) {
      abortSearch();
      const controller = new AbortController();
      searchAbort = controller;
      const gen = ++generation;
      error.value = null;
      if (nextPage === 1) {
        videos.value = [];
        loading.value = true;
        hasMore.value = false;
        searched.value = false;
      } else {
        loadingMore.value = true;
      }
      try {
        const payload = await fetchSearchV2(
          {
            q: query.value.trim(),
            resource: resource.value,
            type: 'video',
            section: 'videos',
            limit: 20,
            page: nextPage,
          },
          controller.signal,
        );
        if (gen !== generation || controller.signal.aborted) return;
        const incoming = payload.sections.videos?.items ?? [];
        videos.value = nextPage === 1 ? incoming : [...videos.value, ...incoming];
        page.value = nextPage;
        hasMore.value = incoming.length > 0 && (payload.sections.videos?.has_more ?? false);
        searched.value = true;
      } catch (cause) {
        if (gen !== generation || controller.signal.aborted) return;
        if (!isOfflineError(cause)) {
          error.value = cause instanceof Error ? cause.message : 'Не удалось выполнить поиск.';
        }
      } finally {
        if (gen === generation) {
          loading.value = false;
          loadingMore.value = false;
        }
      }
    }

    function runSearch() {
      if (props.mode === 'bind-track') {
        appliedQuery.value = query.value;
        shown.value = PAGE;
        return;
      }
      if (props.mode !== 'bind-video') return;
      const q = query.value.trim();
      if (q.length < SEARCH_MIN) {
        resetSearch();
        return;
      }
      void search(1);
    }

    function clearQuery() {
      query.value = '';
      appliedQuery.value = '';
      shown.value = PAGE;
      resetSearch();
    }

    function selectResource(id: (typeof resources)[number]['id']) {
      if (resource.value === id) return;
      resource.value = id;
      resetSearch();
    }

    function loadMore() {
      if (!hasMore.value || loading.value || loadingMore.value) return;
      void search(page.value + 1);
    }

    function retry() {
      void search(page.value || 1);
    }

    function videoOfMenu(): VideoSnapshot | null {
      const snapshot = props.entity.snapshot;
      return snapshot?.type === 'video' ? snapshot : null;
    }

    function trackOfMenu(): TrackSnapshot | null {
      const snapshot = props.entity.snapshot;
      return snapshot?.type === 'track' ? snapshot : null;
    }

    function askTrack(track: TrackSnapshot) {
      const video = videoOfMenu();
      if (!video) return;
      pending.value = { track, video };
    }

    function askVideo(video: VideoSnapshot) {
      const track = trackOfMenu();
      if (!track) return;
      pending.value = { track, video };
    }

    function onSheetClose() {
      if (pending.value) {
        pending.value = null;
        return;
      }
      emit('close');
    }

    async function submit() {
      const pair = pending.value;
      if (!pair || sending.value) return;
      sending.value = true;
      try {
        await bindVideo(pair.track, pair.video);
        player.noteVideoBound(pair.track);
        toast.show(pair.video.title, 'привязано к треку');
        pending.value = null;
        emit('close');
      } catch (cause) {
        if (!isOfflineError(cause)) {
          toast.show(cause instanceof Error ? cause.message : 'Не удалось привязать видео', '', true);
        }
      } finally {
        sending.value = false;
      }
    }

    onBeforeUnmount(() => {
      searchAbort?.abort();
    });

    return {
      emit,
      PAGE,
      resources,
      title,
      query,
      appliedQuery,
      focused,
      shown,
      resource,
      videos,
      hasMore,
      loading,
      loadingMore,
      error,
      searched,
      pending,
      sending,
      filteredTracks,
      visibleTracks,
      confirmText,
      artistsLine,
      trackCover,
      resolveUrl,
      runSearch,
      clearQuery,
      selectResource,
      loadMore,
      retry,
      askTrack,
      askVideo,
      onSheetClose,
      submit,
    };
  },
});
