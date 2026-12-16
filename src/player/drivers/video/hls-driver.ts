import type Hls from 'hls.js';
import type { ErrorData, Level, LoaderCallbacks, LoaderConfiguration, LoaderContext, MediaPlaylist, XhrLoader } from 'hls.js';
import type { ResumeFrag } from '@/lib/buffer-progress';
import { clipLog } from '@/lib/clip-log';
import { forgetWarmUrl, isUnmeteredConnection, readWarmBody, startupHeight } from '@/player/drivers/video/hls-warm';

/**
 * HLS-движок (src/player/drivers/video/hls-driver.ts; api.md §8.1): обёртка
 * над hls.js — отложенный импорт библиотеки, жизненный цикл плеера,
 * аудиодорожки (дубляжи из EXT-X-MEDIA манифеста) и качество (ABR с
 * потолком или фиксированный уровень). Оркестрацией владеет video-driver:
 * ретраи, фолбэк на прогрессив, позиция — снаружи.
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

/** Прогретый плейлист и сегменты отдаём из памяти. Иначе hls.js
 *  перезапрашивает манифест, relay подписывает новые URL, и байты
 *  предзагрузки остаются лежать никому.
 *  onSuccess нельзя звать внутри load(): hls.js из колбэка сразу грузит
 *  следующий плейлист. Синхронная цепочка на тёплом ролике обрывает сессию,
 *  новых запросов нет, кадр не приходит. Отдаём на следующем тике, как XHR. */
export function warmLoader(Base: typeof XhrLoader) {
  return class WarmLoader extends Base {
    private warmTimer: ReturnType<typeof setTimeout> | null = null;

    override load(context: LoaderContext, config: LoaderConfiguration, callbacks: LoaderCallbacks<LoaderContext>): void {
      const data = readWarmBody(context.url, context.rangeStart, context.rangeEnd);
      if (data == null) {
        if (context.type !== 'media-fragment') clipLog('hls-miss', context.url);
        super.load(context, config, callbacks);
        return;
      }
      const bytes = typeof data === 'string' ? data.length : data.byteLength;
      clipLog('hls-warm', `${context.type} ${bytes}b ${context.url}`);
      const stats = this.stats;
      const now = performance.now();
      stats.loading.start = now;
      this.warmTimer = setTimeout(() => {
        this.warmTimer = null;
        if (stats.aborted) return;
        stats.loading.first = now;
        stats.loading.end = performance.now();
        stats.loaded = stats.total = bytes;
        callbacks.onSuccess({ url: context.url, data, code: 200 }, stats, context, null);
      }, 0);
    }

    override abort(): void {
      this.stats.aborted = true;
      if (this.warmTimer != null) {
        clearTimeout(this.warmTimer);
        this.warmTimer = null;
      }
      super.abort();
    }
  };
}

/** 5xx по сегменту: забываем прогретые плейлист и манифест, иначе следующий
 *  loadSource снова отдаст те же подписанные URL. */
function dropFailedWarm(data: ErrorData): void {
  const urls = [data.frag?.url, data.frag?.baseurl, data.url, data.response?.url, activeManifest];
  for (const url of urls) {
    if (url) forgetWarmUrl(url);
  }
}

async function createHls(): Promise<Hls> {
  const { default: HlsCtor, XhrLoader } = await import('hls.js');
  const created = new HlsCtor({
    // В юнит-моке лоадера нет — остаётся штатный.
    ...(XhrLoader ? { loader: warmLoader(XhrLoader) } : {}),
    // Цель форвард-буфера — max(8 * maxBufferSize / битрейт, maxBufferLength),
    // сверху maxMaxBufferLength. Старт не ждёт эту цель: элемент играет с
    // первого сегмента, остальное докачивается вперёд. 8 с держали в буфере
    // два видеосегмента и два аудио — плейхед съедал их быстрее, чем приходили
    // следующие, и спиннер горел весь ролик. 30 с дают запас, пока сегменты
    // едут с relay.
    maxBufferSize: 30 * 1000 * 1000,
    maxBufferLength: 30,
    maxMaxBufferLength: 60,
    // Иначе при startLevel -1 hls.js качает первый сегмент НИЖНЕЙ ступени
    // только чтобы измерить полосу и в буфер его не кладёт. Эту ступень
    // предзагрузка не греет (греем выбранную), холодный origin-pull
    // занимает десятки секунд — картинка стоит, хотя свой уровень уже в кеше.
    testBandwidth: false,
    // Иначе тело сегмента не видно, пока XHR не закончится: stats.loaded
    // обновляет onprogress, но без progressive трансмаксер ждёт файл целиком,
    // и в спиннере только 0, потом 100 (50 — видео уже целое, аудио ещё нет).
    progressive: true,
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
          // Блуждание по ступеням — зло: каждая смена уровня после
          // исчерпания ретраев — холодный origin-pull десятки секунд
          // (баг 72). Три попытки того же сегмента: relay его закеширует,
          // повтор мгновенный; дальше — fatal в нашу лестницу (get-url →
          // прогрессив → аудио), а не перебор ступеней hls.js.
          maxNumRetry: 3,
          retryDelayMs: 300,
          maxRetryDelayMs: 1500,
        },
      },
    },
  });
  created.on(HlsCtor.Events.ERROR, (_event, data: ErrorData) => {
    if (data.fatal) {
      lastFatalError = String(data.details);
      clipLog('hls-fatal', `${data.details} ${data.response?.code ?? ''} ${data.error?.message ?? ''}`);
      dropFailedWarm(data);
      hooks.onError();
      return;
    }
    const details = String(data.details);
    // aborted — прошлый ролик сняли скипом. buffer* — дыры, их hls.js закрывает сам.
    if (details === 'aborted' || details.startsWith('buffer')) return;
    if (details === 'fragLoadError' || details === 'fragLoadTimeout') {
      const code = data.response?.code;
      const url = data.frag?.url || data.url || '';
      clipLog('hls-warn', `${details} ${code ?? ''} retry=${String(data.errorAction?.action ?? '')} ${url}`);
      // 502 на прогретом плейлисте иначе повторяется по тем же подписям.
      if (code == null || code === 0 || code >= 500) dropFailedWarm(data);
      return;
    }
    clipLog('hls-warn', details);
  });
  created.on(HlsCtor.Events.FRAG_BUFFERED, (_event, data) => {
    clipLog('hls-frag', `${data.frag.type} sn=${data.frag.sn}`);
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
  clipLog('hls-load', manifestUrl);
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

/** Watchdog: опустить ступень на шаг (внутренняя подсказка ABR, ручной
 *  режим и потолок не трогаем). false — уже нижняя или HLS не живёт. */
export function hlsLowerLevel(): boolean {
  const instance = hls;
  if (!instance || !attachedEl || !instance.levels.length) return false;
  const current = instance.loadLevel >= 0 ? instance.loadLevel : instance.currentLevel;
  if (current <= 0) return false;
  instance.nextLoadLevel = current - 1;
  return true;
}

/** Watchdog: перезапуск загрузки сегментов/плейлистов с текущей позиции
 *  (зависший лоадер без фатальной ошибки — тихая буксовка). */
export function hlsKick(): void {
  const instance = hls;
  if (!instance || !attachedEl) return;
  const at = attachedEl.currentTime;
  instance.startLoad(Number.isFinite(at) && at > 0 ? at : undefined);
}

type FragStat = {
  start: number;
  duration: number;
  gap?: boolean;
  bitrate?: number | null;
  stats?: { loaded: number; total: number; loading?: { start: number; end: number } };
};

function fragSlice(frag: FragStat, bitrateHint: number): ResumeFrag | null {
  if (frag.gap || !(frag.duration > 0)) return null;
  const loaded = frag.stats?.loaded ?? 0;
  // Chunked без Content-Length: total остаётся 0 до последнего байта, и доля
  // весь запрос держится на нуле. Пока заголовка нет — оценка по битрейту,
  // loaded с onprogress по ней и ползёт.
  let total = frag.stats?.total ?? 0;
  if (total <= 0) {
    const bitrate = frag.bitrate || bitrateHint;
    if (bitrate > 0) total = Math.round((bitrate * frag.duration) / 8);
  }
  const loading = frag.stats?.loading;
  const live = !!loading && loading.start > 0 && !loading.end;
  return {
    start: frag.start,
    end: frag.start + frag.duration,
    loaded,
    total,
    live,
  };
}

function controllerFrag(controller: unknown): FragStat | null {
  if (!controller || typeof controller !== 'object') return null;
  const frag = (controller as { fragCurrent?: FragStat | null }).fragCurrent;
  return frag ?? null;
}

/** Сегменты выбранной ступени и её аудио, с уже принятыми байтами.
 *  null — плейлиста ещё нет, процент буфера считать не из чего. */
export function hlsResumeFrags(): ResumeFrag[] | null {
  const instance = hls;
  if (!instance || !attachedEl) return null;
  const level = instance.loadLevelObj
    ?? (instance.currentLevel >= 0 ? instance.levels[instance.currentLevel] : null);
  const details = level?.details;
  if (!details?.fragments.length) return null;
  const videoBitrate = level?.bitrate ?? 0;
  const slices: ResumeFrag[] = [];
  const seen = new Set<string>();
  const push = (frag: FragStat, bitrate: number, kind: string) => {
    const slice = fragSlice(frag, bitrate);
    if (!slice) return;
    const key = `${kind}:${slice.start}:${slice.end}`;
    if (seen.has(key)) return;
    seen.add(key);
    slices.push(slice);
  };
  for (const frag of details.fragments) push(frag, videoBitrate, 'video');
  const audioIndex = instance.audioTrack;
  const audioTrack = audioIndex >= 0 ? instance.audioTracks[audioIndex] : undefined;
  const audioBitrate = audioTrack?.bitrate ?? 0;
  if (audioTrack?.details) {
    for (const frag of audioTrack.details.fragments) push(frag, audioBitrate, 'audio');
  }
  const controllers = instance as unknown as { streamController?: unknown; audioStreamController?: unknown };
  const currentVideo = controllerFrag(controllers.streamController);
  const currentAudio = controllerFrag(controllers.audioStreamController);
  if (currentVideo) push(currentVideo, videoBitrate, 'video');
  if (currentAudio) push(currentAudio, audioBitrate, 'audio');
  return slices;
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