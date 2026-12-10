import type { ChatMessage, FriendshipPayload, PlayerStateView, PlayerStatePayload, PlayerDevice } from '@/types/api';
import type { AnySnapshot } from '@/types/snapshots';

/** Payload ивентов сокетов (api.md §17, contracts.md «Сокеты»). */

/** playback.state.updated: state/queue — тот же JSON, что GET /player. */
export interface PlaybackStateUpdatedPayload {
  state: PlayerStateView;
  queue: PlayerStatePayload['queue'];
  origin_device_id: string | null;
  command_id: string | null;
}

export interface PlaybackQueueUpdatedPayload {
  /** Полный снапшот добавленного элемента (тост «добавлено»); null при remove/reorder — очередь перечитывают целиком. */
  item: AnySnapshot | null;
  origin_device_id: string | null;
  command_id: string | null;
}

/** playback.wave.updated (api.md §17): окно выросло — GET /wave и замена
 * копии, воспроизведение не трогаем. Эхо не глушится: поля могут быть null. */
export interface WaveUpdatedPayload {
  origin_device_id: string | null;
  command_id: string | null;
}

export interface FriendQueueItemAddedPayload {
  added_by: { id: number; name: string };
  item: { source_id: string; title: string; artists: string[] };
}

export interface PlaybackDeviceConnectedPayload {
  device: PlayerDevice;
  origin_device_id: string | null;
}

export interface PlaybackDeviceChangedPayload {
  device_uuid: string;
  origin_device_id: string | null;
}

export interface PlaybackDeviceDisconnectedPayload {
  device_uuid: string;
  device_name: string;
  origin_device_id: string | null;
  command_id: string | null;
}

/** friend.online / friend.offline (api.md §17): user_id — друг. */
export interface FriendPresencePayload {
  user_id: number;
}

/** friend.activity (api.md §17): друг слушает сейчас, в личный канал.
 * Подписка на friends.{id} для этого не нужна. */
export interface FriendActivityPayload {
  user_id: number;
  is_playing: boolean;
  snapshot: AnySnapshot | null;
}

export interface ChatMessageNewPayload {
  message: ChatMessage;
}

export interface ChatMessageEditedPayload {
  message_id: number;
  text: string;
  edited_at: string;
}

export interface ChatMessageDeletedPayload {
  message_id: number;
}

export interface ChatReactionSetPayload {
  message_id: number;
  user: { id: number; name: string };
  emoji: string;
}

export interface ChatReactionRemovedPayload {
  message_id: number;
  user_id: number;
}

export interface ChatReadEventPayload {
  peer_id: number;
  last_read_message_id: number | null;
}

export interface ChatTypingPayload {
  user_id: number;
}

/** friendship.request.sent/accepted (api.md §17). На проводе дружба
 *  обёрнута в ключ (curl 2026-11-20), api.md рисует её «целиком». */
export interface FriendshipEventPayload {
  friendship: FriendshipPayload;
}

/** friendship.removed (api.md §17). user_id — собеседник, которого убрать;
 * status — какой была связь (ACCEPTED — друг, PENDING — заявка). */
export interface FriendshipRemovedPayload {
  user_id: number;
  status: string;
}
