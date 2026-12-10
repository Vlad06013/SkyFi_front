import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises } from '@vue/test-utils';
import { fetchChats, markChatRead } from '@/api/chats';
import { useAuthStore } from '@/stores/auth';
import { useChatsStore } from '@/stores/chats';
import { useOnlineStore } from '@/stores/online';
import type { ChatMessage } from '@/types';

vi.mock('@/api/chats', () => ({
  fetchChats: vi.fn(),
  markChatRead: vi.fn(),
  CHAT_PAGE: 30,
}));

const fetchMock = vi.mocked(fetchChats);
const readMock = vi.mocked(markChatRead);

function message(id: number, senderId: number): ChatMessage {
  return {
    id,
    sender: { id: senderId, name: senderId === 1 ? 'Я' : 'Никита' },
    text: `текст ${id}`,
    snapshot: null,
    reply_to: null,
    reactions: [],
    edited_at: null,
    created_at: '2026-12-10T10:00:00Z',
    client_uuid: null,
    is_read: false,
  };
}

describe('stores/chats', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    fetchMock.mockReset();
    readMock.mockReset();
    fetchMock.mockResolvedValue([]);
    readMock.mockResolvedValue({ peer_id: 9, last_read_message_id: null });
  });

  it('входящее в закрытый чат копит непрочитанные, в открытый — нет', async () => {
    const auth = useAuthStore();
    auth.user = { id: 1, name: 'Я', email: 'me@skyfi.app', avatar_url: null };
    useOnlineStore().isOnline = true;
    const store = useChatsStore();
    await flushPromises();

    store.incoming(message(10, 9));
    expect(store.unreadTotal).toBe(1);
    expect(store.conversations[0]?.peer.name).toBe('Никита');

    store.viewingPeerId = 9;
    store.incoming(message(11, 9));
    expect(store.unreadTotal).toBe(0);
    expect(readMock).not.toHaveBeenCalled();
    expect(store.threadOf(9).map((item) => item.id)).toEqual([11]);
  });

  it('удаление снимает цитату, реакция заменяет свою', async () => {
    const auth = useAuthStore();
    auth.user = { id: 1, name: 'Я', email: 'me@skyfi.app', avatar_url: null };
    useOnlineStore().isOnline = true;
    const store = useChatsStore();
    await flushPromises();

    const quoted = message(10, 9);
    const reply = message(11, 1);
    reply.reply_to = { id: 10, sender_id: 9, text: quoted.text, snapshot: null };
    store.setThread(9, [quoted, reply]);
    store.deleted(10);
    expect(store.threadOf(9).map((item) => item.id)).toEqual([11]);
    expect(store.threadOf(9)[0]?.reply_to).toBeNull();

    store.reactionSet(11, { id: 1, name: 'Я' }, '👍');
    store.reactionSet(11, { id: 1, name: 'Я' }, '🔥');
    expect(store.threadOf(9)[0]?.reactions).toEqual([{ user: { id: 1, name: 'Я' }, emoji: '🔥' }]);
    store.reactionRemoved(11, 1);
    expect(store.threadOf(9)[0]?.reactions).toEqual([]);
  });

  it('первое сообщение в пустой переписке остаётся в ленте', async () => {
    const auth = useAuthStore();
    auth.user = { id: 1, name: 'Я', email: 'me@skyfi.app', avatar_url: null };
    useOnlineStore().isOnline = true;
    const store = useChatsStore();
    await flushPromises();

    store.setThread(9, []);
    const sent = message(-1, 1);
    sent.client_uuid = 'abc';
    sent.text = 'привет';
    store.noteSent({
      id: 9,
      name: 'Никита',
      avatar_url: null,
      is_online: false,
      last_seen_at: null,
    }, sent);
    expect(store.threadOf(9).map((item) => item.text)).toEqual(['привет']);

    const saved = message(12, 1);
    saved.client_uuid = 'abc';
    saved.text = 'привет';
    store.noteSent({
      id: 9,
      name: 'Никита',
      avatar_url: null,
      is_online: false,
      last_seen_at: null,
    }, saved);
    expect(store.threadOf(9).map((item) => item.id)).toEqual([12]);
  });

  it('список, ушедший до снятия чата, не возвращает его', async () => {
    let resolveRows: (rows: never[]) => void = () => {};
    fetchMock.mockReturnValue(new Promise((resolve) => {
      resolveRows = resolve;
    }));
    const auth = useAuthStore();
    auth.user = { id: 1, name: 'Я', email: 'me@skyfi.app', avatar_url: null };
    useOnlineStore().isOnline = true;
    const store = useChatsStore();
    store.dropPeer(4);
    resolveRows([{
      peer: { id: 4, name: 'Аня', avatar_url: null, is_online: false, last_seen_at: null },
      last_message: null,
      unread_count: 1,
    }] as never);
    await flushPromises();
    expect(store.conversations).toEqual([]);
    expect(store.removedPeerId).toBe(4);
  });
});
