import { fetchAudioUrl } from '@/api/audio';
import { resolveUrl } from '@/lib/endpoints';
import { isOwnApiStream } from '@/lib/own-stream';
import { getSession } from '@/lib/session';
import { getCachedStream, cacheAudioUrl } from '@/lib/stream-url-cache';
import { snapshotKey } from '@/player/core/transitions';
import { debugLog } from '@/lib/debug-log';
import { useDownloadsStore } from '@/stores/downloads';
import { useOnlineStore } from '@/stores/online';
import type { AnySnapshot, TrackSnapshot } from '@/types';

/**
 * Резолвер источника звука для снапшота (runtime). Переехал из
 * src/player/drivers/audio/audio-driver (шаг 3 рефактора): единственное
 * место, знающее, откуда берётся звук — локальный файл скачанного,
 * кеш stream URL, get-url, blob-скачивание своего потока. Движок
 * получил готовую ссылку — не знает ни про сеть, ни про файлы.
 */

/**
 * Исход резолва: движок валидирует актуальность ключа сам (пока летел
 * запрос, эффективный снапшот мог смениться) — резолвер про это не
 * знает.
 */
export type AudioSourceResult =
  /** Готовая ссылка для элемента. */
  | { status: 'ready'; url: string; local: boolean }
  /** Не скачан и офлайн: играть нечем. */
  | { status: 'offline-unplayable' }
  /** Скачан, но локальный файл не открылся: стор сам решит дальше. */
  | { status: 'local-broken' };

export interface ResolveAudioSourceOptions {
  /** Отмена: следующий запуск обрывает прежний. */
  signal: AbortSignal;
  /** Трек уже пытался открыться локально и не открылся (ведёт движок). */
  localFailed: boolean;
  /** Спиннер загрузки: поднимается только на сетевой фазе (локальный
   *  файл открывается мгновенно — вспышка спиннера на нём была багом 17). */
  setLoading: (loading: boolean) => void;
}

/**
 * Источник звука по приоритету: локальный файл скачанного → тёплая
 * ссылка из кеша → свежий get-url → (свой поток) blob с токеном.
 * Ошибки сети летят наружу: движок глушит их молча (тост показывает
 * стор команды).
 */
export async function resolveAudioSource(
  snapshot: AnySnapshot,
  opts: ResolveAudioSourceOptions,
): Promise<AudioSourceResult> {
  const downloads = useDownloadsStore();
  const downloaded = downloads.isDownloaded(snapshot);

  if (!opts.localFailed) {
    const local = await downloads.localUrl(snapshot as TrackSnapshot);
    if (local) {
      debugLog('source', 'резолв: локальный файл скачанного', { key: snapshotKey(snapshot) });
      return { status: 'ready', url: local, local: true };
    }
  }
  // Файл в скачанном, а локальный URL не открылся: get-url не просим,
  // даже если локальный URL не открылся (файл есть — просто бит).
  if (downloaded) {
    debugLog('source', 'резолв: скачан, но файл бит', { key: snapshotKey(snapshot) });
    return { status: 'local-broken' };
  }
  // Ссылка из SkyFiStreamUrls — адрес Яндекса, но офлайн ей не сыграть.
  if (useOnlineStore().isOnline === false) {
    debugLog('source', 'резолв: офлайн, не скачан', { key: snapshotKey(snapshot) });
    return { status: 'offline-unplayable' };
  }

  const cached = getCachedStream(snapshot);
  opts.setLoading(true);
  try {
    let url = cached?.kind === 'audio' ? cached.url : null;
    if (!url) {
      const fresh = await fetchAudioUrl(snapshot, opts.signal);
      cacheAudioUrl(snapshot, fresh.url, fresh.ttlSec);
      url = fresh.url;
      debugLog('source', 'резолв: свежий get-url', { key: snapshotKey(snapshot) });
    } else {
      debugLog('source', 'резолв: тёплая ссылка из кеша', { key: snapshotKey(snapshot) });
    }
    const playUrl = await mediaSource(snapshotKey(snapshot), url, opts.signal);
    return { status: 'ready', url: playUrl, local: false };
  } finally {
    opts.setLoading(false);
  }
}

// --- Свой поток через blob: элемент не шлёт Authorization, а роут
// --- /uploads/{id}/stream без Bearer отвечает 401.

let ownedBlobKey: string | null = null;
let ownedBlobUrl: string | null = null;

/** Ссылка принадлежит нашему blob'у (движок сравнивает src элемента). */
export function isOwnedBlobUrl(url: string | null): boolean {
  return !!url && ownedBlobUrl != null && url === ownedBlobUrl;
}

/** Отпустить текущий blob: повторный клик не должен качать заново. */
export function releaseOwnedBlob(): void {
  if (ownedBlobUrl) URL.revokeObjectURL(ownedBlobUrl);
  ownedBlobUrl = null;
  ownedBlobKey = null;
}

/**
 * Ссылка Яндекса играется как есть. Свой поток требует токен — качаем
 * с Authorization и отдаём элементу blob, иначе он получает 401 и
 * каждый следующий клик заново просит get-url. Ссылки с бэка
 * относительные (api.md §1.7) — хост подставляем здесь, в момент
 * использования.
 */
async function mediaSource(key: string, url: string, signal: AbortSignal): Promise<string> {
  const resolved = resolveUrl(url);
  if (!isOwnApiStream(resolved)) return resolved;
  if (ownedBlobKey === key && ownedBlobUrl) {
    debugLog('source', 'свой поток: blob из кеша', { key });
    return ownedBlobUrl;
  }
  const stored = await getSession();
  const response = await fetch(resolved, {
    signal,
    headers: stored?.token ? { Authorization: `Bearer ${stored.token}` } : {},
  });
  if (!response.ok) throw new Error(`stream HTTP ${response.status}`);
  releaseOwnedBlob();
  ownedBlobKey = key;
  ownedBlobUrl = URL.createObjectURL(await response.blob());
  debugLog('source', 'свой поток: blob создан', { key });
  return ownedBlobUrl;
}
