import { computed, defineComponent, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import MiniPlayer from '@/components/MiniPlayer/MiniPlayer.vue';
import TabBar from '@/components/TabBar/TabBar.vue';
import NowPlaying from '@/components/NowPlaying/NowPlaying.vue';
import { refreshActivePage } from '@/composables/usePageRefresh';
import { useAppUpdateStore } from '@/stores/app-update';
import { useLayoutStore } from '@/stores/layout';
import { usePlayerStore } from '@/stores/player';
import { bindTvRemote } from '@/lib/tv-remote';

export default defineComponent({
  name: 'TabsLayout',
  components: { MiniPlayer, TabBar, NowPlaying },
  setup() {
    const route = useRoute();
    const isHome = computed(() => route.path === '/home');
    const isTv = computed(() => useLayoutStore().profile === 'tv');
    const bodyEl = ref<HTMLElement | null>(null);
    const pull = ref(0);
    const refreshing = ref(false);
    const PULL_THRESHOLD = 72;
    const PULL_MAX = 112;
    let pullStartY = 0;
    let pullStartX = 0;
    let pullTracking = false;
    let pullArmed = false;
    let pullTarget: EventTarget | null = null;

    const pullReady = computed(() => !refreshing.value && pull.value >= PULL_THRESHOLD);
    const pullLabel = computed(() => {
      if (refreshing.value) return 'Обновление';
      return pullReady.value ? 'Отпустите, чтобы обновить' : 'Потяните, чтобы обновить';
    });

    function overflowsY(el: HTMLElement): boolean {
      if (el.scrollHeight <= el.clientHeight + 1) return false;
      const oy = getComputedStyle(el).overflowY;
      return oy === 'auto' || oy === 'scroll' || oy === 'overlay';
    }

    /** Жест только у верхнего края. Внутренний скролл (лента чата) не у края — это прокрутка. */
    function pullBlocked(target: EventTarget | null, boundary: HTMLElement): boolean {
      // Колесо станций справа на магнитоле: жест обновления остаётся левее него.
      if (target instanceof Element && target.closest('.grip, .chat-compose, .wave-arc')) return true;
      let node: Element | null = target instanceof Element ? target : null;
      while (node && node !== boundary) {
        if (node instanceof HTMLElement && node.scrollTop > 0 && overflowsY(node)) return true;
        node = node.parentElement;
      }
      return boundary.scrollTop > 0;
    }

    function onPullStart(event: TouchEvent) {
      if (refreshing.value) return;
      const el = bodyEl.value;
      const touch = event.touches[0];
      if (!el || !touch || pullBlocked(event.target, el)) return;
      pullTarget = event.target;
      pullStartY = touch.clientY;
      pullStartX = touch.clientX;
      pullTracking = true;
      pullArmed = false;
    }

    function onPullMove(event: TouchEvent) {
      if (!pullTracking || refreshing.value) return;
      const el = bodyEl.value;
      const touch = event.touches[0];
      if (!el || !touch) return;
      if (pullBlocked(pullTarget, el)) {
        pullTracking = false;
        pull.value = 0;
        return;
      }
      const dy = touch.clientY - pullStartY;
      const dx = touch.clientX - pullStartX;
      if (!pullArmed) {
        if (dy < 10) return;
        if (Math.abs(dx) > dy) {
          pullTracking = false;
          return;
        }
        pullArmed = true;
      }
      event.preventDefault();
      pull.value = Math.min(PULL_MAX, dy * 0.5);
    }

    function onPullEnd() {
      if (!pullTracking) return;
      pullTracking = false;
      if (pull.value < PULL_THRESHOLD) {
        pull.value = 0;
        return;
      }
      pull.value = 56;
      refreshing.value = true;
      void useAppUpdateStore().check();
      const started = Date.now();
      void refreshActivePage(route.name).finally(async () => {
        const wait = 450 - (Date.now() - started);
        if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
        refreshing.value = false;
        pull.value = 0;
      });
    }

    onMounted(() => {
      bodyEl.value?.addEventListener('touchmove', onPullMove, { passive: false });
    });
    onBeforeUnmount(() => {
      bodyEl.value?.removeEventListener('touchmove', onPullMove);
    });

    const player = usePlayerStore();
    let unbindRemote: (() => void) | null = null;
    onMounted(() => {
      unbindRemote = bindTvRemote(
        () => useLayoutStore().profile === 'tv',
        {
          get expanded() {
            return player.expanded;
          },
          openExpanded: () => player.openExpanded(),
          closeExpanded: () => player.closeExpanded(),
          position: () => player.state.position_seconds,
          duration: () => player.durationSeconds,
          seek: (seconds: number) => player.seek(seconds),
        },
      );
    });
    onBeforeUnmount(() => unbindRemote?.());
    // Скролл один на все вкладки. Позицию запоминаем до смены страницы,
    // возвращаем после: иначе «Моё», уехавшее вниз, сдвигает и главную.
    const scrollTops = new Map<string, number>();

    watch(
      () => route.path,
      (_path, previous) => {
        const el = bodyEl.value;
        if (!el || !previous) return;
        scrollTops.set(previous, el.scrollTop);
      },
    );

    watch(
      () => route.path,
      (path) => {
        const el = bodyEl.value;
        if (!el) return;
        el.scrollTop = path === '/home' ? 0 : (scrollTops.get(path) ?? 0);
      },
      { flush: 'post' },
    );

    return { isHome, isTv, bodyEl, pull, pullReady, refreshing, pullLabel, onPullStart, onPullEnd };
  },
});
