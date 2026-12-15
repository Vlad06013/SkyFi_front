import { readonly, ref, watch } from 'vue';
import Echo from 'laravel-echo';
import { endpointKind } from '@/lib/endpoints';
import { recordNetEvent } from '@/lib/net-log';
import { createEcho } from '@/realtime/echo';
import { createRouter } from '@/realtime/router';
import {
  handleDeviceChanged,
  handleDeviceConnected,
  handleDeviceDisconnected,
} from '@/realtime/handlers/devices';
import {
  handlePlaybackQueueUpdated,
  handlePlaybackStateUpdated,
  handleWaveUpdated,
} from '@/realtime/handlers/playback';
import { applyExtractUpdate } from '@/realtime/handlers/extract';
import {
  handleChatMessageDeleted,
  handleChatMessageEdited,
  handleChatMessageNew,
  handleChatReactionRemoved,
  handleChatReactionSet,
  handleChatRead,
  handleChatTyping,
} from '@/realtime/handlers/chats';
import {
  handleFriendActivity,
  handleFriendPresence,
  handleFriendQueueItemAdded,
  handleFriendshipRemoved,
  handleFriendshipRequestAccepted,
  handleFriendshipRequestSent,
} from '@/realtime/handlers/social';
import { useAuthStore } from '@/stores/auth';
import { useDevicesStore } from '@/stores/devices';
import { useOnlineStore } from '@/stores/online';
import type {
  FriendQueueItemAddedPayload,
  FriendshipEventPayload,
  FriendshipRemovedPayload,
  PlaybackDeviceChangedPayload,
  PlaybackDeviceConnectedPayload,
  PlaybackDeviceDisconnectedPayload,
  ChatMessageDeletedPayload,
  ChatMessageEditedPayload,
  ChatMessageNewPayload,
  ChatReactionRemovedPayload,
  ChatReactionSetPayload,
  ChatReadEventPayload,
  ChatTypingPayload,
  FriendActivityPayload,
  FriendPresencePayload,
  PlaybackQueueUpdatedPayload,
  PlaybackStateUpdatedPayload,
  WaveUpdatedPayload,
} from '@/types/realtime';
import type { VideoAudioExtract } from '@/types';

export type RealtimeStatus = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'offline';

const status = ref<RealtimeStatus>('idle');

let echo: Echo<'reverb'> | null = null;
let wasConnected = false;
/** Смена домашняя/внешка рвёт сокет: после нового connect плеер должен забрать стейт. */
let resyncOnConnect = false;
/** Какой device.{uuid} канал уже подписан (presence-привязка, api.md §17). */
let deviceChannelUuid: string | null = null;
const reconnectHandlers = new Set<() => void>();

export const realtimeStatus = readonly(status);

/** Подписка на восстановление соединения (плеер сделает GET /player, api.md §17). */
export function onRealtimeReconnect(handler: () => void): () => void {
  reconnectHandlers.add(handler);
  return () => reconnectHandlers.delete(handler);
}

function subscribeOwnChannel(userId: number) {
  if (!echo) return;
  const channel = echo.private(`App.Models.User.${userId}`);
  const devices = useDevicesStore();
  const router = createRouter({ getMyOriginIds: () => [devices.myDeviceUuid] });
  router.listen<PlaybackDeviceConnectedPayload>(channel, '.playback.device.connected', { echo: true }, handleDeviceConnected);
  router.listen<PlaybackDeviceChangedPayload>(channel, '.playback.device.changed', { echo: true }, handleDeviceChanged);
  router.listen<PlaybackDeviceDisconnectedPayload>(
    channel,
    '.playback.device.disconnected',
    { echo: true, dedup: true },
    handleDeviceDisconnected,
  );
  router.listen<FriendshipEventPayload>(channel, '.friendship.request.sent', {}, handleFriendshipRequestSent);
  router.listen<FriendshipEventPayload>(channel, '.friendship.request.accepted', {}, handleFriendshipRequestAccepted);
  router.listen<FriendshipRemovedPayload>(channel, '.friendship.removed', {}, handleFriendshipRemoved);
  router.listen<FriendQueueItemAddedPayload>(channel, '.friend.queue.item.added', {}, handleFriendQueueItemAdded);
  router.listen<FriendActivityPayload>(channel, '.friend.activity', {}, handleFriendActivity);
  router.listen<FriendPresencePayload>(channel, '.friend.online', {}, (payload) => handleFriendPresence(payload, true));
  router.listen<FriendPresencePayload>(channel, '.friend.offline', {}, (payload) => handleFriendPresence(payload, false));
  router.listen<ChatMessageNewPayload>(channel, '.chat.message.new', {}, handleChatMessageNew);
  router.listen<ChatMessageEditedPayload>(channel, '.chat.message.edited', {}, handleChatMessageEdited);
  router.listen<ChatMessageDeletedPayload>(channel, '.chat.message.deleted', {}, handleChatMessageDeleted);
  router.listen<ChatReactionSetPayload>(channel, '.chat.reaction.set', {}, handleChatReactionSet);
  router.listen<ChatReactionRemovedPayload>(channel, '.chat.reaction.removed', {}, handleChatReactionRemoved);
  router.listen<ChatReadEventPayload>(channel, '.chat.read', {}, handleChatRead);
  router.listen<ChatTypingPayload>(channel, '.chat.typing', {}, handleChatTyping);
  // Плеер: стейт (version-gate в сторе), очередь (тост + рефетч), окно волны (рефетч целиком).
  router.listen<PlaybackStateUpdatedPayload>(channel, '.playback.state.updated', { echo: true, dedup: true }, handlePlaybackStateUpdated);
  router.listen<PlaybackQueueUpdatedPayload>(channel, '.playback.queue.updated', { echo: true, dedup: true }, handlePlaybackQueueUpdated);
  // Эхо не глушим (api.md §17): догрузка от play-хука приходит с null-полями,
  // и инициатор play тоже заменяет свою копию окна.
  router.listen<WaveUpdatedPayload>(channel, '.playback.wave.updated', {}, handleWaveUpdated);
  router.listen<VideoAudioExtract>(channel, '.upload.extract.updated', {}, (job) => applyExtractUpdate(job));
}

/**
 * Подписка на персональный канал устройства `device.{uuid}`: факт
 * подписки = привязка сокета к устройству (presence, api.md §17).
 * Подписываемся, когда сессия жива (registered: токен выдан с устройством)
 * и uuid гидрирован — иначе канала у юзера ещё нет. Событий в канал
 * не шлётся.
 * Провал подписки (auth/сеть) = бэк не видит устройство и через грейс
 * сам ставит стоп: гард сбрасываем, ретрай по таймеру и на следующем
 * коннекте; исход пишем в журнал сети — на телефоне это единственный
 * способ увидеть, что presence не встал.
 */
let deviceSubscribeRetry: ReturnType<typeof setTimeout> | null = null;

function subscribeDeviceChannel() {
  if (!echo) return;
  const uuid = useDevicesStore().myDeviceUuid;
  if (!uuid || deviceChannelUuid === uuid) return;
  deviceChannelUuid = uuid;
  const channel = echo.private(`device.${uuid}`);
  channel.subscribed(() => {
    if (deviceSubscribeRetry) {
      clearTimeout(deviceSubscribeRetry);
      deviceSubscribeRetry = null;
    }
    recordNetEvent('presence', `device.${uuid} подписан`);
  });
  channel.error((cause: unknown) => {
    deviceChannelUuid = null;
    recordNetEvent('presence', `device.${uuid} подписка не удалась: ${cause instanceof Error ? cause.message : String(cause)}`);
    if (deviceSubscribeRetry) clearTimeout(deviceSubscribeRetry);
    deviceSubscribeRetry = setTimeout(() => {
      deviceSubscribeRetry = null;
      subscribeDeviceChannel();
    }, 10_000);
  });
}

/** Подключение и подписка на свой канал. Повторный вызов — no-op. */
export function startRealtime(userId: number) {
  if (echo) return;
  status.value = 'connecting';
  try {
    echo = createEcho();
  } catch (cause) {
    // Например, не задан VITE_REVERB_APP_KEY — не должно убивать приложение молча.
    console.error('[realtime] не удалось создать Echo:', cause);
    status.value = 'idle';
    return;
  }
  const instance = echo;
  const connection = instance.connector.pusher.connection;
  const online = useOnlineStore();
  // События уже остановленного сокета (logout/restart) не трогают онлайн-стейт.
  const alive = () => echo === instance;
  connection.bind('connected', () => {
    if (!alive()) return;
    console.info(`[realtime] соединение установлено (user ${userId})`);
    if (!wasConnected) subscribeOwnChannel(userId);
    subscribeDeviceChannel();
    if (wasConnected || resyncOnConnect) reconnectHandlers.forEach((handler) => handler());
    resyncOnConnect = false;
    wasConnected = true;
    status.value = 'connected';
    online.noteSocketConnected();
  });
  connection.bind('disconnected', () => {
    if (!alive()) return;
    console.warn('[realtime] соединение разорвано');
    status.value = wasConnected ? 'reconnecting' : 'offline';
    online.noteSocketDisconnected();
  });
  connection.bind('unavailable', () => {
    if (!alive()) return;
    console.warn('[realtime] сервер недоступен (unavailable)');
    status.value = 'offline';
    void online.noteSocketFailed('unavailable');
  });
  connection.bind('failed', () => {
    if (!alive()) return;
    console.error('[realtime] соединение не удалось (failed)');
    status.value = 'offline';
    void online.noteSocketFailed('failed');
  });
  connection.bind('error', (payload: unknown) => {
    if (!alive()) return;
    online.noteSocketTransportError(socketErrorDetail(payload));
  });
}

function socketErrorDetail(payload: unknown): string {
  if (payload instanceof Error) return payload.message;
  if (typeof payload === 'object' && payload && 'error' in payload) {
    const error = (payload as { error: unknown }).error;
    if (error instanceof Error) return error.message;
    if (typeof error === 'string') return error;
  }
  return '';
}

/** Рестарт соединения (force-offline детектор, смена endpoint уже через watch ниже). */
export function restartRealtime() {
  const auth = useAuthStore();
  const userId = auth.user?.id;
  if (!auth.isAuthed || userId == null || !echo) return;
  resyncOnConnect = wasConnected;
  stopRealtime();
  startRealtime(userId);
}

export function stopRealtime() {
  if (!echo) return;
  const dying = echo;
  // Сначала отвязываем инстанс: disconnect шлёт disconnected синхронно,
  // и это событие не должно планировать офлайн (см. alive() в startRealtime).
  echo = null;
  wasConnected = false;
  deviceChannelUuid = null;
  if (deviceSubscribeRetry) {
    clearTimeout(deviceSubscribeRetry);
    deviceSubscribeRetry = null;
  }
  status.value = 'idle';
  dying.disconnect();
}

/**
 * Жизненный цикл слоя по сессии: есть auth — подключаемся; logout/
 * сброс сессии — рвём соединение. Presence устройства живёт рядом
 * (stores/devices.bindPresence), оба стартуют из main.ts после bootstrap.
 */
export function bindSessionRealtime() {
  const auth = useAuthStore();
  watch(
    () => auth.isAuthed,
    (authed) => {
      const userId = auth.user?.id;
      if (authed && userId != null) startRealtime(userId);
      else {
        stopRealtime();
        // Намеренный стоп — не обрыв: иначе логин остаётся в офлайне.
        useOnlineStore().noteSessionEnded();
      }
    },
    { immediate: true },
  );
  // Сессия живёт, пока жив токен: как только uuid гидрирован и сессия
  // помечена активной — привязываем сокет к устройству (presence).
  const devices = useDevicesStore();
  watch(
    () => [devices.myDeviceUuid, devices.registered] as const,
    ([uuid, registered]) => {
      if (uuid && registered) subscribeDeviceChannel();
    },
    { immediate: true },
  );
  watch(endpointKind, () => {
    restartRealtime();
  });
}
