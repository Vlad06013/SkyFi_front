import { runOwned } from '@/player/adapters/media-keys';

/**
 * Карантин платформенных костылей медиа-элементов (src/player/drivers).
 * Создание, монтирование и пересоздание <audio>/<video>: Android WebView
 * не отпускает декодер старым элементом, вынутый из документа <video>
 * браузер ставит на паузу, часть WebView не применяет громкость к элементу
 * вне дерева или со скрытием. Здесь — только жизненный цикл элементов:
 * ни потоков, ни решений, что играть. Громкость приходит параметром,
 * слушатели событий навешивает драйвер, забирая элемент.
 */

// --- Аудио: singleton пересоздаётся на каждом новом источнике (WebView). ---

let audio: HTMLAudioElement | null = null;
/**
 * Элемент уже держал ресурс. Следующий поток — только в новом `<audio>`:
 * на Android WebView тот же элемент не отпускает декодер, и пауза +
 * снятие src + load() этого не лечат. На старте нового трека первые
 * кадры вывода — хвост предыдущего (кваканье на миллисекунду).
 */
let elementHeldMedia = false;

/** Элемент уже держал ресурс: у исходящего есть сетевой хвост, который глушим. */
export function audioElementHeldMedia(): boolean {
  return elementHeldMedia;
}

/**
 * Смонтировать аудио-элемент в невидимый хост. Не hidden: часть WebView
 * не применяет громкость к элементу вне дерева или со скрытием, которое
 * выключает аудиовыход.
 */
function mountAudio(el: HTMLAudioElement) {
  if (typeof document === 'undefined' || el.isConnected) return;
  const body = document.body;
  if (!body) return;
  let host = document.getElementById('skyfi-audio');
  if (!host) {
    host = document.createElement('div');
    host.id = 'skyfi-audio';
    host.setAttribute('aria-hidden', 'true');
    // Не hidden: часть WebView не применяет громкость к элементу
    // вне дерева или со скрытием, которое выключает аудиовыход.
    host.style.cssText = 'position:fixed;width:0;height:0;overflow:hidden;pointer-events:none';
    body.appendChild(host);
  }
  host.appendChild(el);
}

/**
 * Свежий аудио-элемент: preload=auto, громкость параметром. Слушателей
 * здесь нет — их навешивает драйвер (bindAudioEvents), когда забирает
 * элемент: elements ничего не знает о политике воспроизведения.
 */
function createAudio(initialVolume: number): HTMLAudioElement {
  const el = new Audio();
  el.preload = 'auto';
  el.volume = initialVolume;
  mountAudio(el);
  return el;
}

/** Текущий аудио-элемент, создавая при необходимости. */
export function ensureAudio(): HTMLAudioElement {
  if (!audio) audio = createAudio(1);
  return audio;
}

/** Отпущенный элемент: пауза и снятие ресурса. Громкость уже 0 с момента смены трека. */
export function releaseAudio(el: HTMLAudioElement) {
  el.muted = true;
  el.volume = 0;
  runOwned(() => el.pause());
  el.removeAttribute('src');
  el.load();
  el.remove();
}

/**
 * Заменить singleton на свежий элемент. Указатель меняем до release:
 * синхронный pause/error старого элемента уже не должен считаться
 * событием текущего плеера.
 */
export function replaceAudioElement(initialVolume: number): HTMLAudioElement {
  const prev = audio;
  const next = createAudio(initialVolume);
  audio = next;
  if (prev) releaseAudio(prev);
  return next;
}

/**
 * Куда ставить новый src. Первый ресурс занимает созданный элемент,
 * каждый следующий — свежий, прежний отпускаем.
 */
export function takeElementForSource(initialVolume: number): HTMLAudioElement {
  const current = ensureAudio();
  if (!elementHeldMedia) {
    elementHeldMedia = true;
    return current;
  }
  return replaceAudioElement(initialVolume);
}

/**
 * Свежий элемент для фоновой буферизации следующего трека: текущий
 * (играющий) НЕ трогаем. Своп — через promoteAudio, когда новый готов.
 */
export function createNextAudio(initialVolume: number): HTMLAudioElement {
  elementHeldMedia = true;
  return createAudio(initialVolume);
}

/** Сделать заранее созданный элемент текущим; прежний возвращаем — вызывающий ставит его на паузу и отпускает. */
export function promoteAudio(next: HTMLAudioElement): HTMLAudioElement | null {
  const prev = audio;
  audio = next;
  return prev ?? null;
}

/** Текущий аудио-элемент — для чтения buffered в UI (шкала буфера) и зонда output. */
export function getAudioElement(): HTMLAudioElement | null {
  return audio;
}

// --- Видео: singleton держится, пока жив плеер; без хоста — в парковке. ---

let video: HTMLVideoElement | null = null;

/**
 * Видео-элемент клипа (singleton). Полноэкранный режим самого <video> —
 * системный плеер, выходим из него сразу: наш экран разворачивает
 * оболочку кнопкой, не элемент. Звук и слушателей здесь нет — глушение
 * по роли устройства и биндинг событий делает драйвер.
 */
export function ensureVideo(): HTMLVideoElement {
  if (!video) {
    video = document.createElement('video');
    video.playsInline = true;
    video.setAttribute('playsinline', '');
    video.setAttribute('webkit-playsinline', '');
    video.controls = false;
    video.disablePictureInPicture = true;
    video.preload = 'auto';
    video.className = 'clip-video';
    video.addEventListener('webkitbeginfullscreen', () => {
      const el = video as (HTMLVideoElement & { webkitExitFullscreen?: () => void }) | null;
      el?.webkitExitFullscreen?.();
    });
    document.addEventListener('fullscreenchange', () => {
      if (document.fullscreenElement === video) void document.exitFullscreen().catch(() => undefined);
    });
  }
  return video;
}

/** Парковка для элемента без видимого хоста: вынутый из документа <video>
 *  браузер ставит на паузу — звук обрывается, поэтому держим невидимый
 *  держатель в body. */
export function parkEl(): HTMLElement {
  if (playbackPark?.isConnected) return playbackPark;
  playbackPark = document.createElement('div');
  playbackPark.setAttribute('aria-hidden', 'true');
  playbackPark.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;overflow:hidden;pointer-events:none';
  document.body.appendChild(playbackPark);
  return playbackPark;
}

/** Видео-элемент клипа (singleton) — для чтения buffered в UI (шкала буфера). */
export function getClipVideoElement(): HTMLVideoElement | null {
  return video;
}

/** Держатель припаркованного видео; создаётся лениво в parkEl. */
let playbackPark: HTMLElement | null = null;
