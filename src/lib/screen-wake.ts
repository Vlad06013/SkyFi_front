/**
 * Экран не гаснет, пока клип должен играть. Выключенная подсветка
 * ставит WebView на паузу и обрывает недокачанный сегмент — следующий
 * заход начинает скачку заново. Wake Lock API, без нативного плагина.
 */

let sentinel: WakeLockSentinel | null = null;
let wanted = false;

function locks(): WakeLock | null {
  if (typeof navigator === 'undefined') return null;
  return navigator.wakeLock ?? null;
}

async function acquire(): Promise<void> {
  if (!wanted || sentinel) return;
  const api = locks();
  if (!api) return;
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
  try {
    const lock = await api.request('screen');
    if (!wanted) {
      void lock.release().catch(() => undefined);
      return;
    }
    sentinel = lock;
    lock.addEventListener('release', () => {
      if (sentinel === lock) sentinel = null;
      if (wanted && document.visibilityState === 'visible') void acquire();
    });
  } catch {
    /* нет поддержки или страница скрыта */
  }
}

/** Держать подсветку, пока клип должен играть (включая буферизацию). */
export function holdScreenAwake(): void {
  wanted = true;
  void acquire();
}

/** Отпустить: пауза и аудио без картинки экрану спать не мешают. */
export function releaseScreenAwake(): void {
  wanted = false;
  const current = sentinel;
  sentinel = null;
  if (current) void current.release().catch(() => undefined);
}

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && wanted) void acquire();
  });
}
