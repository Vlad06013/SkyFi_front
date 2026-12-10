import { notifySocial } from '@/lib/notify';
import { useFriendsStore } from '@/stores/friends';
import { usePlayerStore } from '@/stores/player';
import { useToastStore } from '@/stores/toast';
import { useChatsStore } from '@/stores/chats';
import type {
  FriendActivityPayload,
  FriendPresencePayload,
  FriendQueueItemAddedPayload,
  FriendshipEventPayload,
  FriendshipRemovedPayload,
} from '@/types/realtime';

/** friendship.request.sent (api.md §17): заявка мне — incoming + тост. */
export function handleFriendshipRequestSent(payload: FriendshipEventPayload) {
  if (!payload?.friendship) return;
  useFriendsStore().applyRequestSent(payload.friendship);
  useToastStore().show(payload.friendship.sender.name, 'заявка в друзья');
  notifySocial();
}

/** friendship.request.accepted (api.md §17): мою заявку приняли — outgoing → friends + тост. */
export function handleFriendshipRequestAccepted(payload: FriendshipEventPayload) {
  if (!payload?.friendship) return;
  useFriendsStore().applyRequestAccepted(payload.friendship);
  useToastStore().show(payload.friendship.receiver.name, 'принял заявку');
  notifySocial();
}

/** friendship.removed (api.md §17): связь снята, чат с этим человеком удалён.
 *  Списки и переписку обновляем, тост и шторка не нужны. */
export function handleFriendshipRemoved(payload: FriendshipRemovedPayload) {
  const userId = presenceUserId(payload?.user_id);
  if (userId == null) return;
  useFriendsStore().applyRemoved(userId);
  useChatsStore().dropPeer(userId);
}

/** friend.queue.item.added (api.md §17): друг добавил в мою очередь. */
export function handleFriendQueueItemAdded(payload: FriendQueueItemAddedPayload) {
  if (!payload?.item) return;
  const name = payload.added_by?.name ?? 'Друг';
  useToastStore().show(payload.item.title, `${name} добавил в очередь`);
  notifySocial();
  void usePlayerStore().refreshQueue();
}

function presenceUserId(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/** friend.online / friend.offline: один статус для списков, деталки и чатов. */
export function handleFriendPresence(payload: FriendPresencePayload, online: boolean) {
  const userId = presenceUserId(payload?.user_id);
  if (userId == null) return;
  useFriendsStore().setOnline(userId, online);
  useChatsStore().setPeerOnline(userId, online);
}

/** friend.activity (api.md §17): что слушает друг, в личный канал. */
export function handleFriendActivity(payload: FriendActivityPayload) {
  if (typeof payload?.user_id !== 'number') return;
  useFriendsStore().applyFriendActivity(payload.user_id, payload.is_playing === true, payload.snapshot ?? null);
}
