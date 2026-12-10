import { http } from '@/api/http';
import type { AnySnapshot, ChatConversation, ChatMessage, ChatReadResult } from '@/types';

const PAGE = 30;

export interface ChatSendBody {
  text?: string;
  snapshot?: AnySnapshot;
  reply_to_id?: number;
  client_uuid?: string;
}

/** Переписки по активности (api.md §13, GET /chats). */
export function fetchChats(page = 1) {
  return http.get<ChatConversation[]>('chats', { params: { page, limit: PAGE } });
}

/** История с другом, свежие сверху (api.md §13). */
export function fetchChatMessages(userId: number, page = 1) {
  return http.get<ChatMessage[]>(`chats/${userId}/messages`, { params: { page, limit: PAGE } });
}

/**
 * Текст и/или снапшот. Не друзья — 404. client_uuid не плодит дубликаты.
 * Снапшот на проводе — плоский конверт в корне тела (`type`, `source_type`,
 * `source_id`, `title`, …), не объект `snapshot`. Без `type` бэк требует text.
 */
export function sendChatMessage(userId: number, body: ChatSendBody) {
  const { snapshot, ...rest } = body;
  return http.post<ChatMessage>(`chats/${userId}/messages`, snapshot ? { ...snapshot, ...rest } : rest);
}

/** «Печатает…» собеседнику. Шлём не чаще раза в ~3 с. */
export function notifyChatTyping(userId: number) {
  return http.post<{ message: string }>(`chats/${userId}/typing`, {});
}

/** Поднять вотермарку до конкретного входящего. */
export function markChatRead(userId: number, messageId: number) {
  return http.post<ChatReadResult>(`chats/${userId}/read`, { message_id: messageId });
}

/** Правка своего текста. */
export function editChatMessage(messageId: number, text: string) {
  return http.put<ChatMessage>(`chats/messages/${messageId}`, { text });
}

/** Удаление у обоих участников. */
export function deleteChatMessage(messageId: number) {
  return http.delete<ChatMessage>(`chats/messages/${messageId}`);
}

/** Своя реакция: повтор с другим emoji заменяет. */
export function setChatReaction(messageId: number, emoji: string) {
  return http.put<ChatMessage>(`chats/messages/${messageId}/reaction`, { emoji });
}

/** Снять свою реакцию. */
export function clearChatReaction(messageId: number) {
  return http.delete<ChatMessage>(`chats/messages/${messageId}/reaction`);
}

export const CHAT_PAGE = PAGE;
