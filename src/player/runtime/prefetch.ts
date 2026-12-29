import { watch, onScopeDispose } from 'vue';
import { fetchAudioUrl } from '@/api/audio';
import { fetchVideoStreams, resolveVideo } from '@/api/videos';
import { cacheClipResolve, getCachedClipResolve } from '@/lib/clip-resolve-cache';
import { isUnmeteredConnection, startupHeight, warmHlsAhead, warmHlsStart } from '@/player/drivers/video/hls-warm';
import { hlsStatus } from '@/player/drivers/video/hls-driver';
import { getClipVideoElement } from '@/player/drivers/elements';
import { warmCoverImages } from '@/lib/cover';
import { snapshotKey } from '@/player/core/transitions';
import { cacheAudioUrl, cacheVideoStreams, getCachedStream } from '@/lib/stream-url-cache';
import { useAuthStore } from '@/stores/auth';
import { useDownloadsStore } from '@/stores/downloads';
import { useOnlineStore } from '@/stores/online';
import { usePlayerStore } from '@/player/runtime/store';
import type { AnySnapshot, TrackSnapshot, VideoSnapshot } from '@/types';

/**
 * Предзагрузка stream URL (frontend.md §9): устройство воспроизведения греет
 * ссылки 2 трека вперёд и 2 назад (волна — та же схема: окно её контекста
 * движок берёт как обычный список). Греем ТОЛЬКО ссылки (get-url) — байты
 * не трогаем. Кеш по snapshotKey до TTL: тёплая — не просим, дохлая —
 * перезапрашиваем. Клип-режим: дополнительно резолвим 2 трека вперёд
 * (результат — в сессионный кеш резолва, движок стартует с него без сети),
 * греем get-url их видео и «стартовый набор» HLS (init + первые сегменты
 * ступени, с которой реально стартуем, и аудиодорожки, drivers/video/hls-warm.ts).
 * Переехало из composables/useStreamPrefetch.ts (шаг 9c).
 * Ближний клип — раньше дальнего. На LTE это не выше 720: 4K там не греем
 * и с него не стартуем.
 * Назад резолв и байты не греем: «назад» чаще рестартит текущий трек, а
 * повторный резолв уже игравшего дешёвый. Только активное устройство,
 * только онлайн, на паузе молчим. Ошибки глотаем: предзагрузка не тостит
 * и не ломает плеер.
 */

const AHEAD_COUNT = 2;
const BACK_COUNT = 2;

/** Летящие запросы: один ключ — один прогрев. */
const inflight = new Set<string>();
/** Прогретые стартовые наборы (манифест+качество): повтор на скипе не нужен. */
const warmedHls = new Set<string>();
/** Уже качающиеся наборы: не стартуем второй раз, пока первый не кончился. */
const warmingHls = new Set<string>();
/** Ближний клип греем раньше дальнего. Новый список обрывает текущий набор:
 *  зависший сегмент прошлого ролика иначе держит очередь, и следующий
 *  клип за минуту не получает ни одного байта. */
let clipWarmGen = 0;
let clipWarmQueue: Promise<void> = Promise.resolve();
let warmAbort: AbortController | null = null;
/** Ключи списка, который уже качается. Повтор того же списка не сбрасывает его. */
let warmingKeys = '';
/** Аудио-прогрев окна: новый прогон обрывает летящий прежний — запрос
 *  трека по тапу не должен делить сеть с устаревшим греем (листание). */
let audioWarmGen = 0;
let audioWarmAbort: AbortController | null = null;

export function useStreamPrefetch() {
  const player = usePlayerStore();
  const online = useOnlineStore();
  const auth = useAuthStore();

  async function ensureAudio(snapshot: AnySnapshot, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    if (snapshot.type === 'track' && useDownloadsStore().isDownloaded(snapshot)) return;
    if (getCachedStream(snapshot)?.kind === 'audio') return;
    const key = `audio:${snapshotKey(snapshot)}`;
    if (inflight.has(key)) return;
    inflight.add(key);
    try {
      const payload = await fetchAudioUrl(snapshot, signal);
      if (signal.aborted) return;
      cacheAudioUrl(snapshot, payload.url, payload.ttlSec);
    } catch {
      /* предзагрузка молчит */
    } finally {
      inflight.delete(key);
    }
  }

  async function ensureVideo(snapshot: VideoSnapshot, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return;
    if (getCachedStream(snapshot)?.kind === 'video') return;
    const key = `video:${snapshotKey(snapshot)}`;
    if (inflight.has(key)) return;
    inflight.add(key);
    try {
      const payload = await fetchVideoStreams(snapshot, signal);
      if (signal?.aborted) return;
      cacheVideoStreams(snapshot, payload.streams, payload.hls, payload.ttl_sec);
    } catch {
      /* предзагрузка молчит */
    } finally {
      inflight.delete(key);
    }
  }

  /** Клип-режим: следующие треки играют видео — матчим «трек → видео» заранее. */
  async function ensureClip(track: TrackSnapshot, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    const cached = getCachedClipResolve(track);
    if (cached) {
      warmCoverImages([cached.video?.cover_url, ...cached.anyVideos.map((item) => item.cover_url)]);
      if (cached.video) {
        await ensureVideo(cached.video, signal);
        await warmClipStart(track, signal);
      }
      return;
    }
    const key = `clip:${snapshotKey(track)}`;
    if (inflight.has(key)) return;
    inflight.add(key);
    try {
      const payload = await resolveVideo(track, signal);
      if (signal.aborted) return;
      cacheClipResolve(
        track,
        payload.video,
        payload.streams,
        Array.isArray(payload.any_videos) ? payload.any_videos : [],
      );
      const alternatives = Array.isArray(payload.any_videos) ? payload.any_videos : [];
      warmCoverImages([payload.video?.cover_url, ...alternatives.map((item) => item.cover_url)]);
      if (payload.video) {
        await ensureVideo(payload.video, signal);
        await warmClipStart(track, signal);
      }
    } catch {
      /* предзагрузка молчит */
    } finally {
      inflight.delete(key);
    }
  }

  /**
   * «Стартовый набор» HLS следующего клипа: после тёплых резолва и get-url
   * греем init + первые сегменты ступени, с которой начнётся воспроизведение,
   * и аудиодорожки. На LTE это не выше 720 — иначе «предзагруженный» трек
   * стартует с холодного 4K, которого в кеше нет.
   */
  async function warmClipStart(track: TrackSnapshot, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    const resolved = getCachedClipResolve(track);
    if (!resolved?.video) return;
    const cached = getCachedStream(resolved.video);
    if (cached?.kind !== 'video' || !cached.hls) return;
    const height = startupHeight(player.clipQuality, isUnmeteredConnection());
    const key = `${cached.hls.manifest_url}|${height}`;
    if (warmedHls.has(key) || warmingHls.has(key)) return;
    warmingHls.add(key);
    try {
      await warmHlsStart(cached.hls.manifest_url, height, signal);
      if (!signal.aborted) warmedHls.add(key);
    } finally {
      warmingHls.delete(key);
    }
  }

  /** Сначала ближайший следующий клип, потом тот, что за ним.
   *  Параллельный прогрев двух роликов делил слоты relay с живым
   *  видео, и к скипу не был готов ни один. Смена списка обрывает
   *  уже летящий набор: иначе он докачивается впустую, а новый ждёт. */
  function enqueueClipWarm(tracks: TrackSnapshot[]) {
    const keys = tracks.map((track) => snapshotKey(track)).join('|');
    if (keys === warmingKeys) return;
    warmingKeys = keys;
    warmAbort?.abort();
    const controller = new AbortController();
    warmAbort = controller;
    const generation = ++clipWarmGen;
    clipWarmQueue = clipWarmQueue
      .then(async () => {
        try {
          for (const track of tracks) {
            if (generation !== clipWarmGen || controller.signal.aborted) return;
            await ensureClip(track, controller.signal);
          }
        } finally {
          if (generation === clipWarmGen) warmingKeys = '';
        }
      })
      .catch(() => undefined);
  }

  function warm(): void {
    if (!auth.isAuthed || !player.isActiveDevice || !player.state.is_playing || online.isOnline === false) return;
    const { ahead, back } = player.adjacentSnapshots(AHEAD_COUNT, BACK_COUNT);
    const clipMode = player.clipMode;
    const clipTracks: TrackSnapshot[] = [];
    // Новый прогон отменяет летящий прогрев прежнего окна.
    audioWarmAbort?.abort();
    const audioController = new AbortController();
    audioWarmAbort = audioController;
    const audioGen = ++audioWarmGen;
    const audioSignal = audioController.signal;
    ahead.forEach((snapshot) => {
      if (audioGen !== audioWarmGen) return;
      if (snapshot.type === 'video') {
        void ensureVideo(snapshot);
        return;
      }
      void ensureAudio(snapshot, audioSignal);
      if (clipMode && snapshot.type === 'track') clipTracks.push(snapshot);
    });
    if (clipTracks.length) enqueueClipWarm(clipTracks);
    for (const snapshot of back) {
      if (audioGen !== audioWarmGen) break;
      if (snapshot.type === 'video') void ensureVideo(snapshot);
      else void ensureAudio(snapshot, audioSignal);
    }
  }

  const keyOf = (snapshot: AnySnapshot | null) => (snapshot ? snapshotKey(snapshot) : null);

  // --- Догрев играющего ролика вперёд (баг 72): стартовый набор греет только
  // следующий клип, за его пределами плеер жил на живой сети. Раз в 15 с
  // греем [позиция, +25 с) той ступени, что реально играет (по hlsStatus).

  const AHEAD_WARM_INTERVAL_MS = 15_000;
  const AHEAD_WARM_BUDGET_SEC = 25;
  let aheadWarmInflight = false;

  function warmCurrentAhead(): void {
    if (aheadWarmInflight) return;
    if (!auth.isAuthed || !player.isActiveDevice || !player.state.is_playing) return;
    if (player.clipPlaybackVideo == null || online.isOnline === false) return;
    const cached = getCachedStream(player.clipPlaybackVideo);
    if (cached?.kind !== 'video' || !cached.hls) return;
    const el = getClipVideoElement();
    const from = el && Number.isFinite(el.currentTime) ? el.currentTime : 0;
    // Ступень фактического воспроизведения; HLS не живёт (прогрессив) — нижняя.
    const height = hlsStatus().height ?? 0;
    aheadWarmInflight = true;
    void warmHlsAhead(cached.hls.manifest_url, from, AHEAD_WARM_BUDGET_SEC, height).catch(() => undefined).finally(() => {
      aheadWarmInflight = false;
    });
  }

  const aheadWarmTimer = setInterval(warmCurrentAhead, AHEAD_WARM_INTERVAL_MS);
  onScopeDispose(() => {
    clearInterval(aheadWarmTimer);
  });

  watch(
    [
      // Смена трека и любое изменение виртуального потока (очередь/контекст/
      // repeat/shuffle): previewNext/previewPrevious пересчитываются движком.
      () => keyOf(player.state.current_snapshot),
      () => keyOf(player.previewNext),
      () => keyOf(player.previewPrevious),
      () => player.clipMode,
      () => player.isActiveDevice,
      () => player.state.is_playing,
      () => online.isOnline,
      () => auth.isAuthed,
    ],
    () => warm(),
    { immediate: true },
  );
}
