import { ref, type Ref } from 'vue';
import * as queueApi from '@/api/queue';
import { snapshotId, sortQueue } from '@/player/core/queue';
import { snapshotKey } from '@/player/core/transitions';
import { debugLog } from '@/lib/debug-log';
import { isOfflinePlayback } from '@/player/runtime/session';
import type { AnySnapshot, PlaySource, QueueItem } from '@/types';

/**
 * Серверная очередь плеера (runtime; api.md §6): CRUD через API,
 * офлайн-добавки локальными pending-элементами (id < 0) с досылом на
 * коннекте и дочистка playing_now при уходе из очереди в другой источник
 * (баги 24 и 28). Вынесено из stores/player.ts (шаг 9d).
 * Зеркало pending-элементов в ядре синкает стор вотчером на queue.
 */

/** Зависимости очереди от стора плеера. */
export interface PlayerQueueDeps {
  getPlayerStateId(): number;
  toastError(cause: unknown, fallback: string): void;
}

/** Создать состояние и операции очереди для стора плеера. */
export function createPlayerQueue(deps: PlayerQueueDeps) {
  /** Серверная очередь — источник истины (api.md §6). */
  const queue: Ref<QueueItem[]> = ref([]);
  const queueLoaded = ref(false);

  /**
   * Офлайн-добавки в очередь (баг 24): снапшоты локальных pending-элементов
   * (отрицательные id), ждущие досыла на сервер. Играть офлайн их можно и
   * так — офлайн-переход берёт очередь первой; буфер нужен только для синка.
   */
  const offlineQueueAdds: AnySnapshot[] = [];
  let nextOfflineQueueId = -1;

  /** Серверный id очередного элемента, играющего сейчас (playing_now): при уходе
   *  из очереди в другой источник его надо дочистить (баг 28). */
  let lastQueuePlayId: number | null = null;

  /** Ленивый первичный GET очереди: стор живёт и без авторизации, поэтому не в конструкторе. */
  async function ensureQueue(): Promise<void> {
    if (queueLoaded.value) return;
    await refreshQueue();
  }

  /** Форс-рефетч очереди (сокеты playback.queue.updated / friend.queue.item.added). */
  async function refreshQueue(): Promise<void> {
    if (isOfflinePlayback()) return;
    try {
      queue.value = sortQueue(await queueApi.fetchQueue());
      queueLoaded.value = true;
    } catch {
      /* очередь догрузится при следующем открытии */
    }
  }

  function dropOfflineQueueAdd(snapshot: AnySnapshot | null | undefined): void {
    if (!snapshot) return;
    const index = offlineQueueAdds.findIndex((item) => snapshotKey(item) === snapshotKey(snapshot));
    if (index !== -1) offlineQueueAdds.splice(index, 1);
  }

  /** Добавление в конец очереди. true — принято (сервером или локально в офлайне). */
  async function enqueueSnapshot(snapshot: AnySnapshot): Promise<boolean> {
    if (isOfflinePlayback()) {
      const position = queue.value.reduce((max, item) => Math.max(max, item.position), 0) + 1;
      queue.value = sortQueue([
        ...queue.value,
        {
          id: nextOfflineQueueId--,
          player_state_id: deps.getPlayerStateId(),
          added_by_user_id: null,
          position,
          status: 'pending',
          snapshot,
        },
      ]);
      offlineQueueAdds.push(snapshot);
      return true;
    }
    try {
      queue.value = sortQueue(await queueApi.addToQueue(snapshot));
      return true;
    } catch (cause) {
      deps.toastError(cause, 'Не удалось добавить в очередь');
      return false;
    }
  }

  async function removeQueueItem(id: number): Promise<void> {
    // Офлайн: локальные добавки убираем локально (серверные в офлайне не трогаем).
    if (isOfflinePlayback()) {
      const item = queue.value.find((entry) => entry.id === id);
      if (!item || item.id > 0) return;
      queue.value = queue.value.filter((entry) => entry.id !== id);
      dropOfflineQueueAdd(item.snapshot);
      return;
    }
    try {
      queue.value = sortQueue(await queueApi.removeFromQueue(id));
    } catch (cause) {
      deps.toastError(cause, 'Не удалось убрать из очереди');
    }
  }

  /** Перенос по индексам: бэку уходит id переносимого элемента и целевая позиция (api.md §6). */
  async function reorderQueue(from: number, to: number): Promise<void> {
    if (from === to) return;
    const moved = queue.value[from];
    if (!moved) return;
    try {
      queue.value = sortQueue(await queueApi.movePending(moved.id, to));
    } catch (cause) {
      deps.toastError(cause, 'Не удалось изменить порядок');
    }
  }

  /**
   * Коннект: дошиваем буфер офлайн-добавок. Без буфера ничего не делаем —
   * свежая очередь уже приехала в ответе GET /player (resync идёт рядом,
   * api.md §5), отдельный GET /player/queue — лишний запрос.
   */
  async function syncAfterConnect(): Promise<void> {
    const pending = offlineQueueAdds.splice(0);
    if (!pending.length) return;
    let last: QueueItem[] | null = null;
    for (const snapshot of pending) {
      try {
        // Эндпоинты очереди возвращают очередь целиком (api.md §6) —
        // последний ответ и есть итоговая очередь, рефетч не нужен.
        last = await queueApi.addToQueue(snapshot);
      } catch {
        /* недошедшая добавка не критична — ниже очередь перечитаем GET'ом */
      }
    }
    if (last) {
      queue.value = sortQueue(last);
      queueLoaded.value = true;
    } else {
      await refreshQueue();
    }
  }

  function dropFromQueue(sourceId: string | null): void {
    if (!sourceId) return;
    // Сыгранный/выбранный трек выпадает и из буфера офлайн-добавок:
    // на сервер уходят только ещё ждущие в очереди.
    const buffered = offlineQueueAdds.findIndex((item) => item.source_id === sourceId);
    if (buffered !== -1) offlineQueueAdds.splice(buffered, 1);
    if (queue.value.some((item) => item.snapshot?.source_id === sourceId)) {
      queue.value = queue.value.filter((item) => item.snapshot?.source_id !== sourceId);
    }
  }

  /**
   * Учёт запуска трека в playSnapshot: статусы очереди (pending → playing_now,
   * прежний → played) бэк двигает только между элементами очереди. Уход в
   * другой источник дочищаем сами (баг 28).
   */
  function notePlay(snapshot: AnySnapshot, playbackSource: PlaySource): void {
    const id = snapshotId(snapshot);
    const consumedQueueId = id ? (queue.value.find((item) => item.snapshot?.source_id === id)?.id ?? null) : null;
    dropFromQueue(id);
    if (playbackSource === 'queue') {
      // Локальные офлайн-добавки (id < 0) на сервере не живут — их не чистим.
      if (consumedQueueId != null && consumedQueueId > 0) lastQueuePlayId = consumedQueueId;
    } else if (lastQueuePlayId != null) {
      const staleId = lastQueuePlayId;
      lastQueuePlayId = null;
      debugLog('queue', 'дочистка playing_now при уходе из очереди', { id: staleId });
      void queueApi
        .removeFromQueue(staleId)
        .then((items) => {
          queue.value = sortQueue(items);
        })
        .catch(() => undefined);
    }
  }

  /** Полный сброс (logout/teardown). */
  function reset(): void {
    queue.value = [];
    queueLoaded.value = false;
    offlineQueueAdds.length = 0;
    lastQueuePlayId = null;
  }

  return {
    queue,
    queueLoaded,
    ensureQueue,
    refreshQueue,
    enqueueSnapshot,
    removeQueueItem,
    reorderQueue,
    syncAfterConnect,
    dropFromQueue,
    notePlay,
    reset,
  };
}

export type PlayerQueueState = ReturnType<typeof createPlayerQueue>;
