import { http } from '@/api/http';
import type { EchoFields, PlayerDevice, PlayerStatePayload, RegisterPushTokenResult } from '@/types';

/** data ответа GET /player/devices (api.md §4): объект с ключом, не плоский список. */
interface DevicesPayload {
  devices: PlayerDevice[];
}

/** Список устройств-сессий: все сессии пользователя, офлайн помечается is_online (api.md §4). Роута создания устройства нет — сессия начинается телом device в register/login. */
export function fetchDevices() {
  return http.get<DevicesPayload>('player/devices').then((payload) => payload.devices);
}

/** Смена активного устройства (api.md §4). `{device}` в пути — device_uuid; эхо — телом. */
export function activateDevice(deviceUuid: string, echo: EchoFields) {
  return http.patch<PlayerStatePayload>(`player/devices/${deviceUuid}/activate`, echo);
}

/** Удаление сессии (api.md §4): устройство и его токен; была активной — воспроизведение останавливается. `{device}` в пути — device_uuid; эхо-поля — телом. */
export function removeDevice(deviceUuid: string, echo: EchoFields) {
  return http.delete<{ message: string }>(`player/devices/${deviceUuid}`, { data: echo });
}

/** FCM-токен устройства (api.md §4). Повтор с тем же uuid обновляет токен. */
export function registerPushToken(deviceUuid: string, fcmToken: string) {
  return http.post<RegisterPushTokenResult>('player/devices/push-token', {
    device_uuid: deviceUuid,
    fcm_token: fcmToken,
  });
}
