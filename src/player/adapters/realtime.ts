import { usePlayerStore } from '@/player/runtime/store';
import { useToastStore } from '@/stores/toast';
import type {
  PlaybackQueueUpdatedPayload,
  PlaybackStateUpdatedPayload,
  WaveUpdatedPayload,
} from '@/types/realtime';

/**
 * Адаптер сокетов плеера (src/player/adapters): нормализует плеерные
 * события Reverb (api.md §17) на границе транспорта. Роутер и
 * эхо/дедуп-фильтры живут в src/realtime/ и не меняются; сюда хендлеры
 * передают уже отфильтрованные пейлоады.
 */

/** playback.state.updated: state + queue целиком, version-gate и слияние по владению — в server-sync стора. */
export function applyPlayerSocketState(payload: PlaybackStateUpdatedPayload): void {
  if (!payload?.state) return;
  usePlayerStore().applySocketState({ state: payload.state, queue: payload.queue ?? [] });
}

/** playback.queue.updated: тост при добавлении item + рефетч очереди (remove/reorder приходят с item=null). */
export function handlePlayerQueueUpdated(payload: PlaybackQueueUpdatedPayload): void {
  if (payload?.item) {
    const artists = payload.item.artists.map((artist) => artist.name).join(', ');
    useToastStore().show(payload.item.title, artists ? `${artists} · добавлено в очередь` : 'добавлено в очередь');
  }
  void usePlayerStore().refreshQueue();
}

/** playback.wave.updated: окно волны выросло — перечитываем копию контекста, воспроизведение не трогаем. */
export function handlePlayerWaveUpdated(payload: WaveUpdatedPayload): void {
  if (!payload) return;
  usePlayerStore().invalidateWave();
}

/** playback.device.changed / disconnected активного: патч active_device_id в стейте плеера без смены версии. */
export function applyPlayerActiveDevice(deviceUuid: string | null): void {
  usePlayerStore().applyActiveDevice(deviceUuid);
}

/** friend.queue.item.added: друг добавил трек — очередь перечитываем с сервера. */
export function refreshPlayerQueue(): void {
  void usePlayerStore().refreshQueue();
}
