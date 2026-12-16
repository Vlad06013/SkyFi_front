import { resolveUrl } from '@/lib/endpoints';

/**
 * Прогрев «стартового набора» HLS для следующих треков (режим клипов):
 * манифест → init-сегмент → первые медиасегменты выбранной ступени и
 * аудиодорожки. Грузим строго последовательно (один запрос за
 * раз): лимит параллельных скачек микросервиса общий с живым
 * воспроизведением, отъедать его нельзя. На мобильной сети греем ступень
 * не выше 720 — ту же, с которой стартует воспроизведение.
 *
 * Байты держим в памяти и отдаём их hls.js напрямую (readWarmBody).
 * Повторный запрос плейлиста у relay выпускает новые подписанные URL
 * сегментов: дисковый кеш по старому адресу плееру не помогает, и старт
 * снова ждёт холодный origin-pull 5–10 с. Свой текст плейлиста фиксирует
 * те же адреса, по которым сегменты уже скачаны.
 */

/** Сколько первых медиасегментов греем на каждую дорожку.
 *  Это запас старта (~30 с), не «ещё пачка в сеть»: плеер читает именно
 *  эти байты, а не качает их заново. */
const WARM_SEGMENTS = 8;

/** Потолок памяти прогрева: два следующих ролика по видео и аудио. */
const WARM_BUDGET_BYTES = 80 * 1000 * 1000;

interface WarmEntry {
  keys: string[];
  data: string | ArrayBuffer;
  bytes: number;
}

const warmByKey = new Map<string, WarmEntry>();
const warmOrder: WarmEntry[] = [];

function aliasKeys(url: string): string[] {
  const keys = [url];
  try {
    const parsed = new URL(url);
    if (parsed.href !== url) keys.push(parsed.href);
    // Сегмент relay — это /hls-seg?u=<googlevideo>. Подпись внутри u
    // стабильна для одного текста плейлиста, внешний хост — нет.
    const inner = parsed.searchParams.get('u');
    if (inner) keys.push(`u:${inner}`);
  } catch {
    /* относительный адрес без базы храним как есть */
  }
  return keys;
}

function evictWarmBodies(): void {
  let total = warmOrder.reduce((sum, entry) => sum + entry.bytes, 0);
  while (total > WARM_BUDGET_BYTES && warmOrder.length > 1) {
    const old = warmOrder.shift();
    if (!old) break;
    total -= old.bytes;
    for (const key of old.keys) {
      if (warmByKey.get(key) === old) warmByKey.delete(key);
    }
  }
}

/** Запомнить ответ прогрева. Плеер заберёт его без сети. */
export function rememberWarmBody(url: string, data: string | ArrayBuffer): void {
  const bytes = typeof data === 'string' ? data.length : data.byteLength;
  const entry: WarmEntry = { keys: aliasKeys(url), data, bytes };
  for (const key of entry.keys) warmByKey.set(key, entry);
  warmOrder.push(entry);
  evictWarmBodies();
}

/**
 * Тело, скачанное прогревом. rangeEnd — как у hls.js, не включая последний
 * байт (заголовок Range ставится до rangeEnd - 1). Нет записи → null,
 * плеер идёт в сеть.
 */
export function readWarmBody(url: string, rangeStart?: number, rangeEnd?: number): string | ArrayBuffer | null {
  const entry = lookupWarm(url);
  if (!entry) return null;
  if (typeof entry.data === 'string' || rangeStart == null) return entry.data;
  const start = rangeStart;
  const end = rangeEnd ?? entry.data.byteLength;
  if (start <= 0 && end >= entry.data.byteLength) return entry.data;
  if (start < 0 || end > entry.data.byteLength || start >= end) return null;
  return entry.data.slice(start, end);
}

function lookupWarm(url: string): WarmEntry | undefined {
  const direct = warmByKey.get(url);
  if (direct) return direct;
  try {
    const parsed = new URL(url);
    const byHref = warmByKey.get(parsed.href);
    if (byHref) return byHref;
    const inner = parsed.searchParams.get('u');
    if (inner) return warmByKey.get(`u:${inner}`);
  } catch {
    /* не URL */
  }
  return undefined;
}

/** Сегмент или плейлист ответил ошибкой: больше не подсовывать его тело. */
export function forgetWarmUrl(url: string): void {
  const entry = lookupWarm(url);
  if (!entry) return;
  for (const key of entry.keys) {
    if (warmByKey.get(key) === entry) warmByKey.delete(key);
  }
  const index = warmOrder.indexOf(entry);
  if (index >= 0) warmOrder.splice(index, 1);
}

/** Тестам. */
export function clearWarmBodies(): void {
  warmByKey.clear();
  warmOrder.length = 0;
}

export interface HlsVariant {
  height: number | null;
  bandwidth: number;
  uri: string;
  /** GROUP-ID из AUDIO= у этой ступени. У YouTube у каждой ступени своя группа. */
  audioGroup: string | null;
}

export interface HlsAudio {
  uri: string;
  groupId: string | null;
  isDefault: boolean;
}

export interface HlsMaster {
  variants: HlsVariant[];
  audios: HlsAudio[];
  /** Первая DEFAULT-дорожка. У YouTube таких несколько — для старта см. audioForVariant. */
  audioUri: string | null;
}

function attr(line: string, name: string): string | null {
  const match = new RegExp(`${name}="([^"]*)"`).exec(line) ?? new RegExp(`${name}=([^,]+)`).exec(line);
  return match ? match[1] : null;
}

/** Мастер-манифест: видео-ступени (RESOLUTION/BANDWIDTH + URI строкой ниже) и аудиодорожки. */
export function parseMasterPlaylist(text: string): HlsMaster {
  const variants: HlsVariant[] = [];
  const audios: HlsAudio[] = [];
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (line.startsWith('#EXT-X-MEDIA:') && attr(line, 'TYPE') === 'AUDIO') {
      const uri = attr(line, 'URI');
      if (uri) {
        audios.push({
          uri,
          groupId: attr(line, 'GROUP-ID'),
          isDefault: attr(line, 'DEFAULT') === 'YES',
        });
      }
      continue;
    }
    if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;
    const resolution = attr(line, 'RESOLUTION');
    const heightMatch = resolution ? /x(\d+)/.exec(resolution) : null;
    const bandwidth = Number(attr(line, 'BANDWIDTH') ?? 0);
    const audioGroup = attr(line, 'AUDIO');
    // URI варианта — следующая непустая строка (комментарии пропускаем).
    for (let next = index + 1; next < lines.length; next += 1) {
      const uri = lines[next].trim();
      if (!uri) continue;
      if (!uri.startsWith('#')) {
        variants.push({
          height: heightMatch ? Number(heightMatch[1]) : null,
          bandwidth,
          uri,
          audioGroup,
        });
        index = next;
      }
      break;
    }
  }
  const defaultAudio = audios.find((track) => track.isDefault) ?? audios[0];
  return { variants, audios, audioUri: defaultAudio?.uri ?? null };
}

/** Дорожка, которую hls.js включит вместе с выбранной ступенью.
 *  YouTube ставит DEFAULT=YES нескольким группам сразу. Первая из них —
 *  низкий itag, а ступень ссылается на другую (AUDIO="234"). Прогрев первой
 *  оставляет плеер ждать холодный плейлист нужной группы. */
export function audioForVariant(master: HlsMaster, variant: HlsVariant | null): string | null {
  const group = variant?.audioGroup;
  if (group) {
    const match = master.audios.find((audio) => audio.groupId === group);
    if (match) return match.uri;
  }
  return master.audioUri;
}

export interface HlsMediaStart {
  initUri: string | null;
  segmentUris: string[];
}

/** Начало медиаплейлиста: init-сегмент (EXT-X-MAP) и первые N сегментов. */
export function parseMediaPlaylistStart(text: string, maxSegments: number): HlsMediaStart {
  let initUri: string | null = null;
  const segmentUris: string[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-MAP:')) {
      initUri = attr(line, 'URI');
      continue;
    }
    if (line.startsWith('#')) continue;
    segmentUris.push(line);
    if (segmentUris.length >= maxSegments) break;
  }
  return { initUri, segmentUris };
}

export interface HlsMediaWindow {
  initUri: string | null;
  segmentUris: string[];
}

/** Окно медиаплейлиста: init + сегменты, покрывающие [fromSeconds, +maxSeconds). */
export function parseMediaPlaylistWindow(text: string, fromSeconds: number, maxSeconds: number): HlsMediaWindow {
  let initUri: string | null = null;
  const segments: Array<{ uri: string; duration: number }> = [];
  let pendingDuration: number | null = null;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-MAP:')) {
      initUri = attr(line, 'URI');
      continue;
    }
    if (line.startsWith('#EXTINF:')) {
      pendingDuration = Number(line.slice(8).split(',')[0]) || 0;
      continue;
    }
    if (line.startsWith('#')) continue;
    segments.push({ uri: line, duration: pendingDuration ?? 0 });
    pendingDuration = null;
  }
  const to = fromSeconds + maxSeconds;
  const segmentUris: string[] = [];
  let cursor = 0;
  for (const segment of segments) {
    const start = cursor;
    const end = cursor + segment.duration;
    cursor = end;
    if (end > fromSeconds && start < to) segmentUris.push(segment.uri);
    if (start >= to) break;
  }
  return { initUri, segmentUris };
}

/**
 * Ступень под выбор пользователя: высшая не выше желаемой (как
 * pickLevelIndex в hls-engine), выше ничего нет — нижняя; без высот
 * (нестандартный манифест) — по битрейту наоборот от желаемого не считаем,
 * берём максимальную.
 */
export function pickVariant(variants: HlsVariant[], pickHeight: number): HlsVariant | null {
  const withHeight = variants.filter((variant) => variant.height != null);
  if (!withHeight.length) {
    return variants.reduce<HlsVariant | null>(
      (best, variant) => (variant.bandwidth > (best?.bandwidth ?? -1) ? variant : best),
      null,
    );
  }
  const sorted = [...withHeight].sort((a, b) => (a.height ?? 0) - (b.height ?? 0));
  let picked = sorted[0];
  for (const variant of sorted) {
    if ((variant.height ?? 0) <= pickHeight) picked = variant;
  }
  return picked;
}

/**
 * Выше этой высоты на тарифицируемой сети первый сегмент не берём.
 * Холодный 4K через relay не отдаёт первый байт за таймаут, запрос
 * обрывается и скачка начинается заново — минута и ноль сегментов в буфере.
 */
/** Прогрев и старт — всегда с нижней ступени (баг 72). Первый байт приходит
 * с прогретой/быстрой ступени, ABR поднимает по факту полосы. Вход на
 * выбранное качество — это десятки секунд холодного origin-pull до первого
 * кадра: выбранное качество — потолок (autoLevelCapping), а не точка входа.
 * unmetered оставлен в сигнатуре: точки вызова (applyQuality, прогрев)
 * не менялись, разницы сетей для старта больше нет. */
export function startupHeight(desired: number, unmetered: boolean): number {
  void desired;
  void unmetered;
  return 0;
}

/** Network Information API (Chromium/WebView): нет API — сеть считаем обычной. */
export function isUnmeteredConnection(): boolean {
  if (typeof navigator === 'undefined') return true;
  const connection = (navigator as Navigator & { connection?: { type?: string; saveData?: boolean } }).connection;
  if (!connection) return true;
  if (connection.saveData) return false;
  return connection.type !== 'cellular';
}

/** Один зависший сегмент не держит очередь следующего клипа. */
const WARM_FETCH_MS = 20_000;

function abortError(): DOMException {
  return new DOMException('The operation was aborted.', 'AbortError');
}

/** Ответ прогрева. Таймаут — пропуск этого URL. Отмена родителя — стоп всего набора. */
async function fetchWarm(url: string, parent: AbortSignal): Promise<Response | null> {
  if (parent.aborted) throw abortError();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), WARM_FETCH_MS);
  const onAbort = () => controller.abort();
  parent.addEventListener('abort', onAbort, { once: true });
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) return null;
    return response;
  } catch {
    if (parent.aborted) throw abortError();
    return null;
  } finally {
    clearTimeout(timer);
    parent.removeEventListener('abort', onAbort);
  }
}

async function fetchText(url: string, parent: AbortSignal): Promise<string | null> {
  const response = await fetchWarm(url, parent);
  if (!response) return null;
  const text = await response.text();
  rememberWarmBody(url, text);
  return text;
}

/** Тело вычитываем целиком и оставляем плееру: повторный URL сегмента другой. */
async function fetchBytes(url: string, parent: AbortSignal): Promise<void> {
  const response = await fetchWarm(url, parent);
  if (!response) return;
  rememberWarmBody(url, await response.arrayBuffer());
}

/**
 * Прогреть стартовый набор манифеста: ступень под pickHeight + аудиодорожка.
 * Ошибки глотаем: это фоновый прогрев, воспроизведение не ждёт его.
 */
export async function warmHlsStart(
  manifestUrl: string,
  pickHeight: number,
  signal?: AbortSignal,
): Promise<void> {
  const parent = signal ?? new AbortController().signal;
  const masterUrl = resolveUrl(manifestUrl);
  const masterText = await fetchText(masterUrl, parent);
  if (!masterText || parent.aborted) return;
  const master = parseMasterPlaylist(masterText);
  const playlists: string[] = [];
  const variant = pickVariant(master.variants, pickHeight);
  if (variant) playlists.push(new URL(variant.uri, masterUrl).toString());
  const audioUri = audioForVariant(master, variant);
  if (audioUri) playlists.push(new URL(audioUri, masterUrl).toString());
  for (const playlistUrl of playlists) {
    if (parent.aborted) return;
    const mediaText = await fetchText(playlistUrl, parent);
    if (!mediaText) continue;
    const start = parseMediaPlaylistStart(mediaText, WARM_SEGMENTS);
    const uris = [start.initUri, ...start.segmentUris].filter((uri): uri is string => uri != null);
    for (const uri of uris) {
      if (parent.aborted) return;
      await fetchBytes(new URL(uri, playlistUrl).toString(), parent);
    }
  }
}

/** Тело уже тёплое — повторно не качаем (догрев ходит по кругу каждые N секунд). */
async function fetchBytesIfCold(url: string, parent: AbortSignal): Promise<void> {
  if (lookupWarm(url)) return;
  await fetchBytes(url, parent);
}

/**
 * Догрев уже играющего ролика от позиции (баг 72): init + сегменты, покрывающие
 * [fromSeconds, fromSeconds + secondsBudget), ступень под pickHeight и её аудио.
 * Уже тёплые URL пропускаем. Последовательно, один запрос за раз: лимит
 * параллельных скачек relay общий с живым воспроизведением.
 */
export async function warmHlsAhead(
  manifestUrl: string,
  fromSeconds: number,
  secondsBudget: number,
  pickHeight: number,
  signal?: AbortSignal,
): Promise<void> {
  const parent = signal ?? new AbortController().signal;
  const masterUrl = resolveUrl(manifestUrl);
  const masterText = await fetchText(masterUrl, parent);
  if (!masterText || parent.aborted) return;
  const master = parseMasterPlaylist(masterText);
  const playlists: string[] = [];
  const variant = pickVariant(master.variants, pickHeight);
  if (variant) playlists.push(new URL(variant.uri, masterUrl).toString());
  const audioUri = audioForVariant(master, variant);
  if (audioUri) playlists.push(new URL(audioUri, masterUrl).toString());
  for (const playlistUrl of playlists) {
    if (parent.aborted) return;
    const mediaText = await fetchText(playlistUrl, parent);
    if (!mediaText) continue;
    const window = parseMediaPlaylistWindow(mediaText, Math.max(0, fromSeconds), secondsBudget);
    if (window.initUri) {
      await fetchBytesIfCold(new URL(window.initUri, playlistUrl).toString(), parent);
    }
    for (const uri of window.segmentUris) {
      if (parent.aborted) return;
      await fetchBytesIfCold(new URL(uri, playlistUrl).toString(), parent);
    }
  }
}
