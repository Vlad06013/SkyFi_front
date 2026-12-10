/** Короткая вспышка кнопки. :active на таче не отпускается после клика. */
const PRESS_MS = 180;

export function flashPress(event: Event) {
  const el = event.currentTarget;
  if (!(el instanceof HTMLElement)) return;
  const button: HTMLElement = el;
  button.classList.add('is-pressed');
  let timer: ReturnType<typeof setTimeout> | null = null;
  const clear = () => {
    if (timer != null) clearTimeout(timer);
    timer = null;
    button.classList.remove('is-pressed');
  };
  timer = setTimeout(clear, PRESS_MS);
  button.addEventListener('pointerup', clear, { once: true });
  button.addEventListener('pointercancel', clear, { once: true });
  button.addEventListener('pointerleave', clear, { once: true });
}
