import { watch } from 'vue';
import { resolveVideo } from '@/api/videos';
import type { VideoStream } from '@/api/videos';
import { isOfflineError } from '@/api/http';
import { getCachedClipResolve, cacheClipResolve } from '@/lib/clip-resolve-cache';
import { snapshotKey } from '@/player/core/transitions';
import { clipLog } from '@/lib/clip-log';
import { getCachedStream } from '@/lib/stream-url-cache';
import { useOnlineStore } from '@/stores/online';
import { usePlayerStore } from '@/player/runtime/store';
import { useToastStore } from '@/stores/toast';
import { clipBuffering } from '@/player/drivers/video/video-buffer';
import { loadVideo, maybeHintCookies, refreshStreams, scheduleTtlRefresh } from '@/player/drivers/video/video-driver';
import { debugLog } from '@/lib/debug-log';
import type { TrackSnapshot, VideoSnapshot } from '@/types';

/**
 * Резолв «трек → видео» (src/player/runtime/clips; api.md §8): единственное
 * место, знающее про /videos/resolve и сессионный кеш резолва. Результат —
 * клип закрепляется за треком в сторе; потоки добирает video-driver
 * (get-url/hls). Резолвят все устройства (пульту нужны название/обложка),
 * но по сети ходят честно — офлайн-гейт здесь же. Меняется, когда меняется
 * серверный контракт резолва, а не способ воспроизведения.
 */

/** Летящий резолв: тогл выкл/смена трека отменяют — ответ уже никому не нужен. */
let resolveAbort: AbortController | null = null;
/** Поколение резолва: опоздавший ответ не гасит спиннер нового клика. */
let resolveGen = 0;

/** Применить результат резолва (сетевой или из кеша): клип закрепляется за треком. */
function applyClipResolve(
  track: TrackSnapshot,
  video: VideoSnapshot | null,
  streams: VideoStream[],
  ttlSec?: number,
  alternatives: VideoSnapshot[] = [],
) {
  const player = usePlayerStore();
  if (!video) {
    debugLog('clips', 'резолв: клипа нет, остаёмся на аудио', { track: snapshotKey(track) });
    player.setClipUnavailable();
    clipBuffering.value = false;
    return;
  }
  debugLog('clips', 'резолв: клип найден', { track: snapshotKey(track), video: video.source_id, streams: streams.length });
  player.setClipResolved(track, video, streams, alternatives);
  const cached = getCachedStream(video);
  clipLog('resolve', {
    video: video.source_id,
    hls: cached?.kind === 'video' && cached.hls ? cached.hls.manifest_url : '',
    streams: streams.length,
  });
  // Прогрев уже принёс манифест. Стартуем с него, не с прогрессива из resolve:
  // тот файл предзагрузка не качала, и клип ждал его первый байт.
  if (cached?.kind === 'video' && cached.hls) {
    player.setClipStreams(cached.streams);
    player.setClipHls(cached.hls);
    scheduleTtlRefresh(Math.max(1, Math.round((cached.expiresAt - Date.now()) / 1000)), video);
    void loadVideo(video);
    return;
  }
  if (ttlSec != null) scheduleTtlRefresh(ttlSec, video);
  void loadVideo(video);
  // В resolve нет hls (api.md §8): без тёплого get-url добираем манифест сетью.
  void refreshStreams(video);
}

/** Резолв «трек → видео»: video null — честно «клипа нет», остаёмся на аудио. */
async function resolveClip(track: TrackSnapshot) {
  const player = usePlayerStore();
  const toast = useToastStore();
  const key = snapshotKey(track);
  const gen = ++resolveGen;
  player.setClipResolving();
  // Спиннер только пока играем: на паузе и на обычном треке крутить нечего.
  if (player.state.is_playing) clipBuffering.value = true;
  // Тёплый резолв из сессионного кеша (предзагрузка/повтор трека) — без сети.
  const cached = getCachedClipResolve(track);
  if (cached) {
    resolveAbort?.abort();
    resolveAbort = null;
    if (!player.clipMode || !player.current || snapshotKey(player.current) !== key) {
      debugLog('clips', 'резолв из кеша устарел (трек сменился/режим off)', { key });
      clipBuffering.value = false;
      return;
    }
    applyClipResolve(track, cached.video, cached.streams, undefined, cached.anyVideos);
    return;
  }
  resolveAbort?.abort();
  const controller = new AbortController();
  resolveAbort = controller;
  try {
    const payload = await resolveVideo(track, controller.signal);
    if (controller.signal.aborted) return;
    // Связь «трек → видео» — факт о треке: кешируем, даже если трек уже сменился.
    const alternatives = Array.isArray(payload.any_videos) ? payload.any_videos : [];
    cacheClipResolve(track, payload.video, payload.streams, alternatives);
    // Пока резолвили, трек мог смениться или режим выключили — старое не применяем.
    if (!player.clipMode || !player.current || snapshotKey(player.current) !== key) {
      debugLog('clips', 'резолв устарел (трек сменился/режим off)', { key });
      if (gen === resolveGen) clipBuffering.value = false;
      return;
    }
    applyClipResolve(track, payload.video, payload.streams, payload.ttl_sec, alternatives);
  } catch (cause) {
    if (controller.signal.aborted) return;
    if (gen === resolveGen) clipBuffering.value = false;
    if (player.current && snapshotKey(player.current) === key) player.setClipUnavailable();
    // Офлайн-фейлы молчат (optimizations.md «Офлайн-гейт»): обрыв виден баннером.
    if (!isOfflineError(cause) && !(await maybeHintCookies(cause, key))) {
      toast.show(cause instanceof Error ? cause.message : 'Не удалось найти клип', '', true);
    }
  } finally {
    if (resolveAbort === controller) resolveAbort = null;
  }
}

/**
 * Вотчер резолва: режим клипов на треке — резолвим, пока трек тот же и
 * режим включён. Резолвят все устройства: пульту он даёт название/обложку
 * клипа (поток пульт не тянет — loadVideo/refreshStreams гейтованы на
 * активное). Серверный current_snapshot при этом не трогаем — клип
 * локальная подмена. Зовётся из main.ts ПОСЛЕ useVideoPlayback(): порядок
 * вотчеров — резолв до подъёма потоков.
 */
export function useClipResolve() {
  const player = usePlayerStore();
  const toast = useToastStore();
  watch(
    [() => player.clipMode, () => player.current, () => useOnlineStore().isOnline, () => player.clipResolveNonce],
    ([clipModeOn, snapshot, online]) => {
      if (!clipModeOn || !snapshot || snapshot.type !== 'track') return;
      if (player.clipTrackKey === snapshotKey(snapshot) || player.clipStatus === 'resolving') return;
      if (online === false) {
        player.setClipUnavailable();
        toast.show('Клипы недоступны без сети', '', true);
        return;
      }
      void resolveClip(snapshot);
    },
    { immediate: true },
  );
}
