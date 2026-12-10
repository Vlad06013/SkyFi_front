import { Capacitor } from '@capacitor/core';
import { LocalNotifications } from '@capacitor/local-notifications';
import { PushNotifications } from '@capacitor/push-notifications';
import type { PushNotificationSchema } from '@capacitor/push-notifications';
import { watch } from 'vue';
import type { Router } from 'vue-router';
import { registerPushToken } from '@/api/devices';
import { ensureDevice } from '@/lib/device';
import { openSocialTarget, type SocialTarget } from '@/lib/notify';
import { useAuthStore } from '@/stores/auth';
import { useChatsStore } from '@/stores/chats';

/**
 * FCM на Android (дев и прод). Каналы шторки — chat и friends (api.md §13).
 * Токен уходит на POST /player/devices/push-token при старте и на ротации.
 * Системный показ в фоне делает Firebase. На экране плагин сам баннер не
 * ставит: рисуем локальное уведомление, кроме чата, который уже открыт.
 */

const ICON = 'ic_stat_skyfi';
const ICON_COLOR = '#1ED760';

export type PushTarget =
  | { to: 'chat'; peerId: number }
  | { to: 'friend'; userId: number };

let started = false;
let latestToken: string | null = null;
let postedToken: string | null = null;
let idSeq = 0;

function freshNotificationId(): number {
  idSeq = (idSeq + 1) % 100;
  return (Date.now() + idSeq) % 2_147_483_000;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object') return null;
  return value as Record<string, unknown>;
}

function idOf(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/** data FCM: type chat.message | friend.request, id приходят строками. */
export function parsePushData(data: unknown): PushTarget | null {
  const record = asRecord(data);
  if (!record) return null;
  if (record.type === 'chat.message') {
    const peerId = idOf(record.peer_id);
    if (peerId == null) return null;
    return { to: 'chat', peerId };
  }
  if (record.type === 'friend.request') {
    const userId = idOf(record.user_id);
    if (userId == null) return null;
    return { to: 'friend', userId };
  }
  return null;
}

/** Приложение на экране и этот чат уже открыт — баннер не нужен. */
export function shouldSuppressChatPush(
  peerId: number,
  state: {
    visible: boolean;
    routeName: string | symbol | null | undefined;
    routePeerId: unknown;
    viewingPeerId: number | null;
  },
): boolean {
  if (!state.visible) return false;
  if (state.viewingPeerId === peerId) return true;
  return state.routeName === 'chat' && idOf(state.routePeerId) === peerId;
}

function toSocial(target: PushTarget): SocialTarget {
  if (target.to === 'chat') return { to: 'chat', peerId: target.peerId };
  return { to: 'friend', userId: target.userId };
}

function chatState(router: Router) {
  const route = router.currentRoute.value;
  return {
    visible: typeof document === 'undefined' || document.visibilityState !== 'hidden',
    routeName: route.name,
    routePeerId: route.params.id,
    viewingPeerId: useChatsStore().viewingPeerId,
  };
}

async function publish(token: string): Promise<void> {
  latestToken = token;
  if (!useAuthStore().isAuthed || postedToken === token) return;
  try {
    const device = await ensureDevice();
    await registerPushToken(device.uuid, token);
    if (latestToken === token) postedToken = token;
  } catch {
    /* сеть или устройство ещё не привязано — повтор на входе и на ротации */
  }
}

function onReceived(router: Router, notification: PushNotificationSchema): void {
  const target = parsePushData(notification.data);
  if (!target) return;
  if (target.to === 'chat' && shouldSuppressChatPush(target.peerId, chatState(router))) {
    if (notification.id) {
      void PushNotifications.removeDeliveredNotifications({
        notifications: [notification],
      }).catch(() => undefined);
    }
    return;
  }
  const title = notification.title?.trim()
    || (target.to === 'chat' ? 'Сообщение' : 'Заявка в друзья');
  const body = notification.body?.trim()
    || (target.to === 'friend' ? 'Хочет добавить вас в друзья.' : '');
  void LocalNotifications.schedule({
    notifications: [{
      id: freshNotificationId(),
      title,
      body,
      channelId: target.to === 'chat' ? 'chat' : 'friends',
      smallIcon: ICON,
      iconColor: ICON_COLOR,
      extra: toSocial(target),
    }],
  }).catch(() => undefined);
}

function onTap(router: Router, data: unknown): void {
  const target = parsePushData(data);
  if (!target) return;
  void router.isReady().then(() => openSocialTarget(router, toSocial(target)));
}

/** Каналы, разрешение и подписка на токен. На вебе — no-op. */
export function initPushNotifications(router: Router): void {
  if (!Capacitor.isNativePlatform() || started) return;
  started = true;

  void PushNotifications.addListener('registration', (token) => {
    if (token.value) void publish(token.value);
  });
  void PushNotifications.addListener('registrationError', () => undefined);
  void PushNotifications.addListener('pushNotificationReceived', (notification) => {
    onReceived(router, notification);
  });
  void PushNotifications.addListener('pushNotificationActionPerformed', (action) => {
    if (action.actionId && action.actionId !== 'tap') return;
    onTap(router, action.notification?.data);
  });

  watch(
    () => useAuthStore().isAuthed,
    (authed) => {
      // Выход сносит сессию устройства. Тот же FCM-токен после нового входа надо отправить снова.
      if (!authed) {
        postedToken = null;
        return;
      }
      if (latestToken) void publish(latestToken);
    },
  );

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || !latestToken || postedToken === latestToken) return;
    void publish(latestToken);
  });

  void (async () => {
    try {
      await PushNotifications.createChannel({
        id: 'chat',
        name: 'Чаты',
        description: 'Сообщения',
        importance: 4,
        vibration: true,
        visibility: 1,
      });
      await PushNotifications.createChannel({
        id: 'friends',
        name: 'Друзья',
        description: 'Заявки в друзья',
        importance: 4,
        vibration: true,
        visibility: 1,
      });
      const permission = await PushNotifications.checkPermissions();
      if (permission.receive !== 'granted') {
        await PushNotifications.requestPermissions();
      }
      await PushNotifications.register();
    } catch {
      /* без Firebase токен не появится, сокетные тосты остаются */
    }
  })();
}
