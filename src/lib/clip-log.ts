/** Журнал старта клипа в консоли ноутбука: ` [clip] ` и `window.__clipLog`. */

export interface ClipLogEntry {
  t: string;
  event: string;
  detail: string;
}

export function clipLog(event: string, detail?: unknown): void {
  if (!import.meta.env.DEV) return;
  const text =
    detail == null ? '' : typeof detail === 'string' ? detail : JSON.stringify(detail);
  const entry: ClipLogEntry = { t: new Date().toISOString().slice(11, 23), event, detail: text };
  const host = window as Window & { __clipLog?: ClipLogEntry[] };
  const bucket = (host.__clipLog ??= []);
  bucket.push(entry);
  if (bucket.length > 300) bucket.shift();
  console.log('[clip]', entry.t, event, text);
}
