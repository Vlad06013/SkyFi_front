import { computed, defineComponent, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { CHAT_PAGE, fetchChatMessages, markChatRead, notifyChatTyping, sendChatMessage } from '@/api/chats';
import { usePageRefresh } from '@/composables/usePageRefresh';
import CoverSlot from '@/components/CoverSlot/CoverSlot.vue';
import { artistsLine, coverVar, snapshotCover } from '@/lib/cover';
import { resolveUrl } from '@/lib/endpoints';
import { friendInitial } from '@/lib/friends';
import { openSnapshot } from '@/lib/open-snapshot';
import { snapshotKey } from '@/lib/playback-engine';
import { PLAY_SOURCE_SINGLE } from '@/lib/play-sources';
import { useAuthStore } from '@/stores/auth';
import { useChatsStore } from '@/stores/chats';
import { useFriendsStore } from '@/stores/friends';
import { usePlayerStore } from '@/stores/player';
import { useToastStore } from '@/stores/toast';
import type { AnySnapshot, ChatMessage, ChatPeer } from '@/types';

function clientUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export default defineComponent({
  name: 'Chat',
  components: { CoverSlot },
  setup() {
    const route = useRoute();
    const router = useRouter();
    const chats = useChatsStore();
    const friends = useFriendsStore();
    const auth = useAuthStore();
    const player = usePlayerStore();
    const toast = useToastStore();

    const userId = computed(() => Number(route.params.id));
    const draft = ref('');
    const sending = ref(false);
    const loading = ref(false);
    const loadError = ref('');
    const hasMore = ref(false);
    const nextPage = ref(2);
    const logEl = ref<HTMLElement | null>(null);
    let generation = 0;
    let stick = true;
    let readSentUpTo = 0;
    let readInflight = 0;
    let lastTypingAt = 0;

    void chats.ensure();

    const peerOnline = computed(() => friends.isUserOnline(userId.value));
    const peerTyping = computed(() => chats.isTyping(userId.value));

    const peer = computed<ChatPeer>(() => {
      const id = userId.value;
      const row = chats.conversations.find((item) => item.peer.id === id);
      if (row) return row.peer;
      const friend = friends.friends.find((item) => item.user.id === id);
      if (friend) {
        return {
          id,
          name: friend.user.name,
          avatar_url: friend.user.avatar_url,
          is_online: friend.user.is_online === true,
          last_seen_at: null,
        };
      }
      return { id, name: 'Чат', avatar_url: null, is_online: false, last_seen_at: null };
    });

    const peerSeen = computed(() => (peerOnline.value ? '' : seenLabel(peer.value.last_seen_at)));

    const peerInitial = computed(() => friendInitial(peer.value.name));

    const messages = computed(() => chats.threadOf(userId.value));

    function isMine(message: ChatMessage) {
      const senderId = Number(message.sender?.id);
      if (!Number.isFinite(senderId)) return false;
      if (senderId === userId.value) return false;
      return senderId === Number(auth.user?.id);
    }

    function isRead(message: ChatMessage) {
      if (!isMine(message) || message.id < 0) return false;
      if (message.is_read) return true;
      const mark = chats.readByPeer[userId.value];
      return mark != null && message.id <= mark;
    }

    function snapArtists(snapshot: AnySnapshot): string {
      const artists = 'artists' in snapshot ? snapshot.artists : null;
      return artistsLine(artists);
    }

    function seenLabel(iso: string | null): string {
      if (!iso) return '';
      const date = new Date(iso);
      if (Number.isNaN(date.getTime())) return '';
      const time = date.toLocaleTimeString('ru', { hour: '2-digit', minute: '2-digit' });
      const start = (value: Date) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
      const days = Math.round((start(new Date()) - start(date)) / 86_400_000);
      if (days <= 0) return `был в сети сегодня, ${time}`;
      if (days === 1) return `был в сети вчера, ${time}`;
      const day = date.toLocaleDateString('ru', { day: 'numeric', month: 'short' }).replace('.', '');
      return `был в сети ${day}, ${time}`;
    }

    function when(iso: string | null): string {
      if (!iso) return '';
      const date = new Date(iso);
      if (Number.isNaN(date.getTime())) return '';
      return date.toLocaleTimeString('ru', { hour: '2-digit', minute: '2-digit' });
    }

    function goBack() {
      router.back();
    }

    function openFriend() {
      const id = userId.value;
      if (!Number.isFinite(id)) return;
      void router.push(`/friends/${id}`);
    }

    function openSnap(snapshot: AnySnapshot) {
      openSnapshot(router, snapshot);
    }

    function snapPlaying(snapshot: AnySnapshot): boolean {
      const current = player.current;
      return player.isPlaying && current != null && snapshotKey(current) === snapshotKey(snapshot);
    }

    function toggleSnap(snapshot: AnySnapshot) {
      void player.playOrToggle(snapshot, PLAY_SOURCE_SINGLE);
    }

    async function scrollBottom() {
      await nextTick();
      const log = logEl.value;
      if (!log) return;
      log.scrollTop = log.scrollHeight;
    }

    async function acknowledge() {
      const me = auth.user?.id;
      const id = userId.value;
      if (!me || !Number.isFinite(id)) return;
      const pending = chats.threadOf(id).filter((item) => (
        item.sender.id !== me && item.id > readSentUpTo && item.is_read !== true
      ));
      if (!pending.length) return;
      const latest = Math.max(...pending.map((item) => item.id));
      const row = chats.conversations.find((item) => item.peer.id === id);
      if (readSentUpTo === 0 && row != null && row.unread_count === 0) {
        readSentUpTo = latest;
        return;
      }
      if (latest === readInflight) return;
      readInflight = latest;
      try {
        await markChatRead(id, latest);
        readSentUpTo = latest;
        chats.clearUnread(id);
      } catch {
        /* следующее входящее повторит отметку */
      } finally {
        if (readInflight === latest) readInflight = 0;
      }
    }

    async function load() {
      const id = userId.value;
      const gen = ++generation;
      if (!Number.isFinite(id)) return;
      loading.value = true;
      loadError.value = '';
      try {
        const page = await fetchChatMessages(id, 1);
        if (gen !== generation) return;
        hasMore.value = page.length >= CHAT_PAGE;
        nextPage.value = 2;
        chats.setThread(id, [...page].reverse());
        stick = true;
        await scrollBottom();
        void acknowledge();
      } catch (cause) {
        if (gen !== generation) return;
        loadError.value = cause instanceof Error ? cause.message : 'Не удалось загрузить';
      } finally {
        if (gen === generation) loading.value = false;
      }
    }

    async function onScroll() {
      const log = logEl.value;
      if (!log) return;
      stick = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
      if (log.scrollTop > 48 || loading.value || !hasMore.value) return;
      const id = userId.value;
      const gen = generation;
      const prev = log.scrollHeight;
      loading.value = true;
      try {
        const page = await fetchChatMessages(id, nextPage.value);
        if (gen !== generation) return;
        nextPage.value += 1;
        hasMore.value = page.length >= CHAT_PAGE;
        const known = new Set(chats.threadOf(id).map((item) => item.id));
        const older = [...page].reverse().filter((item) => !known.has(item.id));
        chats.setThread(id, [...older, ...chats.threadOf(id)]);
        await nextTick();
        if (logEl.value) logEl.value.scrollTop = logEl.value.scrollHeight - prev;
      } catch (cause) {
        if (gen === generation) {
          toast.show(cause instanceof Error ? cause.message : 'Не удалось загрузить', '', true);
        }
      } finally {
        if (gen === generation) loading.value = false;
      }
    }

    async function send() {
      const text = draft.value.trim();
      const id = userId.value;
      if (!text || sending.value || !auth.user) return;
      const uuid = clientUuid();
      const optimistic: ChatMessage = {
        id: -Date.now(),
        sender: { id: auth.user.id, name: auth.user.name },
        text,
        snapshot: null,
        reply_to: null,
        reactions: [],
        edited_at: null,
        created_at: new Date().toISOString(),
        client_uuid: uuid,
        is_read: false,
      };
      draft.value = '';
      sending.value = true;
      chats.noteSent(peer.value, optimistic);
      stick = true;
      await scrollBottom();
      try {
        const saved = await sendChatMessage(id, { text, client_uuid: uuid });
        chats.noteSent(peer.value, saved);
        if (stick) await scrollBottom();
      } catch (cause) {
        chats.setThread(id, chats.threadOf(id).filter((item) => item.client_uuid !== uuid));
        draft.value = text;
        toast.show(cause instanceof Error ? cause.message : 'Не удалось отправить', '', true);
      } finally {
        sending.value = false;
      }
    }

    function claimView() {
      chats.viewingPeerId = userId.value;
    }

    function releaseView() {
      if (chats.viewingPeerId === userId.value) chats.viewingPeerId = null;
    }

    function onVisibility() {
      if (document.visibilityState === 'hidden') return;
      if (chats.viewingPeerId !== userId.value) return;
      void acknowledge();
    }

    watch(draft, (value) => {
      if (!value.trim()) return;
      const now = Date.now();
      if (now - lastTypingAt < 3000) return;
      const id = userId.value;
      if (!Number.isFinite(id)) return;
      lastTypingAt = now;
      void notifyChatTyping(id).catch(() => {});
    });

    watch(userId, () => {
      readSentUpTo = 0;
      readInflight = 0;
      lastTypingAt = 0;
      claimView();
      void load();
    }, { immediate: true });

    watch(messages, () => {
      if (stick) void scrollBottom();
      void acknowledge();
    });

    usePageRefresh(() => load());
    onMounted(() => document.addEventListener('visibilitychange', onVisibility));
    onActivated(() => {
      claimView();
      void acknowledge();
    });
    onDeactivated(releaseView);
    onBeforeUnmount(() => {
      releaseView();
      document.removeEventListener('visibilitychange', onVisibility);
    });

    return {
      peer,
      peerOnline,
      peerSeen,
      peerTyping,
      peerInitial,
      resolveUrl,
      messages,
      draft,
      sending,
      loading,
      loadError,
      logEl,
      isMine,
      isRead,
      snapArtists,
      snapshotCover,
      coverVar,
      when,
      goBack,
      openFriend,
      openSnap,
      snapPlaying,
      toggleSnap,
      onScroll,
      send,
    };
  },
});
