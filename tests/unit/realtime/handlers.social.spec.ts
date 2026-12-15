import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import {
  handleFriendQueueItemAdded,
  handleFriendshipRemoved,
  handleFriendshipRequestAccepted,
  handleFriendshipRequestSent,
  handleFriendActivity,
  handleFriendPresence,
} from '@/realtime/handlers/social';
import { useChatsStore } from '@/stores/chats';
import { useFriendsStore } from '@/stores/friends';
import { usePlayerStore } from '@/player/runtime/store';
import { useToastStore } from '@/stores/toast';
import * as queueApi from '@/api/queue';
import type { FriendshipPayload } from '@/types';

vi.mock('@/api/queue', () => ({
  fetchQueue: vi.fn(),
  addToQueue: vi.fn(),
  removeFromQueue: vi.fn(),
  movePending: vi.fn(),
}));

const fetchQueueMock = vi.mocked(queueApi.fetchQueue);

const friendship = (senderId: number, receiverId: number, status = 'PENDING'): FriendshipPayload => ({
  id: 5,
  sender: { id: senderId, name: `user-${senderId}`, avatar_url: null, current_snapshot: null },
  receiver: { id: receiverId, name: `user-${receiverId}`, avatar_url: null, current_snapshot: null },
  status,
  created_at: null,
});

describe('realtime/handlers/social', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it('request.sent: заявка попадает в incoming + тост', () => {
    const store = useFriendsStore();
    const toast = useToastStore();
    store.loaded = true;

    handleFriendshipRequestSent({ friendship: friendship(9, 1) });

    expect(store.incoming.map((e) => e.user.id)).toEqual([9]);
    expect(toast.toast?.title).toBe('user-9');
    expect(toast.toast?.who).toBe('заявка в друзья');
  });

  it('request.sent без friendship игнорируется', () => {
    const store = useFriendsStore();
    store.loaded = true;
    handleFriendshipRequestSent({ friendship: null as never });
    expect(store.incoming).toHaveLength(0);
  });

  it('request.accepted: убирает из outgoing, добавляет в friends + тост', () => {
    const store = useFriendsStore();
    const toast = useToastStore();
    store.loaded = true;
    store.outgoing = [{ user: friendship(7, 1).sender, live: null, watching: false, playing: null }];

    handleFriendshipRequestAccepted({ friendship: friendship(7, 1, 'ACCEPTED') });

    expect(store.outgoing).toHaveLength(0);
    expect(store.friends.map((e) => e.user.id)).toEqual([7]);
    expect(toast.toast?.who).toBe('принял заявку');
  });

  it('friendship.removed: убирает из друзей и заявок без тоста', () => {
    const store = useFriendsStore();
    const toast = useToastStore();
    store.loaded = true;
    store.friends = [
      { user: { id: 4, name: 'Аня', avatar_url: null, current_snapshot: null }, live: null, watching: false, playing: null },
    ];
    store.outgoing = [
      { user: { id: 5, name: 'Катя', avatar_url: null, current_snapshot: null }, live: null, watching: false, playing: null },
    ];

    const chats = useChatsStore();
    chats.conversations = [{
      peer: { id: 4, name: 'Аня', avatar_url: null, is_online: true, last_seen_at: null },
      last_message: null,
      unread_count: 2,
    }];
    chats.setThread(4, []);
    chats.viewingPeerId = 4;
    chats.noteTyping(4);
    chats.readByPeer = { 4: 10 };

    handleFriendshipRemoved({ user_id: 4, status: 'ACCEPTED' });
    handleFriendshipRemoved({ user_id: '5' as unknown as number, status: 'PENDING' });

    expect(store.friends).toHaveLength(0);
    expect(store.outgoing).toHaveLength(0);
    expect(store.removedUserIds).toEqual([4, 5]);
    expect(toast.toast).toBeNull();
    expect(chats.conversations).toHaveLength(0);
    expect(chats.threadOf(4)).toEqual([]);
    expect(chats.viewingPeerId).toBeNull();
    expect(chats.isTyping(4)).toBe(false);
    expect(chats.readByPeer[4]).toBeUndefined();
    expect(chats.removedPeerId).toBe(5);
  });

  it('friendship.removed до загрузки списков ничего не трогает', () => {
    const store = useFriendsStore();
    store.loaded = false;
    store.friends = [
      {
        user: { id: 4, name: 'Аня', avatar_url: null, current_snapshot: null },
        live: null,
        watching: false, playing: null,
      },
    ];

    handleFriendshipRemoved({ user_id: 4, status: 'ACCEPTED' });

    expect(store.friends).toHaveLength(1);
    expect(store.removedUserIds).toHaveLength(0);
  });

  it('friend.queue.item.added: тост + рефетч очереди', async () => {
    fetchQueueMock.mockResolvedValue([]);
    const toast = useToastStore();

    handleFriendQueueItemAdded({
      added_by: { id: 9, name: 'Никита' },
      item: { source_id: '1', title: 'Радиотишина', artists: ['завтра'] },
    });

    expect(toast.toast?.title).toBe('Радиотишина');
    expect(toast.toast?.who).toContain('Никита');
    await vi.waitFor(() => expect(fetchQueueMock).toHaveBeenCalled());
    expect(usePlayerStore().queueLoaded).toBe(true);
  });

  it('friend.activity оставляет снапшот на паузе и гасит пустой плеер', () => {
    const store = useFriendsStore();
    store.friends = [{
      user: {
        id: 9,
        name: 'Никита',
        avatar_url: null,
        current_snapshot: null,
        is_online: true,
      },
      live: null,
      watching: false,
      playing: null,
    }];
    const snapshot = {
      type: 'track' as const,
      source_type: 'yandex_music' as const,
      source_id: '1',
      title: 'Радиотишина',
      artists: [{ name: 'завтра' }],
      duration_ms: null,
      cover_url: null,
      album: null,
      stream_url: null,
    };
    handleFriendActivity({ user_id: 9, is_playing: true, snapshot });
    expect(store.friends[0]?.user.current_snapshot).toMatchObject({ title: 'Радиотишина' });
    handleFriendActivity({ user_id: 9, is_playing: false, snapshot });
    expect(store.friends[0]?.user.current_snapshot).toMatchObject({ title: 'Радиотишина' });
    expect(store.friends[0]?.playing).toBe(false);
    expect(store.friends[0]?.live).toBe('Радиотишина · завтра');
    handleFriendActivity({ user_id: 9, is_playing: false, snapshot: null });
    expect(store.friends[0]?.user.current_snapshot).toBeNull();
    expect(store.friends[0]?.live).toBeNull();
  });

  it('friend.online ставит онлайн в заявке и в чате, строковый user_id тоже', () => {
    const friends = useFriendsStore();
    const chats = useChatsStore();
    friends.loaded = true;
    friends.incoming = [{
      user: { id: 9, name: 'Аня', avatar_url: null, current_snapshot: null, is_online: false },
      live: null,
      watching: false,
      playing: null,
    }];
    chats.conversations = [{
      peer: { id: 9, name: 'Аня', avatar_url: null, is_online: false, last_seen_at: null },
      last_message: null,
      unread_count: 0,
    }];

    handleFriendPresence({ user_id: '9' } as never, true);

    expect(friends.isUserOnline(9)).toBe(true);
    expect(friends.incoming[0]?.user.is_online).toBe(true);
    expect(chats.conversations[0]?.peer.is_online).toBe(true);

    handleFriendPresence({ user_id: 9 }, false);
    expect(friends.isUserOnline(9)).toBe(false);
    expect(friends.incoming[0]?.user.is_online).toBe(false);
  });
});
