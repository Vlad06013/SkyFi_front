import type Hls from 'hls.js';
import type { ErrorData, Level, MediaPlaylist } from 'hls.js';
import { isUnmeteredConnection, startupHeight } from '@/lib/hls-warm';

/**
 * HLS-движок (api.md §8.1): обёртка над hls.js — отложенный импорт
 * библиотеки, жизненный цикл плеера, аудиодорожки (дубляжи из EXT-X-MEDIA
 * манифеста) и качество (ABR с потолком или фиксированный уровень).
 * Оркестрацией владеет useVideoPlayback: ретраи, фолбэк на прогрессив,
 * позиция — снаружи.
 */

/** Аудиодорожка клипа для UI: маппинг EXT-X-MEDIA манифеста (hls.audioTracks). */
export interface ClipAudioTrack {
  /** id дорожки hls.js строкой — ключ выбора (lang у YouTube-манифестов нет). */
  id: string;
  label: string;
  lang: string;
  default: boolean;
}

export interface HlsEngineHooks {
  /** Фатальная ошибка манифеста/сегментов: снаружи один ретрай get-url, потом фолбэк. */
  onError: () => void;
  /** Высоты видео из разобранного манифеста — пункты селекта качества. */
  onHeights: (heights: number[]) => void;
  /** Дорожки из манифеста (дедуплицированные) — пункты селекта озвучки. */
  onAudioTracks: (tracks: ClipAudioTrack[]) => void;
}

const noopHooks: HlsEngineHooks = {
  onError: () => undefined,
  onHeights: () => undefined,
  onAudioTracks: () => undefined,
};

let hls: Hls | null = null;
/** Последняя фатальная ошибка (details hls.js) — для диагностической пробы. */
let lastFatalError: string | null = null;
/** Промис создания инстанса: без него параллельные hlsLoad (applyHls зовётся
 *  и из loadVideo, и из вотчера clipStreams) до резолва import создавали два
 *  инстанса — второй перезаписывал singleton, не будучи аттачнутым, и вся
 *  настройка (качество/дорожки) уходила в пустышку с пустым levels. */
let hlsPromise: Promise<Hls> | null = null;
let hooks = noopHooks;
let attachedEl: HTMLVideoElement | null = null;
let activeManifest: string | null = null;
/** Желаемая дорожка (id): применяем на старте и после каждой смены манифеста. */
let desiredAudioId: string | null = null;
/** null — ABR (потолок capHeight); иначе фиксированная высота. */
let fixedHeight: number | null = null;
let capHeight = 720;
/**
 * Комбинация качества, уже применённая к живой сессии. Повторное применение
 * того же значения пропускаем: currentLevel дёргает flush+перезагрузку буфера,
 * и фоновые reapply (TTL, ретрай get-url) иначе роняли бы воспроизведение,
 * а в auto — сбрасывали бы подъём ABR на низкое качество.
 */
let appliedQualityKey: string | null = null;

export function setHlsHooks(value: HlsEngineHooks): void {
  hooks = value;
}

/** MSE есть не везде (старые WebView): снаружи по false уходит на прогрессив. */
export async function hlsSupported(): Promise<boolean> {
  const { default: HlsCtor } = await import('hls.js');
  return HlsCtor.isSupported();
}

async function ensureHls(): Promise<Hls> {
  if (hls) return hls;
  if (!hlsPromise) {
    hlsPromise = createHls();
    // Сбой создания (import/инициализация) не кешируем — следующий вызов повторит.
    hlsPromise.catch(() => {
      hlsPromise = null;
    });
  }
  return hlsPromise;
}

async function createHls(): Promise<Hls> {
  const { default: HlsCtor } = await import('hls.js');
  const created = new HlsCtor({
    // Цель форвард-буфера — max(8 * maxBufferSize / битрейт, maxBufferLength),
    // сверху maxMaxBufferLength. Дефолтные 60 МБ раздували цель до 600 с,
    // потолок 60 с — это ~30% ролика: сегменты уже лежали ответом, а старт
    // ждал, пока очередь дотрансмьюксится, и полоса прыгала сразу на треть.
    // Хватает пары сегментов, остальное догоняется уже во время игры.
    maxBufferSize: 8 * 1000 * 1000,
    maxBufferLength: 8,
    maxMaxBufferLength: 16,
    // Иначе при startLevel -1 hls.js качает первый сегмент НИЖНЕЙ ступени
    // только чтобы измерить полосу и в буфер его не кладёт. Эту ступень
    // предзагрузка не греет (греем выбранную), холодный origin-pull
    // занимает десятки секунд — картинка стоит, хотя свой уровень уже в кеше.
    testBandwidth: false,
    fragLoadPolicy: {
      default: {
        // Холодный высокобитрейтный сегмент relay тянет с YouTube 10–20+ с
        // (апстрим задушен, бэк буферизует целиком): дефолтные 10 с TTFB
        // обрывали запрос до первого байта — сегмент не докачивался, кеш
        // не прогревался, ретраи крутили тот же canceled по кругу. Ждём
        // дольше: сегмент докачивается, бэк его кеширует, повторы мгновенны.
        maxTimeToFirstByteMs: 30000,
        maxLoadTimeMs: 120000,
        // Четыре обрыва по 30 с — это две минуты без единого сегмента, и
        // каждый обрыв может начать origin-pull заново. Одной повторной
        // попытки хватает: старт идёт со ступени, которая успевает доехать.
        timeoutRetry: {
          maxNumRetry: 1,
          retryDelayMs: 0,
          maxRetryDelayMs: 0,
        },
        errorRetry: {
          maxNumRetry: 6,
          retryDelayMs: 1000,
          maxRetryDelayMs: 8000,
        },
      },
    },
  });
  created.on(HlsCtor.Events.ERROR, (_event, data: ErrorData) => {
    // Нефатальные hls.js переживает сам (свои ретраи сегментов/плейлистов).
    if (data.fatal) {
      lastFatalError = String(data.details);
      hooks.onError();
    }
  });
  created.on(HlsCtor.Events.MANIFEST_PARSED, () => {
    hooks.onHeights(created.levels.map((level) => level.height));
    applyQuality(created);
  });
  created.on(HlsCtor.Events.AUDIO_TRACKS_UPDATED, () => {
    hooks.onAudioTracks(mapAudioTracks(created.audioTracks));
    applyAudioTrack(created);
  });
  hls = created;
  // DEV-диагностика: доступ к инстансу из консоли (window.__hls).
  if (import.meta.env.DEV && typeof window !== 'undefined') {
    (window as unknown as { __hls: Hls }).__hls = created;
  }
  return created;
}

/**
 * Поставить манифест в элемент. Результат: был ли аттач/смена источника —
 * снаружи по этому флагу фиксируют позицию для resume (loadedmetadata
 * придёт после и отыграет её).
 */
export async function hlsLoad(
  el: HTMLVideoElement,
  manifestUrl: string,
  startPosition?: number,
): Promise<boolean> {
  const instance = await ensureHls();
  if (attachedEl === el && activeManifest === manifestUrl) return false;
  if (attachedEl !== el) {
    instance.attachMedia(el);
    attachedEl = el;
  }
  instance.loadSource(manifestUrl);
  // loadSource зовёт startLoad(-1), а hls.js подставляет lastCurrentTime
  // прошлого ролика на том же элементе. Явная позиция это перекрывает.
  if (startPosition != null) instance.startLoad(startPosition);
  activeManifest = manifestUrl;
  // Новый манифест — качество применяем заново на MANIFEST_PARSED.
  appliedQualityKey = null;
  lastFatalError = null;
  return true;
}

/** Отключить HLS-сессию: элемент освобождается под обычный src (прогрессив/стоп). */
export function hlsDetach(): void {
  const el = attachedEl;
  if (hls && el) {
    hls.detachMedia();
    el.removeAttribute('src');
    el.load();
  }
  attachedEl = null;
  activeManifest = null;
  appliedQualityKey = null;
}

/** Фатальная сетевая ошибка останавливает загрузку hls.js — будим после ретрая get-url. */
export function hlsResume(): void {
  if (hls && attachedEl) hls.startLoad();
}

/** Снимок для диагностической пробы (health-журнал): играющая ступень и
 *  последняя фатальная ошибка. В auto геттер currentLevel отдаёт уровень
 *  играющего фрагмента — для диагностики это и нужно. */
export function hlsStatus(): { height: number | null; error: string | null } {
  const instance = hls;
  if (!instance || !attachedEl) return { height: null, error: lastFatalError };
  const level = instance.currentLevel >= 0 ? instance.levels[instance.currentLevel] : null;
  return { height: level?.height ?? null, error: lastFatalError };
}

/** Желание дорожки (id из ClipAudioTrack): запоминаем и применяем к живой сессии. */
export function hlsSetAudioTrack(id: string | null): void {
  desiredAudioId = id;
  if (hls && attachedEl) applyAudioTrack(hls);
}

function applyAudioTrack(instance: Hls): void {
  const resolved = resolveAudioTrackId(mapAudioTracks(instance.audioTracks), desiredAudioId);
  if (resolved != null && String(instance.audioTrack) !== resolved) {
    instance.audioTrack = Number(resolved);
  }
}

/** Качество: auto — ABR с потолком height; иначе фиксированный уровень. */
export function hlsSetQuality(options: { auto: boolean; height: number }): void {
  capHeight = options.height;
  fixedHeight = options.auto ? null : options.height;
  if (import.meta.env.DEV) console.log('[hls] setQuality', JSON.stringify(options), 'attached=', !!attachedEl);
  if (hls && attachedEl) applyQuality(hls);
}

function applyQuality(instance: Hls): void {
  const levels = instance.levels;
  if (!levels.length) {
    // Манифест ещё не разобран — применится на MANIFEST_PARSED.
    if (import.meta.env.DEV) console.log('[hls] applyQuality SKIP: уровней нет');
    return;
  }
  const key = fixedHeight == null ? `auto:${capHeight}` : `fixed:${fixedHeight}`;
  if (key === appliedQualityKey) {
    if (import.meta.env.DEV) console.log('[hls] applyQuality SKIP', key);
    return;
  }
  const wasAuto = appliedQualityKey != null && appliedQualityKey.startsWith('auto:');
  const fromFixed = appliedQualityKey != null && !wasAuto;
  appliedQualityKey = key;
  if (fixedHeight == null) {
    // autoLevelCapping — индекс в hls.levels (они отсортированы по высоте).
    const cap = pickLevelIndex(levels, capHeight);
    instance.autoLevelCapping = cap;
    if (fromFixed) {
      // С фиксированной ступени обратно в ABR: currentLevel -1 включает авто.
      instance.currentLevel = -1;
    } else if (!wasAuto) {
      // Новый ролик. currentLevel = -1 здесь же записывает startLevel = -1,
      // и hls.js перед стартом качает нижнюю ступень «на пробу», не буферизуя её.
      // На Wi-Fi первый фрагмент — потолок (его греет предзагрузка). На LTE
      // потолок 4K холодный и не успевает отдать байт: стартуем не выше 720.
      instance.startLevel = pickLevelIndex(levels, startupHeight(levels[cap]?.height ?? capHeight, isUnmeteredConnection()));
    }
    if (import.meta.env.DEV) {
      console.log('[hls] applyQuality', key, '-> capping', instance.autoLevelCapping,
        'height', levels[cap]?.height, 'start', instance.startLevel);
    }
  } else {
    const picked = pickLevelIndex(levels, fixedHeight);
    const fresh = !wasAuto && !fromFixed;
    const startup = fresh
      ? pickLevelIndex(levels, startupHeight(levels[picked]?.height ?? fixedHeight, isUnmeteredConnection()))
      : picked;
    if (startup === picked) {
      instance.autoLevelCapping = -1;
      instance.currentLevel = picked;
    } else {
      // LTE и выбран 4K. currentLevel на 4K — это immediateLevelSwitch:
      // первый фрагмент уходит в холодный high-itag, таймаут его обрывает,
      // и за минуту в буфере ничего нет. Стартуем с низкой ступени, потолок
      // оставляем выбранным — ABR поднимется, уже начатый кусок не сбрасывая.
      instance.startLevel = startup;
      instance.autoLevelCapping = picked;
    }
    // NB: геттер currentLevel возвращает уровень играющего фрагмента (лагает) —
    // логируем установленный индекс, а не геттер.
    if (import.meta.env.DEV) {
      console.log('[hls] applyQuality', key, '-> level', picked, 'start', startup, 'height', levels[startup]?.height);
    }
  }
}

/**
 * YouTube кладёт в манифест одинаковые дорожки («Default» под разными
 * группами битрейтов) — в UI это один пункт, дедупликация по lang+label.
 */
export function mapAudioTracks(
  tracks: Array<Pick<MediaPlaylist, 'id' | 'name' | 'lang' | 'default'>>,
): ClipAudioTrack[] {
  const seen = new Set<string>();
  const mapped: ClipAudioTrack[] = [];
  for (const track of tracks) {
    const lang = track.lang ?? '';
    const label = track.name || lang || `Дорожка ${track.id + 1}`;
    const key = `${lang}|${label}`;
    if (seen.has(key)) continue;
    seen.add(key);
    mapped.push({ id: String(track.id), label, lang, default: track.default });
  }
  return mapped;
}

/** Выбор дорожки: желаемая, если жива; иначе default из манифеста; null — выбор hls.js. */
export function resolveAudioTrackId(tracks: ClipAudioTrack[], desired: string | null): string | null {
  if (desired && tracks.some((track) => track.id === desired)) return desired;
  return tracks.find((track) => track.default)?.id ?? null;
}

/** Индекс уровня не выше height (hls.levels отсортированы по высоте); выше ничего нет — нижний. */
export function pickLevelIndex(levels: Array<Pick<Level, 'height'>>, height: number): number {
  let picked = 0;
  for (let index = 0; index < levels.length; index += 1) {
    if (levels[index].height <= height) picked = index;
  }
  return picked;
}