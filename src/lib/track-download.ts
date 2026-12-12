import { Capacitor, registerPlugin } from '@capacitor/core';

export interface TrackDownloadResult {
  /** Размер сохранённого файла в байтах. */
  size: number;
}

interface TrackDownloadOptions {
  url: string;
  /** Итоговый путь файла (плагин пишет рядом .part и переименовывает). */
  path: string;
  headers: Record<string, string>;
  data: unknown;
  connectTimeout: number;
  /** Тишина в канале дольше этого срока рвёт скачивание (как readTimeout). */
  readTimeout: number;
}

interface TrackDownloadNative {
  downloadFile(options: TrackDownloadOptions): Promise<TrackDownloadResult>;
}

const native = registerPlugin<TrackDownloadNative>('TrackDownload');

/**
 * Файл трека целиком нативным POST: байты пишутся в файл нативным
 * потоком, в JS возвращается только размер. Без этого ответ CapacitorHttp
 * везёт в WebView base64 всего трека (~14 МБ строка) — её парсинг на
 * JS-потоке вешал плазму и бегущую строку ровно в момент готовности
 * файла (баг 46 вернулся на нативном транспорте, баг 60).
 */
export function downloadTrackToFile(options: TrackDownloadOptions): Promise<TrackDownloadResult> {
  if (!Capacitor.isNativePlatform()) return Promise.reject(new Error('Нативная платформа только'));
  return native.downloadFile(options);
}
