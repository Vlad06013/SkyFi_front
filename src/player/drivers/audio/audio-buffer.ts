import { bufferAheadSeconds } from '@/lib/buffer-ranges';
import { isLocalPlaybackUrl } from '@/lib/download-files';
import { getAudioElement } from '@/player/drivers/elements';
import { useOnlineStore } from '@/stores/online';
import { usePlayerStore } from '@/player/runtime/store';

/**
 * Аудио-буфер (src/player/drivers/audio): факты о буфере элемента — где
 * конец файла, где дыра без сети, замолчал ли timeupdate. Решений не
 * принимает: поднимает флаги стора (playbackStalled) и зовёт добор
 * скачанного, дальше рулит audio-driver.
 */

/**
 * Конец файла реально лежит в буфере: `ended` придёт сам.
 * Дырка у края длительности (буфер кончился за секунду до файла)
 * `ended` не пришлёт — это обрыв, не конец трека.
 */
export function playbackReachesFileEnd(el: HTMLAudioElement, position: number): boolean {
  if (!Number.isFinite(el.duration) || el.duration <= 0 || position <= 0.5) return false;
  if (el.duration - position >= 1.5 || !el.buffered.length) return false;
  return el.buffered.end(el.buffered.length - 1) >= el.duration - 0.25;
}

/**
 * Поток встал без сети: впереди плейхеда (или точки seek) буфера нет.
 * `waiting`/`stalled` на WebView при упоре в край буфера часто не приходят,
 * поэтому ту же проверку зовут seek и таймер после остановки timeupdate.
 */
export function bufferDeadOffline(el: HTMLAudioElement, position = el.currentTime): boolean {
  const player = usePlayerStore();
  if (useOnlineStore().isOnline !== false) return false;
  if (!player.isActiveDevice || !player.state.is_playing) return false;
  const snap = player.effectiveCurrent;
  if (!snap || snap.type !== 'track') return false;
  if (isLocalPlaybackUrl(el.currentSrc) || isLocalPlaybackUrl(el.src)) return false;
  if (el.ended || playbackReachesFileEnd(el, position)) return false;
  return bufferAheadSeconds(el.buffered, position) <= 0.75;
}

/** Упор в край офлайн: stalled + добор скачанного. Не упор — no-op. */
export function noteOfflineBufferEnd(el: HTMLAudioElement, position = el.currentTime) {
  if (!bufferDeadOffline(el, position)) return;
  const player = usePlayerStore();
  if (!player.playbackStalled) player.setPlaybackStalled(true, position);
  player.continueOfflineDownloads();
}

/** Задержка вотча: timeupdate при живом потоке приходит чаще. */
const STALL_MS = 800;
let stallTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * timeupdate замолчал — проверяем, не упёрлись ли в край буфера.
 * Живёт, пока элемент текущий и сервер считает воспроизведение играющим:
 * в офлайне упор может случиться на месте без единого события элемента.
 */
export function armStallWatch(el: HTMLAudioElement) {
  if (import.meta.env.VITEST) return;
  if (stallTimer != null) clearTimeout(stallTimer);
  stallTimer = setTimeout(() => {
    stallTimer = null;
    if (el !== getAudioElement()) return;
    noteOfflineBufferEnd(el);
    if (el === getAudioElement() && usePlayerStore().state.is_playing) armStallWatch(el);
  }, STALL_MS);
}
