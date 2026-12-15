import { cloneForDb } from '@/lib/download-db';
import { db } from '@/lib/library-cache';
import { debugLog } from '@/lib/debug-log';
import { useAuthStore } from '@/stores/auth';
import type { AnySnapshot, PlayerStateView, QueueItem } from '@/types';

/**
 * Персистентный кеш плеера (runtime): последний стейт, очередь и контекст
 * в IndexedDB, чтобы холодный старт и офлайн открылись без сети до ответа
 * GET /player. Переехало из lib/library-cache.ts и stores/player.ts
 * (шаг 9b). Схема Dexie остаётся единой в lib/library-cache.ts.
 * Модуль не импортирует стор плеера — обратная связь через PlayerPersistBridge.
 */

/** Стейт, очередь и контекст — чтобы плеер открылся без сети. */
export interface PlayerCache {
  state: PlayerStateView;
  queue: QueueItem[];
  contextItems: AnySnapshot[];
}

/** Обратная связь со стором: снимок для записи и применение гидратации. */
export interface PlayerPersistBridge {
  getCache(): PlayerCache;
  isServerStateApplied(): boolean;
  /** Применить поднятый из базы кеш (стор сам синкает зеркала и часы). */
  applyHydrated(cache: PlayerCache, userId: number): void;
}

let bridge: PlayerPersistBridge | null = null;
/** Пока кеш не поднят, пустой стартовый стейт в базу не пишем. */
let persistReady = false;
/** Чей кеш уже поднят: чужой стейт в памяти не записываем на нового пользователя. */
let hydratedUserId: number | null = null;

/** Инициализация моста при создании стора; сбрасывает флаги гидратации. */
export function initPlayerPersist(next: PlayerPersistBridge): void {
  bridge = next;
  resetPlayerPersist();
}

/** Сброс флагов (logout / новый стор). */
export function resetPlayerPersist(): void {
  persistReady = false;
  hydratedUserId = null;
}

/** Разрешить запись в базу после завершения стартовой гидратации. */
export function markPlayerPersistReady(): void {
  persistReady = true;
}

/** Прочитать кеш плеера пользователя; пусто или ошибка IDB — null. */
export function loadPlayerCache(userId: number): Promise<PlayerCache | null> {
  if (!db.player) return Promise.resolve(null);
  return db.player
    .get(userId)
    .then((row) => (row ? { state: row.state, queue: row.queue, contextItems: row.contextItems } : null))
    .catch(() => null);
}

/** Записать кеш плеера пользователя (клон для IDB, ошибки глушим). */
export function savePlayerCache(userId: number, cache: PlayerCache): Promise<void> {
  if (!db.player) return Promise.resolve();
  return db.player
    .put(cloneForDb({ userId, ...cache }))
    .then(() => undefined)
    .catch(() => undefined);
}

/** Полная очистка кеша плеера (logout / 401). */
export function clearPlayerCache(): Promise<void> {
  if (!db.player) return Promise.resolve();
  return db.player
    .clear()
    .then(() => undefined)
    .catch(() => undefined);
}

/** Сохранить текущий снимок стора, если гидратация завершена и стейт наш. */
export function persistPlayerCache(): void {
  if (!persistReady || !bridge) return;
  const userId = useAuthStore().user?.id;
  if (!userId) return;
  if (!bridge.isServerStateApplied() && hydratedUserId !== userId) return;
  void savePlayerCache(userId, bridge.getCache());
}

/** Последняя копия до ответа сервера. Холодный GET /player её заменяет. */
export async function hydratePlayerCache(userId: number): Promise<void> {
  const row = await loadPlayerCache(userId);
  if (!row?.state || !bridge || bridge.isServerStateApplied() || useAuthStore().user?.id !== userId) return;
  hydratedUserId = userId;
  debugLog('persist', 'кеш плеера поднят', {
    userId,
    key: row.state.current_snapshot ? `${row.state.current_snapshot.type}:${row.state.current_snapshot.source_id}` : null,
  });
  bridge.applyHydrated(row, userId);
}
