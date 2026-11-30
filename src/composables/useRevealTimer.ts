import { onBeforeUnmount, ref } from 'vue';

/** Показ по клику и скрытие, если несколько секунд никто не трогает панель. */
export function useRevealTimer(ms = 5000) {
  const open = ref(false);
  let timer: ReturnType<typeof setTimeout> | null = null;

  function clearTimer() {
    if (timer != null) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function arm() {
    clearTimer();
    timer = setTimeout(() => {
      open.value = false;
      timer = null;
    }, ms);
  }

  function toggle() {
    if (open.value) {
      open.value = false;
      clearTimer();
      return;
    }
    open.value = true;
    arm();
  }

  function poke() {
    if (open.value) arm();
  }

  function close() {
    open.value = false;
    clearTimer();
  }

  onBeforeUnmount(clearTimer);

  return { open, toggle, poke, close };
}
