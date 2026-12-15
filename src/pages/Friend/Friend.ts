import { computed, defineComponent, ref, watch } from 'vue';
import { usePageRefresh } from '@/composables/usePageRefresh';
import { useRoute, useRouter } from 'vue-router';
import { storeToRefs } from 'pinia';
import { isOfflineError } from '@/api/http';
import AppBar from '@/components/AppBar/AppBar.vue';
import AppConfirm from '@/components/AppConfirm/AppConfirm.vue';
import MediaOverlays from '@/components/MediaOverlays/MediaOverlays.vue';
import CoverSlot from '@/components/CoverSlot/CoverSlot.vue';
import SnapshotRow from '@/components/SnapshotRow/SnapshotRow.vue';
import SourceBadge from '@/components/SourceBadge/SourceBadge.vue';
import { useMediaMenu } from '@/composables/useMediaMenu';
import {
  fetchFriendFavorites,
  fetchFriendNowPlaying,
  fetchFriendProfile,
  fetchFriendQueue,
  moveFriendQueueItem,
} from '@/api/friends';
import { coverVar, artistsLine, trackCover } from '@/lib/cover';
import { resolveUrl } from '@/lib/endpoints';
import { friendInitial, friendTone } from '@/lib/friends';
import { PLAY_SOURCE_SINGLE } from '@/lib/play-sources';
import { sortRowStyle, startListSort, type ListSortState } from '@/lib/list-sort';
import { playOrToggle, playSnapshot } from '@/player/adapters/ui';
import { useFriendsStore } from '@/stores/friends';
import { usePlayerStore } from '@/player/runtime/store';
import { useToastStore } from '@/stores/toast';
import type {
  AlbumSnapshot,
  AnySnapshot,
  ArtistSnapshot,
  AuthUser,
  FavoritesPayload,
  FriendNowPlayingPayload,
  PlaylistSnapshot,
  QueueItem,
} from '@/types';

type FavTab = 'tracks' | 'playlists' | 'artists' | 'albums';

function byPosition(items: QueueItem[]): QueueItem[] {
  return [...items].sort((a, b) => a.position - b.position);
}

export default defineComponent({
  name: 'FriendPage',
  components: { AppBar, AppConfirm, CoverSlot, MediaOverlays, SnapshotRow, SourceBadge },
  setup() {
    const route = useRoute();
    const router = useRouter();
    const player = usePlayerStore();
    const { current } = storeToRefs(player);
    const toast = useToastStore();
    const friendsStore = useFriendsStore();
    const { open, items, top, right, sheet, entity, openSnapshotMenu, closeMenu, run } = useMediaMenu();

    const userId = computed(() => Number(route.params.id));
    const profile = ref<AuthUser | null>(null);
    const nowPlaying = ref<FriendNowPlayingPayload | null>(null);
    const favoritesData = ref<FavoritesPayload | null>(null);
    const loading = ref(true);
    const loadError = ref<string | null>(null);

    const queue = ref<QueueItem[]>([]);
    const queueLoaded = ref(false);
    const queueOpen = ref(false);
    const sortDrag = ref<ListSortState | null>(null);
    const favTab = ref<FavTab>('tracks');

    const favChips: { id: FavTab; label: string }[] = [
      { id: 'tracks', label: 'Треки' },
      { id: 'playlists', label: 'Плейлисты' },
      { id: 'artists', label: 'Артисты' },
      { id: 'albums', label: 'Альбомы' },
    ];

    let generation = 0;

    /** Профиль + now-playing + избранное друга одним пакетом (api.md §12). */
    async function load() {
      // Страница под keep-alive: при уходе параметр роута уже не число — глушим.
      const id = userId.value;
      if (!Number.isFinite(id)) return;
      const gen = ++generation;
      const stamp = friendsStore.presenceStamp();
      loading.value = true;
      loadError.value = null;
      try {
        const id = userId.value;
        const [nextProfile, nextNowPlaying, nextFavorites] = await Promise.all([
          fetchFriendProfile(id),
          fetchFriendNowPlaying(id),
          fetchFriendFavorites(id),
        ]);
        if (gen !== generation) return;
        profile.value = nextProfile;
        if (typeof nextProfile.is_online === 'boolean') friendsStore.setOnlineFromHttp(id, nextProfile.is_online, stamp);
        nowPlaying.value = nextNowPlaying;
        favoritesData.value = nextFavorites;
      } catch (cause) {
        if (gen !== generation) return;
        loadError.value = cause instanceof Error ? cause.message : 'Не удалось загрузить';
      } finally {
        if (gen === generation) loading.value = false;
      }
    }

    usePageRefresh(() => load());

    watch(
      userId,
      () => {
        queueLoaded.value = false;
        queue.value = [];
        void load();
      },
      { immediate: true },
    );

    const friendEntry = computed(() =>
        friendsStore.friends.find(
            (entry) => entry.user.id === userId.value,
        ) ?? null,
    );

    const snapshot = computed(() => {
      const entry = friendEntry.value;
      // Сокет уже сказал состояние: в том числе «пауза» и «плеер пуст».
      if (entry && typeof entry.playing === 'boolean') return entry.user.current_snapshot;
      // now-playing на паузе отдаёт snapshot: null. Трек при этом уже
      // есть в списке друзей — его и показываем, не дожидаясь сокета.
      return nowPlaying.value?.snapshot ?? entry?.user.current_snapshot ?? null;
    });

    const watching = computed(() => snapshot.value?.type === 'video');

    /** Пауза не прячет снапшот: подпись меняется, пустой плеер — карточки нет. */
    const friendPlaying = computed(() => {
      if (!snapshot.value) return false;
      const known = friendEntry.value?.playing;
      if (typeof known === 'boolean') return known;
      if (nowPlaying.value) return nowPlaying.value.is_playing === true;
      return true;
    });

    const listenLabel = computed(() => {
      if (!snapshot.value) return '';
      if (!friendPlaying.value) return 'сейчас на паузе';
      return watching.value ? 'смотрит сейчас' : 'слушает сейчас';
    });

    const favoriteTracks = computed(() => favoritesData.value?.tracks ?? []);
    const playlists = computed(() => favoritesData.value?.playlists ?? []);
    const artists = computed(() => favoritesData.value?.artists ?? []);
    const albums = computed(() => favoritesData.value?.albums ?? []);

    /** Строки очереди друга: элементы без снапшота не рисуем. */
    const queueRows = computed(() =>
      queue.value
        .map((item) => ({ item, snapshot: item.snapshot }))
        .filter((row): row is { item: QueueItem; snapshot: AnySnapshot } => row.snapshot !== null),
    );

    function queueRowKind(row: AnySnapshot): 'track' | 'video' | 'media' {
      if (row.type === 'video') return 'video';
      if (row.type === 'track') return 'track';
      return 'media';
    }

    function queueRowCover(row: AnySnapshot): string {
      if (row.type === 'track') return trackCover(row);
      return resolveUrl(row.cover_url);
    }

    /** Контекст меню строки чужой очереди. */
    function queueMenuContext(row: AnySnapshot): 'friend-queue-track' | 'friend-queue-video' {
      return row.type === 'video' ? 'friend-queue-video' : 'friend-queue-track';
    }

    async function loadQueue() {
      try {
        queue.value = byPosition(await fetchFriendQueue(userId.value));
        queueLoaded.value = true;
      } catch (cause) {
        if (isOfflineError(cause)) return;
        toast.show(cause instanceof Error ? cause.message : 'Не удалось загрузить очередь', '', true);
      }
    }

    function toggleQueue() {
      queueOpen.value = !queueOpen.value;
      if (queueOpen.value && !queueLoaded.value) void loadQueue();
    }

    async function applyReorder(from: number, to: number) {
      if (from === to) return;
      const moved = queue.value[from];
      if (!moved) return;
      try {
        queue.value = byPosition(await moveFriendQueueItem(userId.value, moved.id, to));
      } catch (cause) {
        if (isOfflineError(cause)) return;
        toast.show(cause instanceof Error ? cause.message : 'Не удалось изменить порядок', '', true);
      }
    }

    function isPlaying(row: AnySnapshot) {
      const snap = current.value;
      return snap?.type === row.type && snap.source_id === row.source_id;
    }

    function playNow() {
      if (snapshot.value) void playSnapshot(snapshot.value, PLAY_SOURCE_SINGLE);
    }

    function openArtist(artist: ArtistSnapshot) {
      router.push(`/artist/${artist.source_type}/${artist.source_id}`);
    }

    function openAlbum(album: AlbumSnapshot) {
      router.push(`/album/${album.source_type}/${album.source_id}`);
    }

    function openPlaylist(playlist: PlaylistSnapshot) {
      router.push(`/playlist/${playlist.source_type}/${playlist.source_id}`);
    }

    async function removeFriend() {
      const removed = await friendsStore.removeFriend(userId.value);
      if (removed) {
        toast.show(profile.value?.name ?? '', 'удалён из друзей');
        router.back();
        return;
      }
      toast.show('Не удалось удалить друга', 'попробуйте снова', true);
    }

    const confirmOpen = ref(false);

    function askRemoveFriend() {
      confirmOpen.value = true;
    }

    function onSort(event: PointerEvent, index: number) {
      const container = (event.currentTarget as HTMLElement).closest('.list-sort');
      if (!(container instanceof HTMLElement)) return;
      startListSort(event, index, {
        container,
        onMove: (state) => {
          sortDrag.value = state;
        },
        onEnd: (from, to) => {
          sortDrag.value = null;
          void applyReorder(from, to);
        },
      });
    }

    const friendOnline = computed(() => friendsStore.isUserOnline(userId.value));

    function openChat() {
      void router.push(`/chats/${userId.value}`);
    }

    return {
      userId,
      openChat,
      profile,
      friendOnline,
      snapshot,
      friendPlaying,
      listenLabel,
      watching,
      loading,
      loadError,
      queueRows,
      queueOpen,
      queueLoaded,
      sortDrag,
      favTab,
      favChips,
      favoriteTracks,
      playlists,
      artists,
      albums,
      coverVar,
      artistsLine,
      trackCover,
      resolveUrl,
      playSourceSingle: PLAY_SOURCE_SINGLE,
      friendInitial,
      friendTone,
      toggleQueue,
      isPlaying,
      playNow,
      openArtist,
      openAlbum,
      openPlaylist,
      removeFriend,
      askRemoveFriend,
      confirmOpen,
      onSort,
      queueRowKind,
      queueRowCover,
      queueMenuContext,
      sortRowStyle,
      playOrToggle,
      openSnapshotMenu,
      open,
      items,
      top,
      right,
      sheet,
      entity,
      closeMenu,
      run,
    };
  },
});
