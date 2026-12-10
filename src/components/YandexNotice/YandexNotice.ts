import { computed, defineComponent, onBeforeUnmount, ref } from 'vue';
import { useRouter } from 'vue-router';
import { dismissYandexNotice, yandexNoticeOpen } from '@/composables/useYandexNotice';
import { toastSwipe } from '@/components/AppToast/AppToast';

export default defineComponent({
  name: 'YandexNotice',
  setup() {
    const router = useRouter();
    const x = ref(0);
    const dragging = ref(false);
    let generation = 0;
    let stopPointer: (() => void) | null = null;

    const faceStyle = computed(() => {
      if (!dragging.value && x.value === 0) return undefined;
      const opacity = Math.max(0, 1 - Math.abs(x.value) / 280);
      return {
        transform: `translateX(${x.value}px)`,
        opacity: String(opacity),
        transition: dragging.value ? 'none' : 'transform .18s ease, opacity .18s ease',
      };
    });

    function flyOff(dx: number) {
      const mine = generation;
      dragging.value = false;
      x.value = (dx >= 0 ? 1 : -1) * Math.max(window.innerWidth, 480);
      window.setTimeout(() => {
        if (mine !== generation) return;
        dismissYandexNotice();
        x.value = 0;
      }, 180);
    }

    function onPointerDown(event: PointerEvent) {
      if (event.button !== 0) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('button')) return;

      const startX = event.clientX;
      const startY = event.clientY;
      const pointerId = event.pointerId;
      let claimed = false;

      const move = (next: PointerEvent) => {
        if (next.pointerId !== pointerId) return;
        const dx = next.clientX - startX;
        const dy = next.clientY - startY;
        if (!claimed) {
          if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
          if (Math.abs(dy) > Math.abs(dx)) {
            cleanup();
            return;
          }
          claimed = true;
          dragging.value = true;
        }
        if (next.cancelable) next.preventDefault();
        x.value = dx;
      };

      const up = (next: PointerEvent) => {
        if (next.pointerId !== pointerId) return;
        cleanup();
        const dx = next.clientX - startX;
        const dy = next.clientY - startY;
        dragging.value = false;
        if (toastSwipe(dx, dy) === 'dismiss') {
          flyOff(dx);
          return;
        }
        x.value = 0;
      };

      const cancel = (next: PointerEvent) => {
        if (next.pointerId !== pointerId) return;
        cleanup();
        dragging.value = false;
        x.value = 0;
      };

      function cleanup() {
        window.removeEventListener('pointermove', move, true);
        window.removeEventListener('pointerup', up, true);
        window.removeEventListener('pointercancel', cancel, true);
        if (stopPointer === cleanup) stopPointer = null;
      }

      stopPointer = cleanup;
      window.addEventListener('pointermove', move, { capture: true, passive: false });
      window.addEventListener('pointerup', up, { capture: true });
      window.addEventListener('pointercancel', cancel, { capture: true });
    }

    function connect() {
      void router.push('/settings/accounts');
    }

    onBeforeUnmount(() => stopPointer?.());

    return { open: yandexNoticeOpen, faceStyle, onPointerDown, connect };
  },
});
