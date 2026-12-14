import {
  applyPlayerSocketState,
  handlePlayerQueueUpdated,
  handlePlayerWaveUpdated,
} from '@/player/adapters/realtime';
import type {
  PlaybackQueueUpdatedPayload,
  PlaybackStateUpdatedPayload,
  WaveUpdatedPayload,
} from '@/types/realtime';

/** playback.state.updated (api.md §17): state+queue целиком, version-gate в сторе. */
export function handlePlaybackStateUpdated(payload: PlaybackStateUpdatedPayload) {
  applyPlayerSocketState(payload);
}

/** playback.queue.updated (api.md §17): add (item — полный снапшот, тост «добавлено»), remove/reorder (null). */
export function handlePlaybackQueueUpdated(payload: PlaybackQueueUpdatedPayload) {
  handlePlayerQueueUpdated(payload);
}

/** playback.wave.updated (api.md §17): окно выросло — заменяем копию, трек не трогаем. */
export function handleWaveUpdated(payload: WaveUpdatedPayload) {
  handlePlayerWaveUpdated(payload);
}
