import type { ClipAudioTrack } from '@/player/drivers/video/hls-driver';

/**
 * Аудиодорожки клипа (src/player/runtime/clips; api.md §8.1): выбор дубляжа
 * из списка манифеста и сброс, когда выбранная дорожка в новом манифесте не
 * доехала. Список дорожек из манифеста дедуплицирует hls-driver
 * (mapAudioTracks) — здесь только решение над списком.
 */

/**
 * Выбранная дорожка, если она жива в приехавшем списке; иначе null —
 * сброс на default-дорожку манифеста (её выбор делает hls.js).
 */
export function pickAvailableAudioTrack(selectedId: string | null, tracks: ClipAudioTrack[]): string | null {
  if (selectedId != null && !tracks.some((track) => track.id === selectedId)) {
    return null;
  }
  return selectedId;
}
