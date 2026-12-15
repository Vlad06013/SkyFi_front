import { computed, ref, watch, type Ref } from 'vue';
import type { VideoHls, VideoStream } from '@/api/videos';
import { trackCover, warmCoverImages } from '@/lib/cover';
import { invalidateClipResolve } from '@/lib/clip-resolve-cache';
import { snapshotKey } from '@/player/core/transitions';
import type { ClipAudioTrack } from '@/player/drivers/video/hls-driver';
import { clampQualityToStreams, clipQualityOptions, normalizeHlsHeights } from '@/player/runtime/clips/quality';
import { pickAvailableAudioTrack } from '@/player/runtime/clips/tracks';
import { useOnlineStore } from '@/stores/online';
import type { AnySnapshot, TrackSnapshot, VideoSnapshot } from '@/types';

/**
 * Реактивное состояние клип-режима (src/player/runtime/clips; api.md §8):
 * флаги, резолвнутый клип, потоки/HLS, качество и аудиодорожки + их
 * мутаторы и инвалидация при смене трека. Вынесено из stores/player.ts
 * (шаг 9d), чтобы стор-фасад только делегировал, а всё про клипы жило
 * в runtime/clips/. Серверный current_snapshot здесь не хранится —
 * приходит геттером getCurrent.
 */

export type ClipStatus = 'idle' | 'resolving' | 'ready' | 'unavailable';

/** Базовая лестница селекта; дополняется качествами из ответа /videos/get-url. */
const CLIP_QUALITY_LADDER = [360, 720, 1080];

/** Создать состояние клип-режима для стора плеера. */
export function createClipModeState(getCurrent: () => AnySnapshot | null) {
  const clipMode = ref(false);
  const clipQuality = ref(720);
  /** Потоки текущего видео — какие пункты селекта активны (api.md §8). */
  const clipStreams = ref<VideoStream[]>([]);
  /** HLS-адаптация текущего видео (api.md §8.1): null — прогрессив streams. */
  const clipHls = ref<VideoHls | null>(null);
  /** Высоты видео из HLS-манифеста — пункты селекта качества в HLS-режиме. */
  const clipHlsHeights = ref<number[]>([]);
  /** HLS: true — ABR с потолком clipQuality; false — фиксированное выбранное качество. */
  const clipHlsAuto = ref(true);
  /** Выбранная аудиодорожка (api.md §8.1): id из манифеста; null — default. */
  const clipAudioId = ref<string | null>(null);
  /** Дорожки текущего манифеста (присылает hls-движок); пусто — селектор не показываем. */
  const clipAudioTracks = ref<ClipAudioTrack[]>([]);
  const clipQualities = computed(() => clipQualityOptions(CLIP_QUALITY_LADDER, clipStreams.value, clipHlsHeights.value));
  /** Клип для текущего трека: видео из /videos/resolve (локальная подмена потока). */
  const clipVideo = ref<VideoSnapshot | null>(null);
  /** Другие ролики того же резолва (`any_videos`), без текущего. */
  const clipAlternatives = ref<VideoSnapshot[]>([]);
  /** Ключ трека (snapshotKey), для которого резолвили клип — смена трека инвалидирует. */
  const clipTrackKey = ref<string | null>(null);
  const clipStatus = ref<ClipStatus>('idle');
  /** Ручной bind: сброс клипа текущего трека, чтобы резолв пошёл заново. */
  const clipResolveNonce = ref(0);

  /** Персистим выбор пользователя, а не рабочее значение после клампа потоков. */
  let qualityTouched = false;
  let preferredQuality: number | null = null;
  let preferredHlsAuto = true;

  /** Зеркало clips_enabled из применённого серверного стейта. */
  function applyClipsEnabled(enabled: boolean): void {
    if (clipMode.value === enabled) return;
    clipMode.value = enabled;
    if (!enabled) clearClip();
  }

  /** Общая зачистка локальных потоков клипа: streams/HLS/дорожки/высоты. */
  function clearClipPlayback(): void {
    clipStreams.value = [];
    clipHls.value = null;
    clipHlsHeights.value = [];
    clipAudioId.value = null;
    clipAudioTracks.value = [];
  }

  function clearClip(): void {
    clipVideo.value = null;
    clipAlternatives.value = [];
    clipTrackKey.value = null;
    clipStatus.value = 'idle';
    clearClipPlayback();
  }

  function setClipResolving(): void {
    clipStatus.value = 'resolving';
  }

  /** Резолв приехал: клип закрепляется за треком. hls в resolve нет (api.md §8) —
   *  стартуем на прогрессиве, манифест добирает движок ближайшим get-url.
   *  Качество между клипами не сбрасываем: выбор пользователя персистится. */
  function setClipResolved(
    track: TrackSnapshot,
    video: VideoSnapshot,
    streams: VideoStream[],
    alternatives: VideoSnapshot[] = [],
  ): void {
    clipTrackKey.value = snapshotKey(track);
    clipVideo.value = video;
    const currentKey = snapshotKey(video);
    clipAlternatives.value = alternatives.filter((item) => snapshotKey(item) !== currentKey);
    clipStatus.value = 'ready';
    clipAudioId.value = null;
    setClipStreams(streams);
    setClipHls(null);
    warmCoverImages([video.cover_url, ...clipAlternatives.value.map((item) => item.cover_url)]);
  }

  /** Клипа нет (video: null) или резолв упал — остаёмся на аудио, индикатор в плеере. */
  function setClipUnavailable(): void {
    clipVideo.value = null;
    clipAlternatives.value = [];
    clipTrackKey.value = null;
    clipStatus.value = 'unavailable';
    clearClipPlayback();
  }

  /** POST /videos/bind прошёл: кеш резолва этого трека больше не правда. */
  function noteVideoBound(track: TrackSnapshot): void {
    invalidateClipResolve(track);
    const current = getCurrent();
    if (current?.type !== 'track' || snapshotKey(current) !== snapshotKey(track)) return;
    clearClip();
    clipResolveNonce.value += 1;
  }

  function setClipQuality(quality: number): void {
    qualityTouched = true;
    preferredQuality = quality;
    preferredHlsAuto = false;
    clipHlsAuto.value = false;
    clipQuality.value = quality;
  }

  /** HLS-режим: вернуться к ABR (потолок — clipQuality), выбор ручника отменяется. */
  function setClipQualityAuto(): void {
    qualityTouched = true;
    preferredHlsAuto = true;
    clipHlsAuto.value = true;
  }

  /** Текущий выбор качества для персиста в Preferences. */
  function getQualityPreference(): { clipQuality: number | null; clipHlsAuto: boolean } {
    return { clipQuality: preferredQuality, clipHlsAuto: preferredHlsAuto };
  }

  /** Пользователь уже менял качество в этой сессии (гонка с чтением Preferences). */
  function hasTouchedQuality(): boolean {
    return qualityTouched;
  }

  /** Поднять сохранённый выбор из Preferences, если пользователь ещё не трогал качество. */
  function hydrateQualityPreference(quality: number | null, hlsAuto: boolean): void {
    if (quality == null || qualityTouched) return;
    preferredQuality = quality;
    preferredHlsAuto = hlsAuto;
    clipQuality.value = quality;
    clipHlsAuto.value = hlsAuto;
  }

  /** Потоки видео. Выбор качества здесь не трогаем: у YouTube прогрессив-список —
   *  один 360p и не описывает HLS-лесенку (кламп по списку — clampClipQualityToStreams). */
  function setClipStreams(streams: VideoStream[]): void {
    clipStreams.value = streams;
  }

  /** Прогрессив-режим (get-url без hls): выбранное качество вне списка потоков → максимум из списка. */
  function clampClipQualityToStreams(): void {
    clipQuality.value = clampQualityToStreams(clipQuality.value, clipStreams.value);
  }

  /** HLS-адаптация: сменился манифест — высоты и дорожки устарели, ждём свежие из него. */
  function setClipHls(hls: VideoHls | null): void {
    if (clipHls.value?.manifest_url !== hls?.manifest_url) {
      clipHlsHeights.value = [];
      clipAudioTracks.value = [];
      if (clipAudioId.value != null) clipAudioId.value = null;
    }
    clipHls.value = hls;
  }

  /** Высоты из разобранного манифеста: пункты селекта; выбор недоступен → максимум. */
  function setClipHlsHeights(heights: number[]): void {
    const normalized = normalizeHlsHeights(heights, clipQuality.value);
    clipHlsHeights.value = normalized.heights;
    clipQuality.value = normalized.quality;
  }

  /** Дорожки из разобранного манифеста; выбранная не доехала — сброс на default. */
  function setClipAudioTracks(tracks: ClipAudioTrack[]): void {
    clipAudioTracks.value = tracks;
    clipAudioId.value = pickAvailableAudioTrack(clipAudioId.value, tracks);
  }

  /** Выбор аудиодорожки (дубляж): id из манифеста; null — default. */
  function setClipAudioId(id: string | null): void {
    clipAudioId.value = id;
  }

  /** Полный сброс при teardown (logout): режим выключен, клип очищен. */
  function resetClips(): void {
    clipMode.value = false;
    clearClip();
  }

  // Смена трека инвалидирует клип: движок резолвит заново, пока режим включён.
  // Тот же ролик, включённый уже как видео (поиск), — не клип на треке.
  // Потоки не сбрасываем: иначе элемент снимается с плеера и больше не
  // возвращается, потому что ключ ролика уже считается загруженным.
  watch(
    () => {
      const current = getCurrent();
      return current ? snapshotKey(current) : null;
    },
    (key) => {
      if (key === clipTrackKey.value) return;
      const current = getCurrent();
      const overlay = clipVideo.value;
      if (current?.type === 'video' && overlay && snapshotKey(overlay) === snapshotKey(current)) {
        clipVideo.value = null;
        clipAlternatives.value = [];
        clipTrackKey.value = null;
        clipStatus.value = 'idle';
        return;
      }
      clearClip();
    },
  );

  // Крупная обложка развёртки не в DOM, пока её не откроешь. Качаем её
  // вместе с треком, пока сеть есть: иначе офлайн встречает пустой кадр.
  watch(
    () => [getCurrent(), useOnlineStore().isOnline] as const,
    ([snap, online]) => {
      if (online !== true || snap?.type !== 'track') return;
      warmCoverImages([trackCover(snap, 1000), trackCover(snap, 600)]);
    },
    { immediate: true },
  );

  return {
    clipMode: clipMode as Ref<boolean>,
    clipQuality,
    clipQualities,
    clipStreams,
    clipHls,
    clipHlsHeights,
    clipHlsAuto,
    clipAudioId,
    clipAudioTracks,
    clipVideo,
    clipAlternatives,
    clipTrackKey,
    clipResolveNonce,
    clipStatus,
    applyClipsEnabled,
    setClipResolving,
    setClipResolved,
    setClipUnavailable,
    clearClip,
    clearClipPlayback,
    noteVideoBound,
    setClipQuality,
    setClipQualityAuto,
    getQualityPreference,
    hasTouchedQuality,
    hydrateQualityPreference,
    setClipStreams,
    clampClipQualityToStreams,
    setClipHls,
    setClipHlsHeights,
    setClipAudioTracks,
    setClipAudioId,
    resetClips,
  };
}

export type ClipModeState = ReturnType<typeof createClipModeState>;
