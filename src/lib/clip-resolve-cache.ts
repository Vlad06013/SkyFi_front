import { ref } from 'vue';
import type { VideoStream } from '@/api/videos';
import { snapshotKey } from '@/player/core/transitions';
import type { TrackSnapshot, VideoSnapshot } from '@/types';

/**
 * Сессионный кеш резолва «трек → видео» (режим клипов, api.md §8): резолв —
 * самый тяжёлый запрос цепочки (поиск YouTube, 60/мин), а связь стабильна.
 * Только память, без IndexedDB: персистентность резолва — забота бэка
 * (глобальный кеш), дублировать её на устройстве не нужно. Кешируем и
 * промахи (video: null) — треки без клипа иначе перерезолвивались бы при
 * каждом повторе; у промаха короткий TTL: смена cookies/матчинга могла
 * оживить трек. Инвалидация — под будущий ручной выбор видео пользователем.
 */

export interface ClipResolveHit {
  video: VideoSnapshot | null;
  streams: VideoStream[];
  /** Другие ролики того же поиска, без текущего. */
  anyVideos: VideoSnapshot[];
}

interface ClipResolveEntry extends ClipResolveHit {
  at: number;
}

/** Промах («клипа нет») живёт меньше: внешние условия могли измениться. */
const NULL_TTL_MS = 15 * 60_000;

const cache = new Map<string, ClipResolveEntry>();

/** Растёт на каждой записи: полосы соседей читают кеш и должны обновиться, когда резолв доехал. */
export const clipResolveRevision = ref(0);

function touchClipResolve(): void {
  clipResolveRevision.value += 1;
}

/** Запись есть и жива → результат; нет → undefined (undefined ≠ «клипа нет»). */
export function getCachedClipResolve(track: TrackSnapshot): ClipResolveHit | undefined {
  const key = snapshotKey(track);
  const entry = cache.get(key);
  if (!entry) return undefined;
  if (entry.video == null && Date.now() - entry.at > NULL_TTL_MS) {
    cache.delete(key);
    return undefined;
  }
  return { video: entry.video, streams: entry.streams, anyVideos: entry.anyVideos };
}

export function cacheClipResolve(
  track: TrackSnapshot,
  video: VideoSnapshot | null,
  streams: VideoStream[],
  anyVideos: VideoSnapshot[] = [],
): void {
  cache.set(snapshotKey(track), { video, streams, anyVideos, at: Date.now() });
  touchClipResolve();
}

/** Ручной выбор видео/сброс матчинга: следующий резолв пойдёт в сеть. */
export function invalidateClipResolve(track: TrackSnapshot): void {
  if (!cache.delete(snapshotKey(track))) return;
  touchClipResolve();
}

/** Тестам и смене сессии. */
export function clearClipResolveCache(): void {
  if (!cache.size) return;
  cache.clear();
  touchClipResolve();
}
