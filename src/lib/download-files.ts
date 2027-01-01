import { Capacitor, CapacitorHttp } from '@capacitor/core';
import { Directory, Filesystem } from '@capacitor/filesystem';
import { AUDIO_STALL_TIMEOUT_MS } from '@/api/audio';
import type { DetailsRequestSnapshot } from '@/api/details';
import { deleteDownloadFile, readDownloadFile, saveDownloadFile } from '@/lib/download-db';
import { recordNetEvent } from '@/lib/net-log';
import { getSession } from '@/lib/session';
import { downloadTrackToFile } from '@/lib/track-download';
import type { EntityDetailsPayload } from '@/types';

const playable = new Map<string, string>();

function toBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const size = 0x2000;
  for (let i = 0; i < bytes.length; i += size) {
    binary += String.fromCharCode(...bytes.subarray(i, i + size));
  }
  return btoa(binary);
}

/** Кодирование куска уходит в FileReader, главный поток в это время рисует кадр. */
function blobToBase64(blob: Blob): Promise<string> {
  if (typeof FileReader === 'undefined') {
    return blob.arrayBuffer().then(toBase64);
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result ?? '');
      const comma = dataUrl.indexOf(',');
      resolve(comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl);
    };
    reader.onerror = () => reject(reader.error ?? new Error('Не удалось записать файл'));
    reader.readAsDataURL(blob);
  });
}

function nextFrame(): Promise<void> {
  // Как afterPaint в сторе закачек: в фоновом WebView кадров нет и rAF
  // не сработает никогда (баг 56) — скрытую страницу ждём таймером.
  if (typeof document !== 'undefined' && document.hidden) {
    return new Promise((resolve) => setTimeout(resolve, 0));
  }
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => resolve());
    else setTimeout(resolve, 0);
  });
}

/** Кусок, который кодируем и пишем за один кадр. Целиком base64 вешал плазму. */
const NATIVE_CHUNK = 192 * 1024;

async function writeNative(path: string, data: ArrayBuffer): Promise<void> {
  const bytes = new Uint8Array(data);
  try {
    if (bytes.length === 0) {
      await Filesystem.writeFile({ path, data: '', directory: Directory.External, recursive: true });
      return;
    }
    for (let offset = 0; offset < bytes.length; offset += NATIVE_CHUNK) {
      const encoded = await blobToBase64(new Blob([bytes.subarray(offset, offset + NATIVE_CHUNK)]));
      if (offset === 0) {
        await Filesystem.writeFile({
          path,
          data: encoded,
          directory: Directory.External,
          recursive: true,
        });
      } else {
        await Filesystem.appendFile({ path, data: encoded, directory: Directory.External });
      }
      await nextFrame();
    }
  } catch (cause) {
    await Filesystem.deleteFile({ path, directory: Directory.External }).catch(() => undefined);
    throw cause;
  }
}

/** Байты в папку приложения. На Android это Directory.External, без отдельных разрешений. */
export async function writeDownload(path: string, data: ArrayBuffer, mime: string): Promise<void> {
  forgetPlayable(path);
  if (Capacitor.isNativePlatform()) {
    await writeNative(path, data);
    return;
  }
  // Blob, не ArrayBuffer: structured clone всего файла на главном потоке
  // вставал ровно в момент, когда трек докачался.
  await saveDownloadFile({ path, data: new Blob([data], { type: mime }), mime });
}

export async function removeDownload(path: string): Promise<void> {
  forgetPlayable(path);
  if (Capacitor.isNativePlatform()) {
    await Filesystem.deleteFile({ path, directory: Directory.External }).catch(() => undefined);
    return;
  }
  await deleteDownloadFile(path);
}

/** URL, который можно поставить в audio/img. null — файла нет. */
export async function openDownload(path: string, mime: string): Promise<string | null> {
  const cached = playable.get(path);
  if (cached) return cached;
  if (Capacitor.isNativePlatform()) {
    try {
      const { uri } = await Filesystem.getUri({ path, directory: Directory.External });
      const src = Capacitor.convertFileSrc(uri);
      playable.set(path, src);
      return src;
    } catch {
      return null;
    }
  }
  const row = await readDownloadFile(path);
  if (!row?.data) return null;
  const body = row.data instanceof Blob ? row.data : new Blob([row.data], { type: row.mime || mime });
  const url = URL.createObjectURL(body);
  playable.set(path, url);
  return url;
}

/**
 * Трек целиком в файл (POST снапшотом, api.md §7) — нативный транспорт
 * закачки на телефоне. Байты идут нативным потоком плагина, вне WebView:
 * XHR-закачка встаёт, как только приложение сворачивается (рендерер
 * скрыт — прогресс не течёт и кадр не крутится), и оживает только по
 * возврату в приложение (баг 56). Платим процентом: нативный путь не шлёт
 * прогресс по байтам — индикатор на строке крутится «вслепую», до
 * финального размера. В браузере закачка идёт axios-путём
 * (`fetchAudioFile`) — там фона нет, зато процент честный.
 * Файл пишет нативный плагин TrackDownload: байты сразу идут в файл,
 * в JS возвращается только размер — иначе base64 всего трека (~14 МБ
 * строка) парсится на JS-потоке в момент готовности и вешает плазму с
 * бегущей строкой (баг 46 вернулся на нативном транспорте, баг 60).
 * Плагин недоступен (сборка/регистрация) — фолбэк на старый путь через
 * CapacitorHttp. Пишется во временный `.part` с переименованием: обрыв
 * не оставляет файл, который стор считал бы скачанным. Сталл как у
 * axios-пути: тишина в канале AUDIO_STALL_TIMEOUT_MS (readTimeout) →
 * обрыв и одна повторная попытка; HTTP-статусы (4xx/5xx) ретрая не дают.
 * Отмена по signal нативный запрос не рвёт (плагин не умеет): файл
 * докачивается фоном и выбрасывается.
 * @returns размер сохранённого файла в байтах.
 */
export async function downloadTrackFile(
  url: string,
  data: unknown,
  path: string,
  signal: AbortSignal,
): Promise<number> {
  if (signal.aborted) throw new DOMException('aborted', 'AbortError');
  const stored = await getSession();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(stored?.token ? { Authorization: `Bearer ${stored.token}` } : {}),
  };
  try {
    const result = await downloadTrackToFile({
      url,
      path,
      headers,
      data,
      connectTimeout: 15_000,
      readTimeout: AUDIO_STALL_TIMEOUT_MS,
    });
    if (signal.aborted) throw new DOMException('aborted', 'AbortError');
    forgetPlayable(path);
    return result.size;
  } catch (cause) {
    // Плагин не поднялся — старый путь: ответ целиком base64 в JS,
    // но лучше, чем ничего.
    if (!isPluginMissing(cause)) throw cause instanceof Error ? cause : new Error(String(cause));
    if (signal.aborted) throw new DOMException('aborted', 'AbortError');
    return legacyNativeDownload(url, data, path, signal, headers);
  }
}

/** Capacitor шлёт «not implemented», когда плагин не найден в мосте. */
function isPluginMissing(cause: unknown): boolean {
  const message = cause instanceof Error ? cause.message : String(cause);
  return /not implemented/i.test(message);
}

/** Снесём, когда плагин подтвердится на устройствах. */
async function legacyNativeDownload(
  url: string,
  data: unknown,
  path: string,
  signal: AbortSignal,
  headers: Record<string, string>,
): Promise<number> {
  const part = `${path}.part`;
  for (let attempt = 0; ; attempt += 1) {
    try {
      const response = await CapacitorHttp.request({
        method: 'POST',
        url,
        data,
        connectTimeout: 15_000,
        readTimeout: AUDIO_STALL_TIMEOUT_MS,
        headers,
        responseType: 'arraybuffer',
      });
      if (signal.aborted) throw new DOMException('aborted', 'AbortError');
      if (response.status < 200 || response.status >= 300) {
        throw new Error(`HTTP ${response.status}: ${errorBodyText(response.data)}`);
      }
      // Нативно arraybuffer возвращается base64-строкой — прямо в writeFile,
      // без кодирования на главном потоке JS.
      await Filesystem.writeFile({
        path: part,
        data: response.data as string,
        directory: Directory.External,
        recursive: true,
      });
      await Filesystem.rename({ from: part, to: path, directory: Directory.External, toDirectory: Directory.External });
      forgetPlayable(path);
      return (await Filesystem.stat({ path, directory: Directory.External })).size;
    } catch (cause) {
      await Filesystem.deleteFile({ path: part, directory: Directory.External }).catch(() => undefined);
      const message = cause instanceof Error ? cause.message : String(cause);
      const httpError = message.startsWith('HTTP ');
      const willRetry = !signal.aborted && attempt < 1 && !httpError;
      if (!signal.aborted) {
        recordNetEvent('download-file', willRetry ? `ошибка, повтор: ${message}` : `отказ: ${message}`);
      }
      if (signal.aborted || attempt >= 1) throw cause;
      if (httpError) throw cause;
      // Сетевой сбой/сталл — одна вторая попытка с чистого листа.
    }
  }
}

/** Тело не-2xx ответа в текст: Laravel 422 кладёт ошибки валидации в JSON. */
function errorBodyText(data: unknown): string {
  try {
    const text =
      typeof data === 'string'
        ? new TextDecoder().decode(Uint8Array.from(atob(data), (ch) => ch.charCodeAt(0)))
        : JSON.stringify(data);
    const parsed = JSON.parse(text) as { message?: string; errors?: Record<string, string[]> };
    const fields = parsed.errors
      ? Object.entries(parsed.errors)
          .map(([field, messages]) => `${field}: ${messages.join(', ')}`)
          .join('; ')
      : '';
    return `${parsed.message ?? ''} ${fields}`.trim().slice(0, 300) || text.slice(0, 300);
  } catch {
    return String(data).slice(0, 300);
  }
}

/**
 * Страница деталей альбома/плейлиста нативным POST: фоновый прогон «скачать
 * всё» по коллекциям листает треки между альбомами, а axios (XHR WebView) на
 * скрытом рендере встаёт — прогон замирал бы между коллекциями (тот же фон,
 * что у файла трека, баг 56). Отмена по signal нативный запрос не рвёт
 * (плагин не умеет): страница дописывается фоном и выбрасывается.
 */
export async function fetchEntityDetailsNative(
  url: string,
  snapshot: DetailsRequestSnapshot,
  page: number,
  limit: number,
  signal: AbortSignal,
): Promise<EntityDetailsPayload> {
  if (signal.aborted) throw new DOMException('aborted', 'AbortError');
  const stored = await getSession();
  const response = await CapacitorHttp.request({
    method: 'POST',
    url,
    data: { ...snapshot, page, limit },
    connectTimeout: 15_000,
    readTimeout: 30_000,
    headers: {
      'Content-Type': 'application/json',
      ...(stored?.token ? { Authorization: `Bearer ${stored.token}` } : {}),
    },
  });
  if (signal.aborted) throw new DOMException('aborted', 'AbortError');
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`HTTP ${response.status}: ${errorBodyText(response.data)}`);
  }
  const body = response.data as { data?: EntityDetailsPayload } | null;
  if (!body?.data) throw new Error('Пустой ответ сервера');
  return body.data;
}

/** Обложка по прямой ссылке. На телефоне — нативный GET, CORS Яндекса его не режет. */
export async function saveCoverFromUrl(url: string, path: string, signal: AbortSignal): Promise<string | null> {
  if (signal.aborted) throw new DOMException('aborted', 'AbortError');
  if (Capacitor.isNativePlatform()) {
    // Раньше здесь стоял Filesystem.downloadFile: вызовы плагина
    // сериализуются, и на плохой сети многоминутная закачка кавера
    // забивала очередь — playback-ный getUri вставал за ней, скачанный
    // трек «не играл» вообще (баг 82, EDGE). CapacitorHttp — всё ещё
    // нативный транспорт (CORS как был не страшен), readTimeout ограничивает
    // худший случай, а writeFile с recursive создаёт каталог — downloadFile
    // с recursive на свежей установке падал ENOENT (каталога covers/ не
    // было, и ремонт кадрил очередь бесконечными ретраями).
    const response = await CapacitorHttp.request({
      method: 'GET',
      url,
      connectTimeout: 15_000,
      readTimeout: 30_000,
      responseType: 'arraybuffer',
    });
    if (signal.aborted) {
      await removeDownload(path).catch(() => undefined);
      throw new DOMException('aborted', 'AbortError');
    }
    if (response.status < 200 || response.status >= 300) return null;
    const mime =
      (response.headers as Record<string, string> | undefined)?.['content-type']?.split(';')[0]?.trim() || 'image/jpeg';
    // Нативно arraybuffer приходит base64-строкой — прямо в writeFile,
    // без кодирования на главном потоке JS (паттерн legacyNativeDownload).
    await Filesystem.writeFile({ path, data: response.data as string, directory: Directory.External, recursive: true });
    return mime;
  }
  const response = await fetch(url, { signal });
  if (!response.ok) return null;
  const mime = response.headers.get('content-type')?.split(';')[0]?.trim() || 'image/jpeg';
  const data = await response.arrayBuffer();
  if (signal.aborted) throw new DOMException('aborted', 'AbortError');
  await writeDownload(path, data, mime);
  return mime;
}

export function isLocalPlaybackUrl(url: string): boolean {
  for (const src of playable.values()) {
    if (src === url) return true;
  }
  return false;
}

function forgetPlayable(path: string) {
  const prev = playable.get(path);
  if (prev?.startsWith('blob:')) URL.revokeObjectURL(prev);
  playable.delete(path);
}
