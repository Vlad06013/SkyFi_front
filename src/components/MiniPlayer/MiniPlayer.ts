import { computed, defineComponent, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { storeToRefs } from 'pinia';
import { openExpanded, skipNext, skipPrevious, togglePlay } from '@/player/adapters/ui';
import { registerSkipMotion } from '@/player/adapters/skip-motion';
import { usePlayerStore } from '@/player/runtime/store';
import { clipBuffering, clipBufferPercent } from '@/player/drivers/video/video-buffer';
import { clipFrameReady, clipSurface, setMiniClipHost } from '@/player/drivers/video/video-driver';
import ClipLikeMenu from '@/components/ClipLikeMenu/ClipLikeMenu.vue';
import ClipSpinner from '@/components/ClipSpinner/ClipSpinner.vue';
import CoverMark from '@/components/CoverMark/CoverMark.vue';
import { useCoverFallback } from '@/composables/useCoverFallback';
import { useEntityLink } from '@/composables/useEntityLink';
import { useResolvedClip } from '@/composables/useResolvedClip';
import { trackPointer } from '@/lib/pointer-drag';
import { artistsLine, coverVar, snapshotCover } from '@/lib/cover';
import { resolveUrl } from '@/lib/endpoints';
import SourceBadge from '@/components/SourceBadge/SourceBadge.vue';
import type { AnySnapshot } from '@/types';

const paneGap = 20;
const tapSlop = 8;
/** Коммит свайпа — от ~трети ширины панели: мелкий драг не должен переключать. */
const swipeThresholdRatio = 0.3;
const swipeThresholdMin = 96;
const settleDebounceMs = 90;

export default defineComponent({
  name: 'MiniPlayer',
  components: { ClipLikeMenu, ClipSpinner, CoverMark, SourceBadge },
  setup() {
    const player = usePlayerStore();
    const { current, previewNext, previewPrevious, progress, progressSmooth, clipActive, clipMode, clipPlaybackVideo, audioLoading } =
      storeToRefs(player);
    /** Превью клипа на треке: обложка видео-снапшота, пока нет кадра. */
    const clipCover = computed(() => resolveUrl(clipPlaybackVideo.value?.cover_url));
    /** Фактическое воспроизведение (не мнение сервера) — для иконки плеера. */
    const playing = computed(() => player.isPlaying);
    const { skipRestartAfter } = player;
    const { pair, trackLine, videoLine, trackLiked, videoLiked, liked, likeMenu, onHeart, closeLikeMenu, likeSide } =
      useResolvedClip();
    const { entityLinkPending, openArtist, openTrackAlbum } = useEntityLink();

    /** Хост клипа в центральной панели: сворачивание переносит видео сюда. */
    const clipHostEl = ref<HTMLElement | null>(null);
    watch(clipHostEl, (el) => setMiniClipHost(el));
    function onClipHost(el: unknown) {
      clipHostEl.value = el instanceof HTMLElement ? el : null;
    }
    const trackEl = ref<HTMLElement | null>(null);
    const dragging = ref(false);
    let startClientX = 0;
    let startScroll = 0;
    let lastDx = 0;
    let settleTimer: ReturnType<typeof setTimeout> | null = null;

    const { markCoverBroken, coverShown } = useCoverFallback();

    const panes = computed(() => {
      const now = current.value;
      if (!now) return [];
      const toPane = (snapshot: AnySnapshot, currentPane = false) => ({
        snapshot,
        title: currentPane && pair.value ? trackLine.value : snapshot.title,
        artist:
          currentPane && pair.value
            ? videoLine.value
            : `${artistsLine(snapshot.artists)}${snapshot.type === 'video' ? ' · клип' : ''}`,
        cover:
          currentPane && clipActive.value && snapshot.type !== 'video' && clipCover.value
            ? clipCover.value
            : snapshotCover(snapshot),
      });
      return [
        toPane(previewPrevious.value ?? now),
        toPane(now, true),
        toPane(previewNext.value ?? now),
      ];
    });

    function slotOffset(index: number) {
      const el = trackEl.value;
      if (!el) return 0;
      return index * (el.clientWidth + paneGap);
    }

    function centerInstant() {
      const el = trackEl.value;
      if (!el) return;
      el.scrollLeft = slotOffset(1);
    }

    /** Ширина вьюпорта появляется не в тот же кадр, что монтирование. Пока её нет — слева виден сосед, его кнопка не текущий трек. */
    function centerSoon() {
      nextTick(() => {
        requestAnimationFrame(() => {
          if (!trackEl.value?.clientWidth) {
            requestAnimationFrame(centerInstant);
            return;
          }
          centerInstant();
        });
      });
    }

    function paneIsCurrent(index: number) {
      const pane = panes.value[index];
      const now = current.value;
      if (!pane || !now) return false;
      return (
        pane.snapshot.type === now.type &&
        pane.snapshot.source_type === now.source_type &&
        pane.snapshot.source_id === now.source_id
      );
    }

    function scrollToSlot(index: number) {
      trackEl.value?.scrollTo({ left: slotOffset(index), behavior: 'smooth' });
    }

    /** Докрутка до края после отпускания; cancel(flush) — прервать (flush: применить коммит сразу). */
    let endAnim: { token: object; cancel: (flush: boolean) => void } | null = null;

    /**
     * Докатываем ленту до края и коммитим на месте. Если пересаживать
     * контент сразу по отпусканию, панель «исчезает» и перерисовывается
     * на месте (рывок). Пока лента едет, контент прежний; на краю
     * соседняя панель совпадает с новым текущим — пересадка незаметна.
     */
    function settleToEdge(slot: number, arrive: () => void) {
      endAnim?.cancel(false);
      const el = trackEl.value;
      if (!el) {
        arrive();
        return;
      }
      const target = slotOffset(slot);
      const from = el.scrollLeft;
      const dist = target - from;
      if (Math.abs(dist) < 1) {
        arrive();
        return;
      }
      const token = {};
      let raf = 0;
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (endAnim?.token === token) endAnim = null;
        arrive();
      };
      const start = performance.now();
      const tick = (now: number) => {
        if (endAnim?.token !== token) return;
        const t = Math.min(1, (now - start) / 180);
        const eased = 1 - (1 - t) ** 3;
        el.scrollLeft = t === 1 ? target : from + dist * eased;
        if (t < 1) raf = requestAnimationFrame(tick);
        else finish();
      };
      raf = requestAnimationFrame(tick);
      endAnim = {
        token,
        cancel: (flush) => {
          cancelAnimationFrame(raf);
          if (flush) finish();
          else if (endAnim?.token === token) endAnim = null;
        },
      };
    }

    function commitNext() {
      if (!player.canStepNext) {
        scrollToSlot(1);
        return;
      }
      settleToEdge(2, () => {
        skipNext();
        centerInstant();
      });
    }

    function commitPrev() {
      const restartOnly = player.positionSeconds > skipRestartAfter;
      if (!player.canStepPrevious) {
        scrollToSlot(1);
        return;
      }
      // Рестарт без смены панели: контент не меняется, коммитим сразу.
      if (restartOnly) {
        void skipPrevious();
        scrollToSlot(1);
        return;
      }
      settleToEdge(0, () => {
        void skipPrevious();
        centerInstant();
      });
    }

    function onSettled() {
      // Страховка для скроллов мимо пальца: свайп коммитится в pointerup,
      // здесь только возвращаем ленту в центр/дожимаем край.
      if (dragging.value) return;
      if (endAnim) return;
      const el = trackEl.value;
      if (!el) return;
      const step = el.clientWidth + paneGap;
      if (!step) return;
      const index = Math.round(el.scrollLeft / step);
      if (index >= 2) commitNext();
      else if (index <= 0) commitPrev();
    }

    function onScroll() {
      if (settleTimer) clearTimeout(settleTimer);
      settleTimer = setTimeout(onSettled, settleDebounceMs);
    }

    let disarmTapClick: (() => void) | null = null;

    /** Глушит ближайший click (capture) — хвостовой клик жеста: драг/свайп
     *  не должен доставаться кнопкам под пальцем (название трека/артист,
     *  кнопки уже открытого плеера). Новый pointerdown или 500 мс — снимают. */
    function swallowUpcomingClick() {
      disarmTapClick?.();
      let timer: ReturnType<typeof setTimeout> | null = null;
      const disarm = () => {
        if (timer) clearTimeout(timer);
        window.removeEventListener('click', swallow, true);
        window.removeEventListener('pointerdown', disarm, true);
        if (disarmTapClick === disarm) disarmTapClick = null;
      };
      const swallow = (event: MouseEvent) => {
        event.stopPropagation();
        event.preventDefault();
        disarm();
      };
      disarmTapClick = disarm;
      window.addEventListener('click', swallow, { capture: true, once: true });
      window.addEventListener('pointerdown', disarm, { capture: true, once: true });
      timer = setTimeout(disarm, 500);
    }

    /** Тап по бару открывает развёртку, но хвостовой click этого же жеста не должен
     *  доставаться кнопкам уже открытого плеера (название трека/артист в футере). */
    function openExpandedGuarded() {
      swallowUpcomingClick();
      openExpanded();
    }

    function onDragStart(event: PointerEvent) {
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      // Лайк и play — свои кнопки, жест по ним не свайп. Название/исполнитель
      // (.mp-link) — тоже кнопки, но жест по ним теперь листает: драг глушит
      // их click (баг 48 сузил ссылку до ширины текста — длинное название
      // закрывало весь бар, и свайп негде было поймать).
      if (event.target instanceof Element && event.target.closest('.icon-btn, .fab')) return;
      const startedOnLink = event.target instanceof Element && event.target.closest('.mp-link') != null;
      const el = trackEl.value;
      if (!el) return;
      // Новый жест посреди докрутки: коммит не теряем, применяем сразу.
      endAnim?.cancel(true);
      startClientX = event.clientX;
      startScroll = el.scrollLeft;
      lastDx = 0;
      dragging.value = true;
      trackPointer(event, {
        move: (next) => {
          lastDx = next.clientX - startClientX;
          el.scrollLeft = startScroll - lastDx;
        },
        up: () => {
          dragging.value = false;
          if (Math.abs(lastDx) < tapSlop) {
            // Тап по названию/артисту обрабатывает родной click (переход
            // на альбом/артиста); тап по остальному бару — развёртка.
            if (!startedOnLink) openExpandedGuarded();
            return;
          }
          // Драг по ссылке: click этой же панели — хвост жеста, не переход.
          if (startedOnLink) swallowUpcomingClick();
          // Коммит — сразу по пальцу, не по остановке smooth-скролла (баг 15):
          // дебаунс settle схлопывал быстрые свайпы в один, терял коммит,
          // начатый во время нового драга, а лента, уже стоящая на краю,
          // не слала scroll-событий — свайп «не давал» переключить вовсе.
          const threshold = Math.max(swipeThresholdMin, el.clientWidth * swipeThresholdRatio);
          if (lastDx <= -threshold) commitNext();
          else if (lastDx >= threshold) commitPrev();
          else scrollToSlot(1);
        },
        cancel: () => {
          dragging.value = false;
          scrollToSlot(1);
        },
      });
    }

    /** Пульт: влево/вправо не сдвигают ленту, вверх возвращает фокус на страницу. */
    function onRemoteKey(event: KeyboardEvent) {
      const left = event.key === 'ArrowLeft' || event.keyCode === 21;
      const right = event.key === 'ArrowRight' || event.keyCode === 22;
      const up = event.key === 'ArrowUp' || event.keyCode === 19;
      const down = event.key === 'ArrowDown' || event.keyCode === 20;
      if (left || right) {
        event.preventDefault();
        event.stopPropagation();
        centerInstant();
        return;
      }
      if (!up && !down) return;
      event.preventDefault();
      if (up) {
        const body = document.querySelector('.sky-body');
        if (body instanceof HTMLElement) {
          body.tabIndex = -1;
          body.focus();
        }
        return;
      }
      const tab = document.querySelector('.tabbar .tab.on, .tabbar .tab');
      if (tab instanceof HTMLElement) tab.focus();
    }

    function onResize() {
      if (!dragging.value) centerInstant();
    }

    let widthObserver: ResizeObserver | null = null;
    let unregisterSkipMotion: (() => void) | null = null;

    function onLike(index: number, event: MouseEvent) {
      if (index === 1) onHeart(event);
    }

    function onTogglePlay(index: number) {
      if (paneIsCurrent(index)) togglePlay();
    }

    watch(
      () =>
        current.value
          ? `${current.value.type}:${current.value.source_type}:${current.value.source_id}`
          : null,
      () => centerSoon(),
    );

    onMounted(() => {
      unregisterSkipMotion = registerSkipMotion((direction) => {
        if (player.expanded) return false;
        if (direction === 'next') {
          if (!previewNext.value) return false;
          commitNext();
          return true;
        }
        if (player.positionSeconds > player.skipRestartAfter || !previewPrevious.value) return false;
        commitPrev();
        return true;
      });
      centerSoon();
      window.addEventListener('resize', onResize);
      const el = trackEl.value;
      if (el && typeof ResizeObserver !== 'undefined') {
        widthObserver = new ResizeObserver(() => {
          if (!dragging.value) centerInstant();
        });
        widthObserver.observe(el);
      }
    });

    onBeforeUnmount(() => {
      unregisterSkipMotion?.();
      widthObserver?.disconnect();
      widthObserver = null;
      endAnim?.cancel(false);
      disarmTapClick?.();
      // Хост ещё в документе: уводим video до того, как Vue снимет узел и браузер поставит паузу.
      setMiniClipHost(null);
      if (settleTimer) clearTimeout(settleTimer);
      window.removeEventListener('resize', onResize);
    });

    return {
      current,
      pair,
      entityLinkPending,
      openArtist,
      openTrackAlbum,
      liked,
      trackLiked,
      videoLiked,
      likeMenu,
      closeLikeMenu,
      likeSide,
      playing,
      panes,
      progress,
      progressSmooth,
      clipActive,
      clipMode,
      clipCover,
      clipHostEl,
      clipBuffering,
      clipBufferPercent,
      audioLoading,
      miniFrame: computed(() => clipFrameReady.value && clipSurface.value === 'mini'),
      onClipHost,
      trackEl,
      coverVar,
      coverShown,
      markCoverBroken,
      resolveUrl,
      onDragStart,
      onScroll,
      onRemoteKey,
      onLike,
      onTogglePlay,
      paneIsCurrent,
    };
  },
});
