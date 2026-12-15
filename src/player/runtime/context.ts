import { ref, type Ref } from 'vue';
import { fetchFavorites } from '@/api/favorites';
import { fetchContextPage, resolveContext } from '@/lib/context-resolver';
import { snapshotKey } from '@/player/core/transitions';
import { debugLog } from '@/lib/debug-log';
import type { AnySnapshot, PlaySource, PlayerStateView } from '@/types';

/**
 * Материализованный контекст воспроизведения (runtime): список треков
 * вокруг текущего + курсор пагинации search/playlist. По серверному
 * указателю (play_source + context_ref) резолвит список обычными API
 * (api.md §5); волна приходит окном целиком. Вынесено из stores/player.ts
 * (шаг 9d). Чистые правила переходов по списку живут в core/transitions.ts.
 */

/** Ключ контекста из серверного стейта: источник + ref — указатель, не содержимое. */
export function contextKeyOf(source: PlaySource, ref: string | null): string {
  return `${source}|${ref ?? ''}`;
}

/** Создать состояние и загрузчик контекста для стора плеера. */
export function createPlayerContext(getState: () => PlayerStateView) {
  /** Материализованный контекст; для волны — серверное окно. */
  const contextItems: Ref<AnySnapshot[]> = ref([]);
  /**
   * Ключ загруженного контекста: источник + ref. Смена плейлиста без смены
   * источника — тоже перезагрузка (null — ещё ни разу не резолвился).
   */
  let contextKeyLoaded: string | null = null;
  /** У пагинированного источника (поиск/плейлист) за краем загруженного есть ещё. */
  let contextHasMore = false;
  /** Следующая страница за краем контекста (номер с 1). */
  let contextNextPage = 2;
  /** Токен гонок контекста: применяет результат только последний запрос. */
  let contextToken = 0;
  /** Летящая догрузка страницы: быстрое листание у края ждёт один запрос. */
  let expandInflight: { key: string; promise: Promise<boolean> } | null = null;

  /** Резолв контекста по текущему серверному указателю (если ключ ещё не загружен). */
  async function syncWithSource(): Promise<void> {
    const state = getState();
    const key = contextKeyOf(state.play_source, state.context_ref);
    if (key === contextKeyLoaded) return;
    const token = ++contextToken;
    contextKeyLoaded = key;
    try {
      const resolved = await resolveContext(
        {
          playSource: state.play_source,
          contextRef: state.context_ref,
          currentType: state.current_snapshot?.type ?? null,
        },
        state.current_snapshot,
      );
      if (token !== contextToken || contextKeyLoaded !== key) return;
      contextItems.value = resolved.items;
      contextHasMore = resolved.hasMore;
      contextNextPage = resolved.pages + 1;
      debugLog('context', 'контекст материализован', { key, count: resolved.items.length, hasMore: resolved.hasMore });
    } catch {
      /* контекст догрузится со следующим переходом */
    }
  }

  /** Принудительный перечит контекста волны (окно выросло по сокету). */
  function reloadWave(): void {
    if (getState().play_source === 'wave') contextKeyLoaded = null;
    void syncWithSource();
  }

  /** Список избранного для фолбэка конца контекста (с кешем уже загруженного). */
  async function loadFavorites(): Promise<AnySnapshot[]> {
    const key = contextKeyOf('favorites', null);
    if (contextKeyLoaded === key && contextItems.value.length) return contextItems.value;
    const token = ++contextToken;
    contextKeyLoaded = key;
    contextHasMore = false;
    contextNextPage = 2;
    try {
      const favorites = await fetchFavorites();
      if (token === contextToken && contextKeyLoaded === key) contextItems.value = favorites.tracks;
    } catch {
      /* fallback без списка — не страшно */
    }
    return contextItems.value;
  }

  /** Следующая страница пагинированного контекста; true — список вырос. */
  function expandPage(source: 'search' | 'playlist'): Promise<boolean> {
    const state = getState();
    const key = contextKeyOf(source, state.context_ref);
    if (expandInflight?.key === key) return expandInflight.promise;
    const promise = (async () => {
      try {
        const page = await fetchContextPage(
          {
            playSource: source,
            contextRef: state.context_ref,
            currentType: state.current_snapshot?.type ?? null,
          },
          contextNextPage,
        );
        if (!page || contextKeyLoaded !== key) return false;
        const known = new Set(contextItems.value.map((item) => snapshotKey(item)));
        const fresh = page.items.filter((item) => !known.has(snapshotKey(item)));
        contextItems.value = [...contextItems.value, ...fresh];
        contextHasMore = page.hasMore;
        contextNextPage += 1;
        debugLog('context', 'страница контекста догружена', { key, fresh: fresh.length, hasMore: page.hasMore });
        return fresh.length > 0;
      } catch {
        return false;
      }
    })().finally(() => {
      if (expandInflight?.key === key) expandInflight = null;
    });
    expandInflight = { key, promise };
    return promise;
  }

  /** Есть ли продолжение за краем пагинированного контекста. */
  function hasMore(): boolean {
    return contextHasMore;
  }

  /** Явный список из тапа по списку новее летящего резолва того же ключа. */
  function setExplicit(items: AnySnapshot[], key: string | null): void {
    contextToken += 1;
    contextItems.value = items;
    contextKeyLoaded = key;
    contextHasMore = false;
    contextNextPage = 2;
  }

  /** Замена списка извне (server-sync setContextItems / resync полного избранного). */
  function setItems(items: AnySnapshot[]): void {
    contextItems.value = items;
  }

  /** Гидратация из IndexedDB-кеша до ответа сервера. */
  function hydrate(items: AnySnapshot[], key: string | null): void {
    contextItems.value = items;
    contextKeyLoaded = key;
  }

  /** Полный сброс (logout/teardown): отменяет летящие резолвы токеном. */
  function reset(): void {
    contextItems.value = [];
    contextKeyLoaded = null;
    contextHasMore = false;
    contextNextPage = 2;
    contextToken += 1;
  }

  return {
    contextItems,
    syncWithSource,
    reloadWave,
    loadFavorites,
    expandPage,
    hasMore,
    setExplicit,
    setItems,
    hydrate,
    reset,
  };
}

export type PlayerContextState = ReturnType<typeof createPlayerContext>;
