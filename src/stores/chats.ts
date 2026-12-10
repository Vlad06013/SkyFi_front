import { defineStore } from 'pinia';
import { computed, ref, watch } from 'vue';
import { CHAT_PAGE, fetchChats } from '@/api/chats';
import { useAuthStore } from '@/stores/auth';
import { useFriendsStore } from '@/stores/friends';
import { useOnlineStore } from '@/stores/online';
import type { ChatConversation, ChatMessage, ChatPeer } from '@/types';

/**
 * Переписки (api.md §13). Список живёт здесь, открытая лента — на
 * странице чата: сюда она только сообщает, кого смотрят, чтобы
 * входящее в открытый чат не копило непрочитанные.
 */
export const useChatsStore = defineStore('chats', () => {
  const conversations = ref<ChatConversation[]>([]);
  const loaded = ref(false);
  const loading = ref(false);
  const failed = ref(false);
  const page = ref(1);
  const hasMore = ref(false);
  /** Чей чат сейчас на экране. null — список или другая вкладка. */
  const viewingPeerId = ref<number | null>(null);
  /** Собеседник прочитал мои сообщения до этого id (chat.read). */
  const readByPeer = ref<Record<number, number | null>>({});
  /** Кто сейчас печатает. Гаснет само: у сервера состояния нет. */
  const typing = ref<Record<number, true>>({});
  const typingTimers = new Map<number, ReturnType<typeof setTimeout>>();
  const threads = ref<Record<number, ChatMessage[]>>({});

  const unreadTotal = computed(() =>
    conversations.value.reduce((sum, row) => sum + Math.max(0, row.unread_count), 0),
  );

  function reset() {
    conversations.value = [];
    loaded.value = false;
    failed.value = false;
    page.value = 1;
    hasMore.value = false;
    viewingPeerId.value = null;
    readByPeer.value = {};
    typing.value = {};
    for (const timer of typingTimers.values()) clearTimeout(timer);
    typingTimers.clear();
    threads.value = {};
  }

  async function ensure(force = false) {
    if (loading.value) return;
    if (loaded.value && !force) return;
    loading.value = true;
    try {
      const rows = await fetchChats(1);
      conversations.value = rows;
      page.value = 1;
      hasMore.value = rows.length >= CHAT_PAGE;
      loaded.value = true;
      failed.value = false;
      const presence = useFriendsStore();
      for (const row of rows) presence.setOnline(row.peer.id, row.peer.is_online === true);
    } catch {
      failed.value = true;
    } finally {
      loading.value = false;
    }
  }

  async function loadMore() {
    if (loading.value || !hasMore.value) return;
    loading.value = true;
    try {
      const next = page.value + 1;
      const rows = await fetchChats(next);
      const known = new Set(conversations.value.map((row) => row.peer.id));
      const fresh = rows.filter((row) => !known.has(row.peer.id));
      conversations.value = [...conversations.value, ...fresh];
      const presence = useFriendsStore();
      for (const row of fresh) presence.setOnline(row.peer.id, row.peer.is_online === true);
      page.value = next;
      hasMore.value = rows.length >= CHAT_PAGE;
    } catch {
      /* кнопка «ещё» остаётся, повтор не теряется */
    } finally {
      loading.value = false;
    }
  }

  function threadOf(peerId: number): ChatMessage[] {
    return threads.value[peerId] ?? [];
  }

  function setThread(peerId: number, messages: ChatMessage[]) {
    threads.value = { ...threads.value, [peerId]: messages };
  }

  function touch(peer: ChatPeer, message: ChatMessage, unread: number) {
    const rest = conversations.value.filter((row) => row.peer.id !== peer.id);
    const prev = conversations.value.find((row) => row.peer.id === peer.id);
    conversations.value = [{
      peer: prev?.peer ?? peer,
      last_message: message,
      unread_count: Math.max(0, unread),
    }, ...rest];
  }

  /** Своё отправленное (или эхо сокета) — в ленту и наверх списка. */
  function noteSent(peer: ChatPeer, message: ChatMessage) {
    const loaded = threads.value[peer.id];
    const open = viewingPeerId.value === peer.id;
    if (loaded || open) {
      const thread = loaded ?? [];
      const known = thread.some((item) => item.id === message.id
        || (message.client_uuid != null && item.client_uuid === message.client_uuid));
      setThread(peer.id, known
        ? thread.map((item) => (
          item.client_uuid && item.client_uuid === message.client_uuid ? message : item
        ))
        : [...thread, message]);
    }
    const prev = conversations.value.find((row) => row.peer.id === peer.id);
    touch(peer, message, prev?.unread_count ?? 0);
  }

  function incoming(message: ChatMessage) {
    const me = useAuthStore().user?.id;
    if (!me) return;
    if (message.sender.id === me) {
      for (const [key, thread] of Object.entries(threads.value)) {
        const hit = thread.some((item) => item.id === message.id
          || (message.client_uuid != null && item.client_uuid === message.client_uuid));
        if (hit) noteSent(peerStub(Number(key)), message);
      }
      void ensure(true);
      return;
    }
    const peerId = message.sender.id;
    const open = viewingPeerId.value === peerId
      && typeof document !== 'undefined'
      && document.visibilityState !== 'hidden';
    const thread = threadOf(peerId);
    if (!thread.some((item) => item.id === message.id)) {
      if (thread.length || open) setThread(peerId, [...thread, message]);
    }
    const prev = conversations.value.find((row) => row.peer.id === peerId);
    const unread = open ? 0 : (prev?.unread_count ?? 0) + (prev?.last_message?.id === message.id ? 0 : 1);
    touch({
      id: peerId,
      name: message.sender.name,
      avatar_url: prev?.peer.avatar_url ?? null,
      is_online: prev?.peer.is_online ?? false,
      last_seen_at: prev?.peer.last_seen_at ?? null,
    }, message, unread);
  }

  function edited(messageId: number, text: string, editedAt: string) {
    const next: Record<number, ChatMessage[]> = {};
    for (const [key, thread] of Object.entries(threads.value)) {
      next[Number(key)] = thread.map((item) => (
        item.id === messageId ? { ...item, text, edited_at: editedAt } : item
      ));
    }
    threads.value = next;
    conversations.value = conversations.value.map((row) => (
      row.last_message?.id === messageId
        ? { ...row, last_message: { ...row.last_message, text, edited_at: editedAt } }
        : row
    ));
  }

  function deleted(messageId: number) {
    const next: Record<number, ChatMessage[]> = {};
    for (const [key, thread] of Object.entries(threads.value)) {
      next[Number(key)] = thread
        .filter((item) => item.id !== messageId)
        .map((item) => (item.reply_to?.id === messageId ? { ...item, reply_to: null } : item));
    }
    threads.value = next;
    if (conversations.value.some((row) => row.last_message?.id === messageId)) void ensure(true);
  }

  function patchMessage(message: ChatMessage) {
    const next: Record<number, ChatMessage[]> = {};
    for (const [key, thread] of Object.entries(threads.value)) {
      next[Number(key)] = thread.map((item) => (item.id === message.id ? message : item));
    }
    threads.value = next;
    conversations.value = conversations.value.map((row) => (
      row.last_message?.id === message.id ? { ...row, last_message: message } : row
    ));
  }

  function reactionSet(messageId: number, user: { id: number; name: string }, emoji: string) {
    const apply = (message: ChatMessage): ChatMessage => {
      if (message.id !== messageId) return message;
      const reactions = message.reactions.filter((reaction) => reaction.user.id !== user.id);
      return { ...message, reactions: [...reactions, { user, emoji }] };
    };
    const next: Record<number, ChatMessage[]> = {};
    for (const [key, thread] of Object.entries(threads.value)) {
      next[Number(key)] = thread.map(apply);
    }
    threads.value = next;
    conversations.value = conversations.value.map((row) => (
      row.last_message ? { ...row, last_message: apply(row.last_message) } : row
    ));
  }

  function reactionRemoved(messageId: number, userId: number) {
    const apply = (message: ChatMessage): ChatMessage => {
      if (message.id !== messageId) return message;
      return { ...message, reactions: message.reactions.filter((reaction) => reaction.user.id !== userId) };
    };
    const next: Record<number, ChatMessage[]> = {};
    for (const [key, thread] of Object.entries(threads.value)) {
      next[Number(key)] = thread.map(apply);
    }
    threads.value = next;
    conversations.value = conversations.value.map((row) => (
      row.last_message ? { ...row, last_message: apply(row.last_message) } : row
    ));
  }

  function peerRead(peerId: number, messageId: number | null) {
    readByPeer.value = { ...readByPeer.value, [peerId]: messageId };
    if (messageId == null) return;
    const me = useAuthStore().user?.id;
    if (!me) return;
    const thread = threadOf(peerId);
    if (thread.length) {
      setThread(peerId, thread.map((item) => (
        item.sender.id === me && item.id > 0 && item.id <= messageId ? { ...item, is_read: true } : item
      )));
    }
    conversations.value = conversations.value.map((row) => {
      const last = row.last_message;
      if (row.peer.id !== peerId || !last) return row;
      if (last.sender.id === me && last.id > 0 && last.id <= messageId) {
        return { ...row, last_message: { ...last, is_read: true } };
      }
      return row;
    });
  }

  function setPeerOnline(userId: number, online: boolean) {
    conversations.value = conversations.value.map((row) => (
      row.peer.id === userId ? { ...row, peer: { ...row.peer, is_online: online } } : row
    ));
  }

  function noteTyping(userId: number) {
    typing.value = { ...typing.value, [userId]: true };
    const prev = typingTimers.get(userId);
    if (prev) clearTimeout(prev);
    typingTimers.set(userId, setTimeout(() => {
      const next = { ...typing.value };
      delete next[userId];
      typing.value = next;
      typingTimers.delete(userId);
    }, 5000));
  }

  function isTyping(userId: number): boolean {
    return typing.value[userId] === true;
  }

  function clearUnread(peerId: number) {
    conversations.value = conversations.value.map((row) => (
      row.peer.id === peerId ? { ...row, unread_count: 0 } : row
    ));
  }

  const auth = useAuthStore();
  const online = useOnlineStore();
  watch(
    [() => auth.isAuthed, () => online.isOnline],
    ([authed, net]) => {
      if (!authed) reset();
      else if (net) void ensure();
    },
    { immediate: true },
  );

  return {
    conversations,
    loaded,
    loading,
    failed,
    hasMore,
    viewingPeerId,
    readByPeer,
    unreadTotal,
    ensure,
    loadMore,
    threadOf,
    setThread,
    noteSent,
    incoming,
    edited,
    deleted,
    patchMessage,
    reactionSet,
    reactionRemoved,
    peerRead,
    setPeerOnline,
    noteTyping,
    isTyping,
    clearUnread,
    reset,
  };
});

function peerStub(id: number): ChatPeer {
  return { id, name: '', avatar_url: null, is_online: false, last_seen_at: null };
}
