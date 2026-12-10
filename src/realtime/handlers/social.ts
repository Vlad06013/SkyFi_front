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
  notifySocial(payload.friendship.sender.name, 'заявка в друзья', { to: 'friends' });
}

/** friendship.request.accepted (api.md §17): мою заявку приняли — outgoing → friends + тост. */
export function handleFriendshipRequestAccepted(payload: FriendshipEventPayload) {
  if (!payload?.friendship) return;
  useFriendsStore().applyRequestAccepted(payload.friendship);
  useToastStore().show(payload.friendship.receiver.name, 'принял заявку');
  notifySocial(payload.friendship.receiver.name, 'принял заявку', { to: 'friends' });
}

/** friendship.removed (api.md §17): связь снята. Списки обновляем, тост и шторка не нужны. */
export function handleFriendshipRemoved(payload: FriendshipRemovedPayload) {
  if (typeof payload?.user_id !== 'number') return;
  useFriendsStore().applyRemoved(payload.user_id);
}

/** friend.queue.item.added (api.md §17): друг добавил в мою очередь. */
export function handleFriendQueueItemAdded(payload: FriendQueueItemAddedPayload) {
  if (!payload?.item) return;
  const name = payload.added_by?.name ?? 'Друг';
  useToastStore().show(payload.item.title, `${name} добавил в очередь`);
  notifySocial(payload.item.title, `${name} добавил в очередь`, { to: 'queue' });
  void usePlayerStore().refreshQueue();
}

/** friend.online / friend.offline: один статус для списков, деталки и чатов. */
export function handleFriendPresence(payload: FriendPresencePayload, online: boolean) {
  if (typeof payload?.user_id !== 'number') return;
  useFriendsStore().setOnline(payload.user_id, online);
  useChatsStore().setPeerOnline(payload.user_id, online);
}

/** friend.activity (api.md §17): что слушает друг, в личный канал. */
export function handleFriendActivity(payload: FriendActivityPayload) {
  if (typeof payload?.user_id !== 'number') return;
  useFriendsStore().applyFriendActivity(payload.user_id, payload.is_playing === true, payload.snapshot ?? null);
}
