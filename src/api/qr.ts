import { http } from '@/api/http';
import type { QrConfirmPayload, QrPreviewPayload, QrStartPayload, QrStatusPayload, DeviceInput } from '@/types';

/** Тело — профиль устройства B: бэк покажет его телефону перед подтверждением и создаст сессию при выдаче токена (api.md §3). */
export function startQrLogin(device: DeviceInput) {
  return http.post<QrStartPayload>('qr-login', { device });
}

/** Телефон (auth): профиль устройства B из кода для экрана «Войти на устройстве …?» (api.md §3). */
export function fetchQrPreview(code: string) {
  return http.get<QrPreviewPayload>(`qr-login/${encodeURIComponent(code)}/preview`);
}

export function fetchQrStatus(code: string) {
  return http.get<QrStatusPayload>(`qr-login/${encodeURIComponent(code)}`);
}

export function confirmQrLogin(code: string) {
  return http.post<QrConfirmPayload>('qr-login/confirm', { code });
}
