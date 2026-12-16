import { debugLog } from '@/lib/debug-log';

/**
 * Журнал клипа: ` [clip] ` в консоли, кольцо `window.__clipLog` (300 записей)
 * и общий debugLog (кольцо 1000 строк, на устройстве читается через
 * window.__skyfiDebug / журнал). Постоянно включён, DEV-флага нет (баг 72):
 * зависания видео не воспроизводятся на машине разработчика, поэтому журнал
 * обязан писать на устройстве — читается через adb logcat / remote debugging.
 * События разреженные (старт/фатал/ретрай/ступень), не per-frame.
 */

export interface ClipLogEntry {
  t: string;
  event: string;
  detail: string;
}

export function clipLog(event: string, detail?: unknown): void {
  const text =
    detail == null ? '' : typeof detail === 'string' ? detail : JSON.stringify(detail);
  const entry: ClipLogEntry = { t: new Date().toISOString().slice(11, 23), event, detail: text };
  debugLog('clip', text ? `${event} ${text}` : event);
  const host = window as Window & { __clipLog?: ClipLogEntry[] };
  const bucket = (host.__clipLog ??= []);
  bucket.push(entry);
  if (bucket.length > 300) bucket.shift();
  console.log('[clip]', entry.t, event, text);
}
