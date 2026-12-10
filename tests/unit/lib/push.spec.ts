import { nextTick } from 'vue';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import type { Router } from 'vue-router';

const listeners = new Map<string, (payload: unknown) => void>();

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => true, getPlatform: () => 'android' },
}));

vi.mock('@capacitor/push-notifications', () => ({
  PushNotifications: {
    addListener: vi.fn(async (name: string, cb: (payload: unknown) => void) => {
      listeners.set(name, cb);
      return { remove: vi.fn() };
    }),
    createChannel: vi.fn(async () => undefined),
    checkPermissions: vi.fn(async () => ({ receive: 'granted' })),
    requestPermissions: vi.fn(async () => ({ receive: 'granted' })),
    register: vi.fn(async () => undefined),
    removeDeliveredNotifications: vi.fn(async () => undefined),
  },
}));

vi.mock('@capacitor/local-notifications', () => ({
  LocalNotifications: {
    schedule: vi.fn(async () => undefined),
  },
}));

vi.mock('@/lib/device', () => ({
  ensureDevice: vi.fn(async () => ({ uuid: 'dev-1' })),
}));

vi.mock('@/api/devices', () => ({
  registerPushToken: vi.fn(async () => ({ message: 'ok', push_enabled: true })),
}));

import { PushNotifications } from '@capacitor/push-notifications';
import { LocalNotifications } from '@capacitor/local-notifications';
import { registerPushToken } from '@/api/devices';
import { initPushNotifications, parsePushData, shouldSuppressChatPush } from '@/lib/push';
import { useAuthStore } from '@/stores/auth';
import { useChatsStore } from '@/stores/chats';

const registerMock = vi.mocked(registerPushToken);
const scheduleMock = vi.mocked(LocalNotifications.schedule);
const removeMock = vi.mocked(PushNotifications.removeDeliveredNotifications);
const createChannelMock = vi.mocked(PushNotifications.createChannel);

function routerAt(name: string, id?: string) {
  const push = vi.fn();
  const path = id ? `/chats/${id}` : '/home';
  const route = {
    name,
    fullPath: path,
    params: (id ? { id } : {}) as Record<string, string>,
  };
  const router = {
    push,
    isReady: () => Promise.resolve(),
    currentRoute: { value: route },
  } as unknown as Router;
  return { router, push, route };
}

async function flush() {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
}

describe('lib/push', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    listeners.clear();
    vi.clearAllMocks();
  });

  it('разбирает data чата и заявки', () => {
    expect(parsePushData({ type: 'chat.message', peer_id: '9', message_id: '3' })).toEqual({
      to: 'chat',
      peerId: 9,
    });
    expect(parsePushData({ type: 'friend.request', user_id: '4' })).toEqual({
      to: 'friend',
      userId: 4,
    });
    expect(parsePushData({ type: 'other' })).toBeNull();
  });

  it('гасит чат только когда он уже открыт на экране', () => {
    const open = {
      visible: true,
      routeName: 'chat',
      routePeerId: '9',
      viewingPeerId: null,
    };
    expect(shouldSuppressChatPush(9, open)).toBe(true);
    expect(shouldSuppressChatPush(9, { ...open, visible: false })).toBe(false);
    expect(shouldSuppressChatPush(9, { ...open, routeName: 'home', routePeerId: undefined, viewingPeerId: 9 })).toBe(true);
    expect(shouldSuppressChatPush(8, open)).toBe(false);
  });

  it('регистрирует токен после входа, гасит открытый чат и открывает профиль по тапу', async () => {
    const { router, push, route } = routerAt('home');
    initPushNotifications(router);
    await flush();
    expect(createChannelMock).toHaveBeenCalledWith(expect.objectContaining({ id: 'chat' }));
    expect(createChannelMock).toHaveBeenCalledWith(expect.objectContaining({ id: 'friends' }));
    expect(PushNotifications.register).toHaveBeenCalled();

    listeners.get('registration')?.({ value: 'fcm-1' });
    await flush();
    expect(registerMock).not.toHaveBeenCalled();

    useAuthStore().user = { id: 1, name: 'Я', email: 'a@b.c', avatar_url: null };
    await nextTick();
    await flush();
    expect(registerMock).toHaveBeenCalledWith('dev-1', 'fcm-1');

    listeners.get('registration')?.({ value: 'fcm-2' });
    await flush();
    expect(registerMock).toHaveBeenCalledWith('dev-1', 'fcm-2');

    route.name = 'chat';
    route.params.id = '9';
    route.fullPath = '/chats/9';
    useChatsStore().viewingPeerId = 9;
    listeners.get('pushNotificationReceived')?.({
      id: 'n1',
      title: 'Аня',
      body: 'привет',
      data: { type: 'chat.message', peer_id: '9', message_id: '3' },
    });
    await flush();
    expect(scheduleMock).not.toHaveBeenCalled();
    expect(removeMock).toHaveBeenCalled();

    route.name = 'home';
    route.params = {};
    route.fullPath = '/home';
    useChatsStore().viewingPeerId = null;
    listeners.get('pushNotificationReceived')?.({
      id: 'n2',
      title: 'Аня',
      body: 'ещё',
      data: { type: 'chat.message', peer_id: '9', message_id: '4' },
    });
    await flush();
    expect(scheduleMock).toHaveBeenCalledWith(expect.objectContaining({
      notifications: [expect.objectContaining({ channelId: 'chat', extra: { to: 'chat', peerId: 9 } })],
    }));

    listeners.get('pushNotificationActionPerformed')?.({
      actionId: 'tap',
      notification: { id: 'n3', data: { type: 'friend.request', user_id: '4' } },
    });
    await flush();
    expect(push).toHaveBeenCalledWith('/friends/4');
  });
});
