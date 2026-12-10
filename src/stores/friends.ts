import { defineStore } from 'pinia';
import { ref, watch } from 'vue';
import { ApiError, isOfflineError } from '@/api/http';
import {
  acceptFriendRequest,
  fetchFriendshipOverview,
  removeFriend as removeFriendApi,
  sendFriendRequest,
} from '@/api/friends';
import { liveLine } from '@/lib/friends';
import { useAuthStore } from '@/stores/auth';
import { useOnlineStore } from '@/stores/online';
import { useToastStore } from '@/stores/toast';
import type { AnySnapshot, FriendshipOverviewPayload, FriendshipPayload, FriendshipSide } from '@/types';

/** Друг для UI: сторона дружбы, которая не я. Дружба адресуется по id пользователя. */
export interface FriendEntry {
  user: FriendshipSide;
  /** «Сейчас играет» строкой для списка (null — в плеере нет снапшота). */
  live: string | null;
  /** Смотрит видео (превью в списке). */
  watching: boolean;
  /** null — ещё не приходило friend.activity, берём now-playing. */
  playing: boolean | null;
}

function toEntry(friendship: FriendshipPayload, myId: number | undefined): FriendEntry {
  const user =
    myId !== undefined && friendship.sender.id === myId ? friendship.receiver : friendship.sender;
  return {
    user,
    live: liveLine(user.current_snapshot),
    watching: user.current_snapshot?.type === 'video',
    playing: null,
  };
}

/** Тост ошибки; офлайн-ошибки молчат (optimizations.md «Офлайн-гейт»). */
function toastError(cause: unknown, fallback: string) {
  if (isOfflineError(cause)) return;
  // 422 без общего сообщения: показываем первую ошибку поля («Вы уже
  // друзья.»), а не служебное «Проверьте поля формы.».
  const fieldMessage = cause instanceof ApiError ? Object.values(cause.fields ?? {})[0]?.[0] : undefined;
  useToastStore().show(fieldMessage ?? (cause instanceof Error ? cause.message : fallback), '', true);
}

/** Друзья по API (api.md §12). Секции одним обзорным GET; мутации дёргают
 * эндпоинты и правят списки локально (сервер — источник истины для загрузки). */
export const useFriendsStore = defineStore('friends', () => {
  const auth = useAuthStore();

  const friends = ref<FriendEntry[]>([]);
  const incoming = ref<FriendEntry[]>([]);
  const outgoing = ref<FriendEntry[]>([]);
  const loaded = ref(false);
  /** Растёт на каждый успешный обзор. Поиск друзей сравнивает с ним свежесть. */
  const overviewTick = ref(0);
  /** Кого снял сокет friendship.removed. Поиск не должен оставлять старый PENDING. */
  const removedUserIds = ref<number[]>([]);
  /** Единый онлайн друзей: списки, деталка и чаты читают отсюда. */
  const onlineByUser = ref<Record<number, boolean>>({});
  /**
   * Сокет новее запроса, который стартовал раньше. Иначе GET /friends
   * или GET /chats, ушедший пока друг был офлайн, затирает friend.online.
   */
  let presenceEpoch = 0;
  const socketAt = new Map<number, number>();

  function asList(items: FriendshipPayload[] | null | undefined): FriendshipPayload[] {
    return Array.isArray(items) ? items : [];
  }

  function applyOverview(payload: FriendshipOverviewPayload | null | undefined, stamp: number) {
    const id = auth.user?.id;
    friends.value = asList(payload?.friends).map((item) => toEntry(item, id));
    incoming.value = asList(payload?.incoming).map((item) => toEntry(item, id));
    outgoing.value = asList(payload?.outgoing).map((item) => toEntry(item, id));
    loaded.value = true;
    overviewTick.value += 1;
    removedUserIds.value = [];
    for (const entry of [...friends.value, ...incoming.value, ...outgoing.value]) {
      if (typeof entry.user.is_online === 'boolean') setOnlineFromHttp(entry.user.id, entry.user.is_online, stamp);
    }
    syncListsToMap();
  }

  function paintList(list: typeof friends, userId: number, online: boolean) {
    const next = list.value.map((entry) => (
      entry.user.id === userId && entry.user.is_online !== online
        ? { ...entry, user: { ...entry.user, is_online: online } }
        : entry
    ));
    if (next.some((entry, index) => entry !== list.value[index])) list.value = next;
  }

  function writeOnline(userId: number, online: boolean) {
    onlineByUser.value = { ...onlineByUser.value, [userId]: online };
    paintList(friends, userId, online);
    paintList(incoming, userId, online);
    paintList(outgoing, userId, online);
  }

  function syncListsToMap() {
    for (const list of [friends, incoming, outgoing]) {
      const next = list.value.map((entry) => {
        const known = onlineByUser.value[entry.user.id];
        if (typeof known !== 'boolean' || entry.user.is_online === known) return entry;
        return { ...entry, user: { ...entry.user, is_online: known } };
      });
      if (next.some((entry, index) => entry !== list.value[index])) list.value = next;
    }
  }

  /** Момент для GET: ответ старше сокета этот онлайн не перезаписывает. */
  function presenceStamp(): number {
    return presenceEpoch;
  }

  /** friend.online / friend.offline и свежий payload заявки. */
  function setOnline(userId: number, online: boolean) {
    socketAt.set(userId, ++presenceEpoch);
    writeOnline(userId, online);
  }

  /** is_online из GET, стартовавшего на stamp. Сокет после старта важнее. */
  function setOnlineFromHttp(userId: number, online: boolean, stamp: number) {
    if ((socketAt.get(userId) ?? 0) > stamp) return;
    writeOnline(userId, online);
  }

  function isUserOnline(userId: number): boolean {
    return onlineByUser.value[userId] === true;
  }

  let fetchAllPromise: Promise<void> | null = null;

  /**
   * Первичная загрузка; неудача не поднимается — флажок не ставим, можно повторить.
   * Дедуп: вотчер (authed+online) может перефired, пока первый запрос в полёте.
   */
  async function fetchAll() {
    if (!fetchAllPromise) {
      const stamp = presenceEpoch;
      fetchAllPromise = fetchFriendshipOverview()
        .then((overview) => {
          applyOverview(overview, stamp);
        })
        .finally(() => {
          fetchAllPromise = null;
        });
    }
    return fetchAllPromise;
  }

  function ensure(): Promise<void> {
    if (loaded.value) return Promise.resolve();
    return fetchAll().catch(() => undefined);
  }

  /** Принять входящую заявку (адресуется по id отправителя). */
  async function accept(userId: number) {
    try {
      const friendship = await acceptFriendRequest(userId);
      incoming.value = incoming.value.filter((entry) => entry.user.id !== userId);
      friends.value = [toEntry(friendship, auth.user?.id), ...friends.value];
      forgetRemoved(userId);
    } catch (cause) {
      toastError(cause, 'Не удалось принять заявку');
    }
  }

  /** Отклонить входящую заявку. */
  async function decline(userId: number) {
    try {
      await removeFriendApi(userId);
      incoming.value = incoming.value.filter((entry) => entry.user.id !== userId);
      noteRemoved(userId);
    } catch (cause) {
      toastError(cause, 'Не удалось отклонить заявку');
    }
  }

  /** Удалить из друзей. true — удалено. */
  async function removeFriend(userId: number): Promise<boolean> {
    try {
      await removeFriendApi(userId);
      friends.value = friends.value.filter((entry) => entry.user.id !== userId);
      noteRemoved(userId);
      return true;
    } catch (cause) {
      toastError(cause, 'Не удалось удалить друга');
      return false;
    }
  }

  /** Отменить исходящую заявку. */
  async function cancelOutgoing(userId: number) {
    try {
      await removeFriendApi(userId);
      outgoing.value = outgoing.value.filter((entry) => entry.user.id !== userId);
      noteRemoved(userId);
    } catch (cause) {
      toastError(cause, 'Не удалось отменить заявку');
    }
  }

  /** Отправка заявки. true — отправлено. */
  async function sendRequest(userId: number): Promise<boolean> {
    try {
      const friendship = await sendFriendRequest(userId);
      outgoing.value = [toEntry(friendship, auth.user?.id), ...outgoing.value];
      forgetRemoved(userId);
      return true;
    } catch (cause) {
      toastError(cause, 'Не удалось отправить заявку');
      return false;
    }
  }

  /** Сокет friendship.request.sent: заявка мне — в incoming. Списки не загружены — пропускаем (ensure подтянет свежие). */
  function applyRequestSent(friendship: FriendshipPayload) {
    if (!loaded.value) return;
    const entry = toEntry(friendship, auth.user?.id);
    if (!incoming.value.some((item) => item.user.id === entry.user.id)) {
      incoming.value = [entry, ...incoming.value];
    }
    if (typeof entry.user.is_online === 'boolean') setOnline(entry.user.id, entry.user.is_online);
  }

  /** Сокет friendship.request.accepted: мою заявку приняли — outgoing → friends. */
  function applyRequestAccepted(friendship: FriendshipPayload) {
    if (!loaded.value) return;
    const entry = toEntry(friendship, auth.user?.id);
    outgoing.value = outgoing.value.filter((item) => item.user.id !== entry.user.id);
    if (!friends.value.some((item) => item.user.id === entry.user.id)) {
      friends.value = [entry, ...friends.value];
    }
    if (typeof entry.user.is_online === 'boolean') setOnline(entry.user.id, entry.user.is_online);
    forgetRemoved(entry.user.id);
  }

  /** Сокет friendship.removed: собеседник уходит из друзей и из заявок. Тост не нужен. */
  function applyRemoved(userId: number) {
    if (!loaded.value || !Number.isFinite(userId)) return;
    friends.value = friends.value.filter((item) => item.user.id !== userId);
    incoming.value = incoming.value.filter((item) => item.user.id !== userId);
    outgoing.value = outgoing.value.filter((item) => item.user.id !== userId);
    noteRemoved(userId);
  }

  function noteRemoved(userId: number) {
    if (!removedUserIds.value.includes(userId)) {
      removedUserIds.value = [...removedUserIds.value, userId];
    }
  }

  function forgetRemoved(userId: number) {
    if (!removedUserIds.value.includes(userId)) return;
    removedUserIds.value = removedUserIds.value.filter((id) => id !== userId);
  }

  /** friend.activity: снапшот остаётся и на паузе. Пустой плеер — snapshot null. */
  function applyFriendActivity(userId: number, isPlaying: boolean, snapshot: AnySnapshot | null) {
    const entry = friends.value.find((item) => item.user.id === userId);
    if (!entry) return;
    entry.user.current_snapshot = snapshot;
    entry.live = liveLine(snapshot);
    entry.watching = snapshot?.type === 'video';
    entry.playing = snapshot != null && isPlaying;
  }

  function clearAll() {
    friends.value = [];
    incoming.value = [];
    outgoing.value = [];
    removedUserIds.value = [];
    onlineByUser.value = {};
    loaded.value = false;
  }

  // Автозагрузка как у избранного: вход + возврат онлайна; выход чистит списки.
  watch(
    () => [auth.isAuthed, useOnlineStore().isOnline] as const,
    ([authed, online]) => {
      if (authed && online && !loaded.value) void fetchAll().catch(() => undefined);
      if (!authed && loaded.value) clearAll();
    },
    { immediate: true },
  );

  return {
    friends,
    incoming,
    outgoing,
    loaded,
    overviewTick,
    ensure,
    fetchAll,
    accept,
    decline,
    removeFriend,
    cancelOutgoing,
    sendRequest,
    removedUserIds,
    applyRequestSent,
    applyRequestAccepted,
    applyRemoved,
    applyFriendActivity,
    setOnline,
    setOnlineFromHttp,
    presenceStamp,
    isUserOnline,
  };
});
