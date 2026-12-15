import Dexie, { type Table } from 'dexie';
import { cloneForDb } from '@/lib/download-db';
import type { PlayerCache } from '@/player/runtime/persist';
import type { FavoritesPayload, TrackSnapshot } from '@/types';

/**
 * Списки «Моё» (избранное и загрузки) в IndexedDB.
 * Память стора — для экрана, база — чтобы офлайн и перезагрузка
 * показали последнее известное. Серверный ответ и локальные правки
 * перезаписывают запись пользователя. Схема БД едина; CRUD кеша
 * плеера живёт в src/player/runtime/persist.ts (шаг 9b).
 */

interface FavoritesRow {
  userId: number;
  payload: FavoritesPayload;
}

interface UploadsRow {
  userId: number;
  items: TrackSnapshot[];
}

interface PlayerRow extends PlayerCache {
  userId: number;
}

class LibraryDatabase extends Dexie {
  favorites!: Table<FavoritesRow, number>;
  uploads!: Table<UploadsRow, number>;
  player!: Table<PlayerRow, number>;

  constructor() {
    super('SkyFiLibrary');
    this.version(1).stores({
      favorites: '&userId',
      uploads: '&userId',
    });
    this.version(2).stores({
      favorites: '&userId',
      uploads: '&userId',
      player: '&userId',
    });
    // Ссылки в снапшотах стали относительными (api.md §1.7): кеши со старыми
    // абсолютными URL выметаем — списки и стейт перезапишутся с сервера.
    this.version(3)
      .stores({
        favorites: '&userId',
        uploads: '&userId',
        player: '&userId',
      })
      .upgrade(async (tx) => {
        await tx.table('favorites').clear();
        await tx.table('uploads').clear();
        await tx.table('player').clear();
      });
  }
}

/** Единственный экземпляр БД «Моё»; таблицей player владеет runtime/persist.ts. */
export const db = new LibraryDatabase();

export function loadFavoritesCache(userId: number): Promise<FavoritesPayload | null> {
  if (!db.favorites) return Promise.resolve(null);
  return db.favorites
    .get(userId)
    .then((row) => row?.payload ?? null)
    .catch(() => null);
}

export function saveFavoritesCache(userId: number, payload: FavoritesPayload): Promise<void> {
  if (!db.favorites) return Promise.resolve();
  return db.favorites
    .put(cloneForDb({ userId, payload }))
    .then(() => undefined)
    .catch(() => undefined);
}

export function clearFavoritesCache(): Promise<void> {
  if (!db.favorites) return Promise.resolve();
  return db.favorites
    .clear()
    .then(() => undefined)
    .catch(() => undefined);
}

export function loadUploadsCache(userId: number): Promise<TrackSnapshot[] | null> {
  if (!db.uploads) return Promise.resolve(null);
  return db.uploads
    .get(userId)
    .then((row) => row?.items ?? null)
    .catch(() => null);
}

export function saveUploadsCache(userId: number, items: TrackSnapshot[]): Promise<void> {
  if (!db.uploads) return Promise.resolve();
  return db.uploads
    .put(cloneForDb({ userId, items }))
    .then(() => undefined)
    .catch(() => undefined);
}

export function clearUploadsCache(): Promise<void> {
  if (!db.uploads) return Promise.resolve();
  return db.uploads
    .clear()
    .then(() => undefined)
    .catch(() => undefined);
}
