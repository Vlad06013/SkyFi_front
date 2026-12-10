import { ref, watch } from 'vue';
import { useAppStore } from '@/stores/app';
import { useAuthStore } from '@/stores/auth';
import { useOnlineStore } from '@/stores/online';
import { useYandexStore } from '@/stores/yandex';

/** Висит, пока не смахнут. Сброс — на выходе из аккаунта. */
export const yandexNoticeOpen = ref(false);

let bound = false;
let dismissed = false;
let checked = false;

/** После входа: если Яндекс не подключён, показать верхнее уведомление. */
export function bindYandexNotice(): void {
  if (bound) return;
  bound = true;
  const app = useAppStore();
  const auth = useAuthStore();
  const online = useOnlineStore();
  const yandex = useYandexStore();

  watch(
    () => [auth.isAuthed, app.phase, online.isOnline] as const,
    async ([authed, phase, net]) => {
      if (!authed) {
        yandexNoticeOpen.value = false;
        dismissed = false;
        checked = false;
        return;
      }
      if (phase !== 'ready' || dismissed || checked || net !== true) return;
      checked = true;
      try {
        if (yandex.connected === null) await yandex.refresh();
      } catch {
        checked = false;
        return;
      }
      if (!auth.isAuthed || dismissed) return;
      yandexNoticeOpen.value = yandex.connected === false;
    },
    { immediate: true },
  );

  watch(() => yandex.connected, (connected) => {
    if (connected === true) yandexNoticeOpen.value = false;
  });
}

export function dismissYandexNotice(): void {
  dismissed = true;
  yandexNoticeOpen.value = false;
}
