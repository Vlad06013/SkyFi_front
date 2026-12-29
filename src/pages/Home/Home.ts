import { computed, defineComponent, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue';
import { usePageRefresh } from '@/composables/usePageRefresh';
import { storeToRefs } from 'pinia';
import {
  joinWave,
  openExpanded,
  playOrToggle,
  selectWaveStation,
  skipNext,
  skipPrevious,
  toggleClips,
  togglePlay,
} from '@/player/adapters/ui';
import { usePlayerStore } from '@/player/runtime/store';
import { useOnlineStore } from '@/stores/online';
import { useLayoutStore } from '@/stores/layout';
import { useFavoritesStore } from '@/stores/favorites';
import ClipLikeMenu from '@/components/ClipLikeMenu/ClipLikeMenu.vue';
import ClipSpinner from '@/components/ClipSpinner/ClipSpinner.vue';
import ClipStrip from '@/components/ClipStrip/ClipStrip.vue';
import ClipVideosIcon from '@/components/ClipVideosIcon/ClipVideosIcon.vue';
import CoverMark from '@/components/CoverMark/CoverMark.vue';
import CoverSlot from '@/components/CoverSlot/CoverSlot.vue';
import { useClipChoices } from '@/composables/useClipChoices';
import { useRevealTimer } from '@/composables/useRevealTimer';
import { useCoverFallback } from '@/composables/useCoverFallback';
import { useResolvedClip } from '@/composables/useResolvedClip';
import { clipBuffering, clipBufferPercent } from '@/player/drivers/video/video-buffer';
import { clipFrameReady, clipSurface, resyncClipAttachment, setHomeClipHost } from '@/player/drivers/video/video-driver';
import { artistsLine, coverForContext, coverVar, snapshotCover, sourceTitle, trackCover } from '@/lib/cover';
import { trackPointer } from '@/lib/pointer-drag';
import { registerSkipMotion } from '@/player/adapters/skip-motion';
import { WAVE_STATION_DEFAULT, waveStationEpoch, waveStationId, waveStationName, waveStationPending } from '@/api/wave';
import { trackClipLine, videoClipLine } from '@/lib/clip-caption';
import { clipResolveRevision, getCachedClipResolve } from '@/lib/clip-resolve-cache';
import { resolveUrl } from '@/lib/endpoints';
import SourceBadge from '@/components/SourceBadge/SourceBadge.vue';
import WavePlasma from '@/components/WavePlasma/WavePlasma.vue';
import WaveStations from '@/components/WaveStations/WaveStations.vue';
import type { AnySnapshot, TrackSnapshot } from '@/types';

const swipeThresholdRatio = 0.3;
const swipeThresholdMin = 96;
const tapSlop = 8;
const swipeSettleMs = 180;

export default defineComponent({
  name: 'HomePage',
  components: { ClipLikeMenu, ClipSpinner, ClipStrip, ClipVideosIcon, CoverMark, CoverSlot, SourceBadge, WavePlasma, WaveStations },
  setup() {
    const player = usePlayerStore();
    const online = useOnlineStore();
    const { current, title, artist, album, progress, progressSmooth, audioLoading, clipActive, clipMode, clipPlaybackVideo, previewNext, previewPrevious, positionSeconds } =
      storeToRefs(player);
    const isTv = computed(() => useLayoutStore().profile === 'tv');
    /** Фактическое воспроизведение (не мнение сервера) — для иконки и пламени. */
    const playing = computed(() => player.isPlaying);
    const stationCustom = computed(
      () => waveStationId.value !== WAVE_STATION_DEFAULT && waveStationName.value !== 'Моя волна',
    );

    function resetStation() {
      if (!stationCustom.value) return;
      const epoch = ++waveStationEpoch.value;
      const prev = waveStationId.value;
      const prevName = waveStationName.value;
      // Оптимистично: пилюля и спиннеры (плитка в карусели, обложка)
      // реагируют сразу, без него крестик выглядит мёртвым до ответа.
      // Эпоха: перебитый более новым выбором сброс не откатывает и чужой
      // pending не трогает (баг: тап по станции не ждал ответа прежней).
      waveStationId.value = WAVE_STATION_DEFAULT;
      waveStationName.value = 'Моя волна';
      waveStationPending.value = WAVE_STATION_DEFAULT;
      void selectWaveStation(WAVE_STATION_DEFAULT)
        .then((ok) => {
          if (!ok && epoch === waveStationEpoch.value) {
            waveStationId.value = prev;
            waveStationName.value = prevName;
          }
        })
        .finally(() => {
          if (epoch === waveStationEpoch.value && waveStationPending.value === WAVE_STATION_DEFAULT) {
            waveStationPending.value = null;
          }
        });
    }
    /** Станция в переключении — спиннер на обложке диска, как в карусели. */
    const stationSwitching = computed(() => waveStationPending.value !== null);
    const { pair, trackLine, videoLine, trackLiked, videoLiked, liked, likeMenu, onHeart, closeLikeMenu, likeSide } =
      useResolvedClip();
    const { choices: clipChoices, currentId: clipChoiceId, busy: clipChoiceBusy, pick: pickClip } = useClipChoices();
    const { open: stripOpen, toggle: toggleStrip, poke: pokeStrip, close: closeStrip } = useRevealTimer();
    watch(clipChoices, (list) => {
      if (!list.length) closeStrip();
    });
    const { markCoverBroken, coverShown } = useCoverFallback();

    // Волна — отдельный режим с серверной ротацией (api.md §14). Кнопка
    // входа висит, пока плеер не в волне; любое включение трека вне волны
    // снова её показывает (play_source меняется с 'wave').
    // В офлайне волны нет — кнопка «В волну» не показывается (optimizations.md).
    const showJoinWave = computed(() => player.state.play_source !== 'wave' && online.isOnline !== false);
    /** Пилюля станции — только пока играет волна, не избранное и не плейлист. */
    const showStation = computed(() => player.state.play_source === 'wave' && waveStationName.value !== '');

    const heroMeta = computed(() => {
      const snap = current.value;
      if (!snap) return '';
      return [artist.value, album.value, sourceTitle(snap.source_type)].filter(Boolean).join(' · ');
    });
    function onListen() {
      if (!current.value) {
        void joinWave();
        return;
      }
      void togglePlay();
    }

    /** Карусель избранного: весь список, на экране по 30, как в «Моём». */
    const SHELF_PAGE = 30;
    const favorites = useFavoritesStore();
    const { tracks: favoriteTracks } = storeToRefs(favorites);
    const shelfShown = ref(SHELF_PAGE);
    const shelfTracks = computed(() => favoriteTracks.value.slice(0, shelfShown.value));
    const shelfHasMore = computed(() => shelfShown.value < favoriteTracks.value.length);
    const shelfEl = ref<HTMLElement | null>(null);
    const shelfSentinel = ref<HTMLElement | null>(null);
    let shelfObserver: IntersectionObserver | null = null;

    function loadMoreShelf() {
      if (!shelfHasMore.value) return;
      shelfShown.value = Math.min(shelfShown.value + SHELF_PAGE, favoriteTracks.value.length);
    }

    function fillShelf() {
      const el = shelfSentinel.value;
      const root = shelfEl.value;
      if (!el || !root || !shelfHasMore.value) return;
      if (el.getBoundingClientRect().left < root.getBoundingClientRect().right + 240) {
        loadMoreShelf();
        requestAnimationFrame(fillShelf);
      }
    }

    function bindShelf() {
      shelfObserver?.disconnect();
      shelfObserver = null;
      const root = shelfEl.value;
      const target = shelfSentinel.value;
      if (!isTv.value || !root || !target || typeof IntersectionObserver === 'undefined') return;
      shelfObserver = new IntersectionObserver(
        (entries) => {
          if (entries.some((entry) => entry.isIntersecting)) {
            loadMoreShelf();
            requestAnimationFrame(fillShelf);
          }
        },
        { root, rootMargin: '0px 240px 0px 0px' },
      );
      shelfObserver.observe(target);
    }

    function isCurrentTrack(track: TrackSnapshot) {
      const snap = current.value;
      return snap?.type === 'track' && snap.source_type === track.source_type && snap.source_id === track.source_id;
    }

    function playFavorite(track: TrackSnapshot) {
      void playOrToggle(track, 'favorites', { contextItems: favoriteTracks.value });
    }

    watch([shelfEl, shelfSentinel, shelfHasMore, isTv], () => {
      void nextTick(bindShelf);
    });

    watch(favoriteTracks, () => {
      if (shelfShown.value > favoriteTracks.value.length) {
        shelfShown.value = Math.max(SHELF_PAGE, favoriteTracks.value.length);
      }
    });

    const swipeEl = ref<HTMLElement | null>(null);
    const swipeOffset = ref(0);
    const swiping = ref(false);
    const swipeAnimating = ref(false);
    let swipeTimer: ReturnType<typeof setTimeout> | null = null;
    let unregisterSkipMotion: (() => void) | null = null;
    /** Клик текущего жеста. Снимается сразу, как клик прошёл, и на следующем кадре: иначе флаг съедает следующий play. */
    let gestureClick: ((event: Event) => void) | null = null;

    function disarmGestureClick() {
      if (!gestureClick) return;
      window.removeEventListener('click', gestureClick, true);
      gestureClick = null;
    }

    function swallowGestureClick() {
      disarmGestureClick();
      const swallow = (event: Event) => {
        event.preventDefault();
        event.stopPropagation();
        disarmGestureClick();
      };
      gestureClick = swallow;
      window.addEventListener('click', swallow, true);
      requestAnimationFrame(() => {
        if (gestureClick === swallow) disarmGestureClick();
      });
    }

    onBeforeUnmount(() => {
      shelfObserver?.disconnect();
      clearIdleTimer();
      if (swipeTimer) clearTimeout(swipeTimer);
      unregisterSkipMotion?.();
      disarmGestureClick();
      window.removeEventListener('keydown', onHomeKey, true);
      window.removeEventListener('pointerdown', onHomePointer, true);
    });

    const coverSrc = computed(() => {
      const videoCover = clipPlaybackVideo.value?.cover_url;
      if (videoCover) return resolveUrl(videoCover);
      const snap = current.value;
      if (!snap) return '';
      if (snap.type === 'track') return trackCover(snap);
      return resolveUrl(snap.cover_url);
    });
    const discCover = computed(() => {
      const snap = current.value;
      if (!snap || snap.type !== 'track') return coverSrc.value;
      return coverForContext(snap, 600, useOnlineStore().isOnline === false);
    });
    function onHomeClipHost(el: unknown) {
      setHomeClipHost(el instanceof HTMLElement ? el : null);
    }

    const cardPanes = computed(() => {
      const now = current.value;
      if (!now) return [null, null, null];
      return [previewPrevious.value ?? now, now, previewNext.value ?? now];
    });

    function paneCover(snapshot: AnySnapshot | null, index: number): string {
      if (index === 1) return discCover.value;
      if (!snapshot) return '';
      if (snapshot.type === 'track') return coverForContext(snapshot, 600, online.isOnline === false);
      return snapshotCover(snapshot);
    }

    function paneLine(snapshot: AnySnapshot | null): string {
      if (!snapshot) return '';
      const who = artistsLine(snapshot.artists);
      return who ? `${who} — ${snapshot.title}` : snapshot.title;
    }

    /** Резолв предзагрузки соседа: видео уже в кеше — в полосе те же две строки, что у текущего клипа. */
    function paneClipLines(snapshot: AnySnapshot | null): { track: string; video: string } | null {
      void clipResolveRevision.value;
      if (!clipMode.value || !snapshot || snapshot.type !== 'track') return null;
      const video = getCachedClipResolve(snapshot)?.video;
      if (!video) return null;
      return { track: trackClipLine(snapshot), video: videoClipLine(video) };
    }

    const swipeStyle = computed(() => ({
      transform: swiping.value || swipeOffset.value ? `translate3d(${swipeOffset.value}px, 0, 0)` : undefined,
      transition: swipeAnimating.value ? 'transform 180ms cubic-bezier(.22, .7, .2, 1)' : 'none',
    }));

    function finishSwipe(target: number, arrive?: () => void) {
      swipeAnimating.value = true;
      swipeOffset.value = target;
      if (swipeTimer) clearTimeout(swipeTimer);
      swipeTimer = setTimeout(() => {
        arrive?.();
        swipeAnimating.value = false;
        swipeOffset.value = 0;
        swiping.value = false;
        swipeTimer = null;
      }, swipeSettleMs);
    }

    /** Кнопки гарнитуры и руля: та же лента, что у пальца. false — ленты на экране нет. */
    function animateHardwareSkip(direction: 'next' | 'prev'): boolean {
      if (!homeActive.value || isTv.value || player.expanded) return false;
      if (swipeAnimating.value) return true;
      const el = swipeEl.value;
      if (!el?.clientWidth || !current.value) return false;
      const restartOnly = positionSeconds.value > player.skipRestartAfter;
      if (direction === 'prev' && restartOnly) {
        void skipPrevious();
        return true;
      }
      const neighbor = direction === 'next' ? previewNext.value : previewPrevious.value;
      if (!neighbor) return false;
      const gap = Number.parseFloat(getComputedStyle(el).getPropertyValue('--pill-gap')) || 0;
      const target = direction === 'next' ? -(el.clientWidth + gap) : el.clientWidth + gap;
      swiping.value = true;
      swipeAnimating.value = false;
      swipeOffset.value = 0;
      void nextTick(() => {
        swipeEl.value?.getBoundingClientRect();
        finishSwipe(target, () => {
          if (direction === 'next') skipNext();
          else void skipPrevious();
        });
      });
      return true;
    }

    function onCardPointerDown(event: PointerEvent) {
      if (isTv.value) return;
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('.wave-play, .icon-btn, .wave-clip-btn, .wave-station-x, .wave-clip-pop')) return;
      if (swipeAnimating.value || !current.value) return;
      const el = swipeEl.value;
      if (!el) return;
      const onPill = Boolean(target?.closest('.wave-pill'));
      const onVideo = Boolean(target?.closest('.wave-video'));
      // В клипе свайп только у полосы. Сдвиг по кадру не двигает плеер и не открывает развёртку.
      if (clipActive.value && !onPill) {
        if (!onVideo) return;
        const x0 = event.clientX;
        const y0 = event.clientY;
        let moved = false;
        trackPointer(event, {
          move: (next) => {
            if (Math.abs(next.clientX - x0) >= tapSlop || Math.abs(next.clientY - y0) >= tapSlop) moved = true;
          },
          up: () => {
            if (moved) swallowGestureClick();
          },
        });
        return;
      }
      const startX = event.clientX;
      const fromCard = Boolean(target?.closest('.wave-disc, .wave-pill'));
      let dx = 0;
      let dragged = false;
      trackPointer(event, {
        move: (next) => {
          dx = next.clientX - startX;
          if (!dragged && Math.abs(dx) < tapSlop) return;
          dragged = true;
          swiping.value = true;
          swipeOffset.value = dx;
        },
        up: () => {
          if (!dragged) {
            swiping.value = false;
            swipeOffset.value = 0;
            if (fromCard) {
              swallowGestureClick();
              openExpanded();
            }
            return;
          }
          swallowGestureClick();
          const gap = Number.parseFloat(getComputedStyle(el).getPropertyValue('--pill-gap')) || 0;
          const width = el.clientWidth + gap;
          const threshold = Math.max(swipeThresholdMin, width * swipeThresholdRatio);
          const restartOnly = positionSeconds.value > player.skipRestartAfter;
          if (dx <= -threshold && player.canStepNext) finishSwipe(-width, () => skipNext());
          else if (dx >= threshold && player.canStepPrevious && !restartOnly) finishSwipe(width, () => { void skipPrevious(); });
          else if (dx >= threshold && restartOnly) finishSwipe(0, () => { void skipPrevious(); });
          else finishSwipe(0);
        },
        cancel: () => finishSwipe(0),
      });
    }

    /** Простой клипа на главной: кадр крупнее, полка меньше, кнопки спрятаны. */
    const CLIP_IDLE_MS = 5000;
    const clipWatch = ref(false);
    const homeActive = ref(true);
    let idleTimer: ReturnType<typeof setTimeout> | null = null;

    function clearIdleTimer() {
      if (!idleTimer) return;
      clearTimeout(idleTimer);
      idleTimer = null;
    }

    function canIdle() {
      return homeActive.value
        && isTv.value
        && clipActive.value
        && playing.value
        && !clipBuffering.value
        && !player.expanded;
    }

    function armIdle() {
      clearIdleTimer();
      if (!canIdle()) {
        clipWatch.value = false;
        return;
      }
      idleTimer = setTimeout(() => {
        idleTimer = null;
        if (canIdle()) clipWatch.value = true;
      }, CLIP_IDLE_MS);
    }

    function wakeClip() {
      clipWatch.value = false;
      const active = document.activeElement;
      if (active instanceof HTMLElement && active.closest('.tv-hero-copy')) active.blur();
      armIdle();
    }

    function onHomeKey(event: KeyboardEvent) {
      if (!homeActive.value || !isTv.value || event.repeat) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (!clipActive.value) return;
      if (!clipWatch.value) {
        armIdle();
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      wakeClip();
    }

    function onHomePointer(event: Event) {
      if (!homeActive.value || !isTv.value || !clipActive.value) return;
      if (!clipWatch.value) {
        armIdle();
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      wakeClip();
    }

    watch(
      () => [clipActive.value, playing.value, clipBuffering.value, isTv.value, player.expanded, homeActive.value] as const,
      () => {
        if (!canIdle()) {
          clipWatch.value = false;
          clearIdleTimer();
          return;
        }
        if (!clipWatch.value && !idleTimer) armIdle();
      },
      { immediate: true },
    );

    function syncIdleChrome(idle: boolean) {
      document.documentElement.classList.toggle('tv-clip-idle', idle);
    }

    watch(clipWatch, (idle) => {
      syncIdleChrome(idle);
      if (!idle) return;
      const active = document.activeElement;
      if (active instanceof HTMLElement && active.closest('.tv-hero-copy')) active.blur();
    });

    // Вкладка в keep-alive: при возврате ref'ы не меняются, вотчер хостов
    // молчит — видео оставалось в парковке, и диск залипал превью при
    // играющем звуке. После активации и раскладки синкаем привязку заново.
    onActivated(() => {
      homeActive.value = true;
      void nextTick(() => requestAnimationFrame(resyncClipAttachment));
    });

    onDeactivated(() => {
      homeActive.value = false;
      clipWatch.value = false;
      syncIdleChrome(false);
      clearIdleTimer();
    });

    onBeforeUnmount(() => syncIdleChrome(false));

    onMounted(() => {
      unregisterSkipMotion = registerSkipMotion(animateHardwareSkip);
      window.addEventListener('keydown', onHomeKey, true);
      window.addEventListener('pointerdown', onHomePointer, true);
    });

    usePageRefresh(async () => {
      await player.resync();
      if (player.state.play_source === 'wave') player.invalidateWave();
    });

    const pillText = ref<HTMLElement | null>(null);
    function bindPillText(el: unknown) {
      pillText.value = el instanceof HTMLElement ? el : null;
    }
    const titleRuns = ref(false);
    const titleDuration = ref('12s');
    const lineRuns = ref<[boolean, boolean]>([false, false]);
    const lineDuration = ref<[string, string]>(['12s', '12s']);
    const reduceTitles = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let titleObserver: ResizeObserver | null = null;
    let measureKey = '';

    function readTitleRun(sample: Element | null) {
      if (!(sample instanceof HTMLElement)) return null;
      const host = sample.parentElement?.parentElement;
      if (!(host instanceof HTMLElement)) return null;
      const wide = sample.scrollWidth;
      const run = wide > host.clientWidth + 1;
      return { run, duration: `${Math.max(8, Math.round(wide / 36))}s` };
    }

    function measureTitles() {
      const root = pillText.value;
      if (!root || reduceTitles) {
        measureKey = '';
        if (titleRuns.value) titleRuns.value = false;
        if (lineRuns.value[0] || lineRuns.value[1]) lineRuns.value = [false, false];
        return;
      }
      // Повторный замер с той же шириной и текстом не трогает класс бегущей
      // строки: иначе анимация стартует заново.
      const key = `${root.clientWidth}|${pair.value ? 1 : 0}|${trackLine.value}|${videoLine.value}|${artist.value}|${title.value}`;
      if (key === measureKey) return;
      measureKey = key;
      const samples = Array.from(root.querySelectorAll('.wave-pill-sample'));
      if (!pair.value) {
        const fit = readTitleRun(samples[0] ?? null);
        const run = Boolean(fit?.run);
        if (titleRuns.value !== run) titleRuns.value = run;
        if (fit?.run && titleDuration.value !== fit.duration) titleDuration.value = fit.duration;
        return;
      }
      const next: [boolean, boolean] = [false, false];
      const dur: [string, string] = [...lineDuration.value];
      samples.slice(0, 2).forEach((sample, index) => {
        const fit = readTitleRun(sample);
        if (!fit) return;
        next[index] = fit.run;
        if (fit.run) dur[index] = fit.duration;
      });
      if (lineRuns.value[0] !== next[0] || lineRuns.value[1] !== next[1]) lineRuns.value = next;
      if (lineDuration.value[0] !== dur[0] || lineDuration.value[1] !== dur[1]) lineDuration.value = dur;
    }

    watch([artist, title, trackLine, videoLine, pair], () => {
      void nextTick(measureTitles);
    });

    onMounted(() => {
      void nextTick(measureTitles);
      if (typeof ResizeObserver === 'function') {
        titleObserver = new ResizeObserver(() => measureTitles());
        if (pillText.value) titleObserver.observe(pillText.value);
      }
    });
    onBeforeUnmount(() => titleObserver?.disconnect());
    watch(pillText, (el) => {
      titleObserver?.disconnect();
      if (el && titleObserver) titleObserver.observe(el);
      void nextTick(measureTitles);
    });

    return {
      current,
      title,
      artist,
      pillText,
      titleRuns,
      titleDuration,
      lineRuns,
      lineDuration,
      pair,
      trackLine,
      videoLine,
      trackLiked,
      videoLiked,
      likeMenu,
      onHeart,
      closeLikeMenu,
      likeSide,
      liked,
      playing,
      progress,
      progressSmooth,
      audioLoading,
      clipActive,
      stationName: waveStationName,
      showStation,
      stationCustom,
      resetStation,
      stationSwitching,
      clipMode,
      clipChoices,
      clipChoiceId,
      clipChoiceBusy,
      pickClip,
      stripOpen,
      toggleStrip,
      pokeStrip,
      clipWatch,
      clipBuffering,
      clipBufferPercent,
      homeFrame: computed(() => clipFrameReady.value && clipSurface.value === 'home'),
      showHomePoster: computed(() => clipActive.value && !player.expanded && !(clipFrameReady.value && clipSurface.value === 'home') && coverSrc.value !== ''),
      coverSrc,
      coverShown,
      markCoverBroken,
      discCover,
      heroMeta,
      isTv,
      onListen,
      toggleClips,
      shelfTracks,
      shelfHasMore,
      shelfEl,
      shelfSentinel,
      isCurrentTrack,
      playFavorite,
      trackCover,
      artistsLine,
      onHomeClipHost,
      showJoinWave,
      joinWave,
      togglePlay,
      openExpanded,
      coverVar,
      swipeEl,
      swiping,
      swipeStyle,
      cardPanes,
      paneCover,
      paneLine,
      paneClipLines,
      onCardPointerDown,
      bindPillText,
    };
  },
});
