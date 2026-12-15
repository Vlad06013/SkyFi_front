import { computed, defineComponent, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import {
  CHAT_PAGE,
  clearChatReaction,
  deleteChatMessage,
  editChatMessage,
  fetchChatMessages,
  markChatRead,
  notifyChatTyping,
  sendChatMessage,
  setChatReaction,
} from '@/api/chats';
import { usePageRefresh } from '@/composables/usePageRefresh';
import AppConfirm from '@/components/AppConfirm/AppConfirm.vue';
import CoverSlot from '@/components/CoverSlot/CoverSlot.vue';
import { artistsLine, coverVar, snapshotCover } from '@/lib/cover';
import { resolveUrl } from '@/lib/endpoints';
import { friendInitial } from '@/lib/friends';
import { openSnapshot, playOrToggle } from '@/player/adapters/ui';
import { snapshotKey } from '@/player/core/transitions';
import { PLAY_SOURCE_SINGLE } from '@/lib/play-sources';
import { useAuthStore } from '@/stores/auth';
import { useChatsStore } from '@/stores/chats';
import { useFriendsStore } from '@/stores/friends';
import { usePlayerStore } from '@/player/runtime/store';
import { useToastStore } from '@/stores/toast';
import type { AnySnapshot, ChatMessage, ChatPeer } from '@/types';

const REACTION_EMOJI = ['👍', '❤️', '🔥', '😂', '😢', '🎉'] as const;
const SWIPE_REPLY = 56;

function clientUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export default defineComponent({
  name: 'Chat',
  components: { AppConfirm, CoverSlot },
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
    const draftEl = ref<HTMLInputElement | null>(null);
    const replying = ref<ChatMessage | null>(null);
    const editing = ref<ChatMessage | null>(null);
    const menuId = ref<number | null>(null);
    const menuStyle = ref({ top: '0px', left: '0px' });
    const confirmId = ref<number | null>(null);
    const acting = ref(false);
    const swipeDx = ref(0);
    const swipeId = ref<number | null>(null);
    const swiping = ref(false);
    let suppressClick = false;
    let draftBeforeEdit = '';
    let swipe: {
      pointerId: number;
      x: number;
      y: number;
      dx: number;
      axis: 'x' | 'y' | null;
      message: ChatMessage;
    } | null = null;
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
    const menuMessage = computed(() => {
      const id = menuId.value;
      if (id == null) return null;
      return messages.value.find((item) => item.id === id) ?? null;
    });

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
      void playOrToggle(snapshot, PLAY_SOURCE_SINGLE);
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
        const fresh = [...page].reverse();
        const pending = chats.threadOf(id).filter((item) => (
          item.id < 0 && !fresh.some((next) => next.client_uuid != null && next.client_uuid === item.client_uuid)
        ));
        chats.setThread(id, [...fresh, ...pending]);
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
      if (menuId.value != null) closeMenu();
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

    function quoteBody(text: string | null, snapshot: AnySnapshot | null): string {
      const line = text?.trim();
      if (line) return line;
      if (snapshot) return snapshot.title;
      return 'Сообщение';
    }

    function quoteAuthor(senderId: number): string {
      if (senderId === Number(auth.user?.id)) return 'Вы';
      if (senderId === userId.value) return peer.value.name;
      return 'Сообщение';
    }

    function myEmoji(message: ChatMessage): string | null {
      const me = auth.user?.id;
      if (!me) return null;
      return message.reactions.find((reaction) => reaction.user.id === me)?.emoji ?? null;
    }

    function reactionChips(message: ChatMessage): Array<{ emoji: string; count: number; mine: boolean }> {
      const me = auth.user?.id;
      const groups = new Map<string, { emoji: string; count: number; mine: boolean }>();
      for (const reaction of message.reactions) {
        const group = groups.get(reaction.emoji) ?? { emoji: reaction.emoji, count: 0, mine: false };
        group.count += 1;
        if (me && reaction.user.id === me) group.mine = true;
        groups.set(reaction.emoji, group);
      }
      return [...groups.values()];
    }

    function canEdit(message: ChatMessage): boolean {
      return isMine(message) && message.id > 0 && message.text != null;
    }

    function closeMenu() {
      menuId.value = null;
    }

    function focusComposer() {
      void nextTick(() => draftEl.value?.focus());
    }

    function cancelEdit() {
      editing.value = null;
      draft.value = draftBeforeEdit;
      draftBeforeEdit = '';
    }

    function cancelReply() {
      replying.value = null;
    }

    function startReply(message: ChatMessage) {
      if (message.id <= 0) return;
      if (editing.value) cancelEdit();
      replying.value = message;
      closeMenu();
      focusComposer();
    }

    function startEdit(message: ChatMessage) {
      if (!canEdit(message)) return;
      if (!editing.value) draftBeforeEdit = draft.value;
      replying.value = null;
      editing.value = message;
      draft.value = message.text ?? '';
      closeMenu();
      focusComposer();
    }

    function openMenu(message: ChatMessage, anchor: HTMLElement) {
      if (message.id <= 0) return;
      const rect = anchor.getBoundingClientRect();
      const width = 232;
      const left = isMine(message)
        ? Math.max(12, Math.min(rect.right - width, window.innerWidth - width - 12))
        : Math.max(12, Math.min(rect.left, window.innerWidth - width - 12));
      const estimated = 220;
      const top = window.innerHeight - rect.bottom > estimated + 12
        ? rect.bottom + 6
        : Math.max(12, rect.top - estimated - 6);
      menuStyle.value = { top: `${top}px`, left: `${left}px` };
      menuId.value = message.id;
    }

    function onBubbleClick(event: MouseEvent, message: ChatMessage) {
      const target = event.target;
      if (!(target instanceof Element) || target.closest('.fab, .bubble-react')) return;
      openMenu(message, event.currentTarget as HTMLElement);
    }

    function openFromMenu(message: ChatMessage) {
      const snapshot = message.snapshot;
      if (!snapshot) return;
      closeMenu();
      openSnap(snapshot);
    }

    function onRowClick(event: MouseEvent) {
      if (!suppressClick) return;
      suppressClick = false;
      event.preventDefault();
      event.stopPropagation();
    }

    function onSwipeStart(event: PointerEvent, message: ChatMessage) {
      if (event.button !== 0 || message.id <= 0 || swipe) return;
      swipe = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, dx: 0, axis: null, message };
    }

    function onSwipeMove(event: PointerEvent) {
      if (!swipe || swipe.pointerId !== event.pointerId) return;
      const dx = event.clientX - swipe.x;
      const dy = event.clientY - swipe.y;
      if (!swipe.axis) {
        if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
        swipe.axis = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
        if (swipe.axis === 'y') {
          swipe = null;
          return;
        }
        swiping.value = true;
        swipeId.value = swipe.message.id;
        (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
      }
      swipe.dx = Math.max(0, Math.min(dx, 72));
      swipeDx.value = swipe.dx;
    }

    function onSwipeEnd(event: PointerEvent) {
      if (!swipe || swipe.pointerId !== event.pointerId) return;
      const active = swipe;
      swipe = null;
      swiping.value = false;
      requestAnimationFrame(() => {
        swipeDx.value = 0;
      });
      window.setTimeout(() => {
        if (!swipe && swipeId.value === active.message.id) swipeId.value = null;
      }, 180);
      if (active.axis === 'x' && active.dx > 8) {
        suppressClick = true;
        window.setTimeout(() => {
          suppressClick = false;
        }, 400);
      }
      if (active.axis === 'x' && active.dx >= SWIPE_REPLY) startReply(active.message);
    }

    function shiftStyle(message: ChatMessage) {
      if (swipeId.value !== message.id) return undefined;
      return { transform: `translateX(${swipeDx.value}px)` };
    }

    function hintStyle(message: ChatMessage) {
      if (swipeId.value !== message.id) return { opacity: '0' };
      return { opacity: String(Math.min(1, swipeDx.value / SWIPE_REPLY)) };
    }

    async function pickReaction(message: ChatMessage, emoji: string) {
      if (acting.value || message.id <= 0) return;
      acting.value = true;
      closeMenu();
      try {
        const saved = myEmoji(message) === emoji
          ? await clearChatReaction(message.id)
          : await setChatReaction(message.id, emoji);
        chats.patchMessage(saved);
      } catch (cause) {
        toast.show(cause instanceof Error ? cause.message : 'Не удалось поставить реакцию', '', true);
      } finally {
        acting.value = false;
      }
    }

    function askRemove(message: ChatMessage) {
      if (message.id <= 0) return;
      confirmId.value = message.id;
      closeMenu();
    }

    function closeConfirm() {
      confirmId.value = null;
    }

    async function removeMessage() {
      const id = confirmId.value;
      if (id == null || acting.value) return;
      acting.value = true;
      try {
        await deleteChatMessage(id);
        chats.deleted(id);
      } catch (cause) {
        toast.show(cause instanceof Error ? cause.message : 'Не удалось удалить', '', true);
      } finally {
        acting.value = false;
      }
    }

    async function send() {
      const text = draft.value.trim();
      const id = userId.value;
      if (!text || sending.value || !auth.user) return;
      if (editing.value) {
        const target = editing.value;
        sending.value = true;
        try {
          const saved = await editChatMessage(target.id, text);
          chats.patchMessage(saved);
          editing.value = null;
          draft.value = '';
          draftBeforeEdit = '';
        } catch (cause) {
          toast.show(cause instanceof Error ? cause.message : 'Не удалось изменить', '', true);
        } finally {
          sending.value = false;
        }
        return;
      }
      const quoted = replying.value;
      const uuid = clientUuid();
      const optimistic: ChatMessage = {
        id: -Date.now(),
        sender: { id: auth.user.id, name: auth.user.name },
        text,
        snapshot: null,
        reply_to: quoted ? {
          id: quoted.id,
          sender_id: quoted.sender.id,
          text: quoted.text,
          snapshot: quoted.snapshot,
        } : null,
        reactions: [],
        edited_at: null,
        created_at: new Date().toISOString(),
        client_uuid: uuid,
        is_read: false,
      };
      draft.value = '';
      replying.value = null;
      sending.value = true;
      chats.noteSent(peer.value, optimistic);
      stick = true;
      await scrollBottom();
      try {
        const saved = await sendChatMessage(id, {
          text,
          client_uuid: uuid,
          ...(quoted ? { reply_to_id: quoted.id } : {}),
        });
        chats.noteSent(peer.value, saved);
        if (stick) await scrollBottom();
      } catch (cause) {
        chats.setThread(id, chats.threadOf(id).filter((item) => item.client_uuid !== uuid));
        draft.value = text;
        replying.value = quoted;
        toast.show(cause instanceof Error ? cause.message : 'Не удалось отправить', '', true);
      } finally {
        sending.value = false;
      }
    }

    function onMenuKey(event: KeyboardEvent) {
      if (event.key === 'Escape') closeMenu();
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
      replying.value = null;
      editing.value = null;
      draftBeforeEdit = '';
      draft.value = '';
      closeMenu();
      closeConfirm();
      claimView();
      void load();
    }, { immediate: true });

    watch(messages, () => {
      if (editing.value && !messages.value.some((item) => item.id === editing.value?.id)) cancelEdit();
      if (replying.value && !messages.value.some((item) => item.id === replying.value?.id)) replying.value = null;
      if (menuId.value != null && !messages.value.some((item) => item.id === menuId.value)) closeMenu();
      if (stick) void scrollBottom();
      void acknowledge();
    });

    usePageRefresh(() => load());
    watch(() => chats.removedTick, () => {
      const id = chats.removedPeerId;
      if (id == null || id !== userId.value) return;
      if (route.name !== 'chat' || Number(route.params.id) !== id) return;
      void router.replace('/chats');
    }, { flush: 'sync' });
    onMounted(() => {
      document.addEventListener('visibilitychange', onVisibility);
      document.addEventListener('keydown', onMenuKey);
    });
    onActivated(() => {
      claimView();
      void acknowledge();
    });
    onDeactivated(releaseView);
    onBeforeUnmount(() => {
      releaseView();
      document.removeEventListener('visibilitychange', onVisibility);
      document.removeEventListener('keydown', onMenuKey);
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
      draftEl,
      sending,
      loading,
      loadError,
      logEl,
      replying,
      editing,
      menuMessage,
      menuStyle,
      confirmOpen: computed(() => confirmId.value != null),
      swiping,
      swipeId,
      reactions: REACTION_EMOJI,
      isMine,
      isRead,
      canEdit,
      myEmoji,
      reactionChips,
      quoteBody,
      quoteAuthor,
      snapArtists,
      snapshotCover,
      coverVar,
      when,
      shiftStyle,
      hintStyle,
      goBack,
      openFriend,
      openSnap,
      snapPlaying,
      toggleSnap,
      onScroll,
      onBubbleClick,
      onRowClick,
      onSwipeStart,
      onSwipeMove,
      onSwipeEnd,
      closeMenu,
      cancelReply,
      startReply,
      startEdit,
      openFromMenu,
      cancelEdit,
      pickReaction,
      askRemove,
      closeConfirm,
      removeMessage,
      send,
    };
  },
});
