import { http } from '@/api/http';
import type { TrackSnapshot, WithFavorite } from '@/types';

export interface SimilarTracksPayload {
  tracks: Array<WithFavorite<TrackSnapshot>>;
}

/** Похожие треки (api.md §11, POST /tracks/similar): тело — track-снапшот, только yandex_music. */
export function fetchSimilarTracks(snapshot: TrackSnapshot, signal?: AbortSignal) {
  return http.post<SimilarTracksPayload>('tracks/similar', snapshot, signal ? { signal } : undefined);
}
