import { http } from '@/api/http';
import type { AppUpdatePayload } from '@/types/app-update';

/** Есть ли более новый бандл или оболочка (api.md §19). null — ставить нечего.
 *  shell null — версию оболочки не удалось узнать: шлём бандл-проверку без
 *  apk=1, иначе бэк предложил бы оболочку по выдуманной «очень старой»
 *  версии (оффер APK повторялся бы, хотя оболочка уже актуальна). */
export function fetchAppUpdate(current: string, shell: string | null, platform: string) {
  return http.get<AppUpdatePayload | null>('app-updates/check', {
    params: {
      platform,
      current,
      // ...(shell != null ? { shell, apk: 1 } : {}),
      ...(shell ? { shell } : {}),
      ...(platform === 'android' && shell ? { apk: 1 } : {}),
    },
  });
}
