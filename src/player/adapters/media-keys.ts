import { usePlayerStore } from '@/player/runtime/store';
import { noteMediaScrub, stopMediaScrub } from '@/lib/media-scrub';
import { playSkipMotion } from '@/player/adapters/skip-motion';

/**
 * Адаптер медиа-клавиш (клавиатура, гарнитура, руль, браузерная
 * MediaSession): нормализует нажатия/удержания в команды плеера
 * (транспорт, next/previous, перемотка media-scrub). Здесь же счётчик
 * owned — защита от эха собственных play()/pause() драйверов, чтобы
 * программная пауза элемента не уходила на сервер как внешняя команда.
 */

/** Наши play/pause не должны выглядеть как нажатие медиа-клавиши. */
let owned = 0;

export function runOwned(run: () => void) {
  owned += 1;
  try {
    run();
  } finally {
    window.setTimeout(() => {
      owned = Math.max(0, owned - 1);
    }, 50);
  }
}

export async function runOwnedAsync(run: () => Promise<void>) {
  owned += 1;
  try {
    await run();
  } finally {
    window.setTimeout(() => {
      owned = Math.max(0, owned - 1);
    }, 50);
  }
}

/** Пауза/плей пришли от клавиши или системы, не от нашего кода. */
export function noteExternalTransport(playing: boolean) {
  if (owned > 0) return;
  const player = usePlayerStore();
  if (!player.isActiveDevice) return;
  void player.hardwareTransport(playing ? 'play' : 'pause');
}

let skipAt = 0;

/** Скип с антидребезгом: потоки повторов (руль, клавиатура) не листают пачкой. */
export function hardwareSkip(direction: 'next' | 'prev') {
  stopMediaScrub();
  const now = Date.now();
  if (now - skipAt < 400) return;
  skipAt = now;
  if (playSkipMotion(direction)) return;
  const player = usePlayerStore();
  if (direction === 'next') player.skipNext();
  else void player.skipPrevious();
}

function isTypingTarget(target: EventTarget | null) {
  return target instanceof HTMLElement && !!target.closest('input, textarea, [contenteditable="true"]');
}

// --- Клавиатура: короткое нажатие next/prev — skip, удержание — перемотка.
// Повторы keydown показывают, что клавишу держат: первый повтор приходит
// раньше HOLD_SKIP_MS — отменяем отложенный skip и уходим в scrub
// (media-scrub). Таймер чуть длиннее системной задержки первого повтора.

const HOLD_SKIP_MS = 550;

let holdTimer: ReturnType<typeof setTimeout> | null = null;

function cancelKeyboardHold() {
  if (holdTimer) {
    clearTimeout(holdTimer);
    holdTimer = null;
  }
}

/** keydown MediaTrackNext/Previous. repeat=true — клавишу держат. */
export function keyboardTrackKey(direction: 'next' | 'prev', repeat: boolean) {
  if (!repeat) {
    cancelKeyboardHold();
    holdTimer = setTimeout(() => {
      holdTimer = null;
      hardwareSkip(direction); // короткое нажатие
    }, HOLD_SKIP_MS);
    return;
  }
  cancelKeyboardHold();
  noteMediaScrub(direction === 'next' ? 1 : -1);
}

/** keyup MediaTrackNext/Previous: отпустили — сразу глушим перемотку. */
export function releaseMediaTrackKey() {
  cancelKeyboardHold();
  stopMediaScrub();
}

/**
 * Медиа-клавиши клавиатуры и пульта. Без этого браузер глушит только
 * аудио-элемент и на бэк ничего не уходит, а следующий/предыдущий молчат.
 */
export function bindMediaKeys() {
  const player = usePlayerStore();
  window.addEventListener('keydown', (event) => {
    if (isTypingTarget(event.target)) return;
    if (event.code === 'MediaTrackNext') {
      event.preventDefault();
      keyboardTrackKey('next', event.repeat);
    } else if (event.code === 'MediaTrackPrevious') {
      event.preventDefault();
      keyboardTrackKey('prev', event.repeat);
    } else if (event.code === 'MediaPlayPause') {
      if (event.repeat) return;
      event.preventDefault();
      stopMediaScrub();
      void player.hardwareTransport(player.state.is_playing ? 'pause' : 'play');
    }
  });
  window.addEventListener('keyup', (event) => {
    if (event.code === 'MediaTrackNext' || event.code === 'MediaTrackPrevious') {
      releaseMediaTrackKey();
    }
  });

  const session = navigator.mediaSession;
  if (!session) return;
  const set = (action: MediaSessionAction, run: MediaSessionActionHandler) => {
    try {
      session.setActionHandler(action, run);
    } catch {
      /* это действие браузер не отдаёт */
    }
  };
  set('play', () => {
    stopMediaScrub();
    void player.hardwareTransport('play');
  });
  set('pause', () => {
    stopMediaScrub();
    void player.hardwareTransport('pause');
  });
  set('nexttrack', () => hardwareSkip('next'));
  set('previoustrack', () => hardwareSkip('prev'));
  // Удержание FF/REW (где браузер его отдаёт) — та же перемотка, что на руле.
  set('seekforward', () => noteMediaScrub(1));
  set('seekbackward', () => noteMediaScrub(-1));
}
