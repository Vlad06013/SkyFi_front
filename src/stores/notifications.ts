import { defineStore } from 'pinia';
import { computed, ref, watch } from 'vue';
import { fetchShares } from '@/api/shares';
import { useAuthStore } from '@/stores/auth';
import { useFriendsStore } from '@/stores/friends';
import type { AnySnapshot } from '@/types';

/** Входящая шара для панели: то, что приходит в GET /shares + флаг непрочитанности. */
export interface ShareNotice {
  id: number;
  senderName: string;
  snapshot: AnySnapshot;
  unread: boolean;
}

export const useNotificationsStore = defineStore('notifications', () => {
  const open = ref(false);
  const shares = ref<ShareNotice[]>([]);
  /** Первичная загрузка GET /shares прошла (неудача сбрасывает — повторим). */
  const sharesLoaded = ref(false);

  const friends = useFriendsStore();
  /** Входящие заявки живут в friends store (incoming) — дублировать не будем. */
  const requests = computed(() => friends.incoming);

  const unreadCount = computed(
    () => requests.value.length + shares.value.filter((share) => share.unread).length,
  );
  const hasUnread = computed(() => unreadCount.value > 0);

  /**
   * Ленивая загрузка шаров: только при открытии панели (NotificationPanel
   * зовёт ensure) и при входе/возврате онлайна. На старте приложения НЕ
   * грузим: свежие шары прилетают сокетом share.sent (prependShare), а
   * стартовый список всё равно маппится с unread=false — в бейдж не даёт.
   */
  let ensurePromise: Promise<void> | null = null;

  function ensure() {
    if (sharesLoaded.value) return;
    ensurePromise ??= fetchShares()
      .then((items) => {
        shares.value = items.map((item) => ({
          id: item.id,
          senderName: item.sender.name,
          snapshot: item.snapshot,
          unread: false,
        }));
        sharesLoaded.value = true;
      })
      .catch(() => {
        sharesLoaded.value = false;
      })
      .finally(() => {
        ensurePromise = null;
      });
  }

  /** Сокет share.sent: новая шара — вверх списка, непрочитанная. */
  function prependShare(item: { id: number; senderName: string; snapshot: AnySnapshot }) {
    if (shares.value.some((share) => share.id === item.id)) return;
    shares.value = [{ ...item, unread: true }, ...shares.value];
    sharesLoaded.value = true;
  }

  function toggle() {
    open.value = !open.value;
  }

  function close() {
    open.value = false;
  }

  function markRead(id: number) {
    shares.value = shares.value.map((share) =>
      share.id === id ? { ...share, unread: false } : share,
    );
  }

  function markAllRead() {
    shares.value = shares.value.map((share) => ({ ...share, unread: false }));
  }

  function reset() {
    shares.value = [];
    sharesLoaded.value = false;
    open.value = false;
  }

  // Автозагрузки на старте нет (см. ensure): вотчер только чистит при выходе.
  const auth = useAuthStore();
  watch(
    () => auth.isAuthed,
    (authed) => {
      if (!authed) reset();
    },
    { immediate: true },
  );

  return {
    open,
    shares,
    sharesLoaded,
    requests,
    unreadCount,
    hasUnread,
    toggle,
    close,
    ensure,
    prependShare,
    markRead,
    markAllRead,
    reset,
  };
});
