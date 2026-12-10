import { notifySocial } from '@/lib/notify';
import { useAuthStore } from '@/stores/auth';
import { useChatsStore } from '@/stores/chats';
import { useToastStore } from '@/stores/toast';
import type {
  ChatMessageDeletedPayload,
  ChatMessageEditedPayload,
  ChatMessageNewPayload,
  ChatReactionRemovedPayload,
  ChatReactionSetPayload,
  ChatReadEventPayload,
  ChatTypingPayload,
} from '@/types/realtime';

function preview(payload: ChatMessageNewPayload): string {
  const message = payload.message;
  const text = message.text?.trim();
  if (text) return text;
  if (message.snapshot) return `Поделился: «${message.snapshot.title}»`;
  return 'Новое сообщение';
}

/** chat.message.new: лента, бейдж и тост. Свои эхо только сверяют ленту. */
export function handleChatMessageNew(payload: ChatMessageNewPayload) {
  const message = payload?.message;
  if (!message?.sender) return;
  const chats = useChatsStore();
  const seen = chats.viewingPeerId === message.sender.id
    && typeof document !== 'undefined'
    && document.visibilityState !== 'hidden';
  chats.incoming(message);
  const me = useAuthStore().user?.id;
  if (!me || message.sender.id === me || seen) return;
  const body = preview(payload);
  useToastStore().show(message.sender.name, body);
  notifySocial(message.sender.name, body, { to: 'chat', peerId: message.sender.id });
}

export function handleChatMessageEdited(payload: ChatMessageEditedPayload) {
  if (typeof payload?.message_id !== 'number' || typeof payload.text !== 'string') return;
  useChatsStore().edited(payload.message_id, payload.text, payload.edited_at);
}

export function handleChatMessageDeleted(payload: ChatMessageDeletedPayload) {
  if (typeof payload?.message_id !== 'number') return;
  useChatsStore().deleted(payload.message_id);
}

export function handleChatReactionSet(payload: ChatReactionSetPayload) {
  if (typeof payload?.message_id !== 'number' || !payload.user || typeof payload.emoji !== 'string') return;
  useChatsStore().reactionSet(payload.message_id, payload.user, payload.emoji);
}

export function handleChatReactionRemoved(payload: ChatReactionRemovedPayload) {
  if (typeof payload?.message_id !== 'number' || typeof payload.user_id !== 'number') return;
  useChatsStore().reactionRemoved(payload.message_id, payload.user_id);
}

/** chat.read приходит собеседнику: peer_id — кто прочитал. */
export function handleChatRead(payload: ChatReadEventPayload) {
  if (typeof payload?.peer_id !== 'number') return;
  useChatsStore().peerRead(payload.peer_id, payload.last_read_message_id ?? null);
}

/** chat.typing: «печатает…» на несколько секунд, повтора с сервера нет. */
export function handleChatTyping(payload: ChatTypingPayload) {
  if (typeof payload?.user_id !== 'number') return;
  if (payload.user_id === useAuthStore().user?.id) return;
  useChatsStore().noteTyping(payload.user_id);
}
