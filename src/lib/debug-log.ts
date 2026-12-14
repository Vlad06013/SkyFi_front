/**
 * Отладочные логи (конвенция docs/frontend.md «Логи VITE_APP_DEBUG»).
 *
 * Включение — VITE_APP_DEBUG=true в env (на проде переменная не задана или
 * false — модуль полностью молчит, ни консоли, ни файла, ни буфера).
 * Три приёмника одной строки:
 *   1. консоль (console.debug, scope в квадратных скобках);
 *   2. кольцевой буфер в памяти (1000 строк) — снимок через dumpDebugLog()
 *      или window.__skyfiDebug.dump() в DEV (читается из e2e-тестов);
 *   3. файл на диске dev-машины — POST на /__skyfi-debug-log, middleware
 *      vite.config.ts дописывает в logs/debug.log. Только dev-сервер:
 *      в прод-сборке эндпоинта нет, fetch молча падает (флаг всё равно
 *      выключен). Под vitest отправка не работает.
 *
 * Механизм, участвующий в воспроизведении, логирует решения на границах
 * (команда вошла/вышла, факт пришёл, состояние переключилось) — не
 * per-frame события: timeupdate в логе — это шум, seek/load/ended — факты.
 */

/** Флаг из env: строка 'true'/'1' включает логи. */
const ENABLED =
  import.meta.env.VITE_APP_DEBUG === 'true' || import.meta.env.VITE_APP_DEBUG === '1';

/** Старт сессии: относительные миллисекунды в строке лога удобнее ISO. */
const bootAt = Date.now();

/** Обрезка длинных полезных нагрузок: лог читается глазами, не архивируется. */
const PAYLOAD_MAX = 400;

const BUFFER_MAX = 1000;
const buffer: string[] = [];

/** Точка приёма логов на dev-сервере (middleware в vite.config.ts). */
const LOG_ENDPOINT = '/__skyfi-debug-log';

/** Сериализация полезной нагрузки: JSON, при неудаче — String. */
function formatPayload(data: unknown): string {
  if (data === undefined) return '';
  let text: string;
  try {
    text = JSON.stringify(data) ?? String(data);
  } catch {
    text = String(data);
  }
  return text.length > PAYLOAD_MAX ? `${text.slice(0, PAYLOAD_MAX)}…` : text;
}

/** Строка лога с метками времени; единый формат для всех приёмников. */
function formatLine(scope: string, message: string, data?: unknown): string {
  const at = new Date();
  const rel = String(at.getTime() - bootAt).padStart(8, ' ');
  const payload = formatPayload(data);
  return `${at.toISOString()} (+${rel}ms) [${scope}] ${message}${payload ? ` ${payload}` : ''}`;
}

/** Отправка строки на dev-сервер в файл: fire-and-forget, ошибки глотаются. */
function sendToFile(line: string): void {
  if (import.meta.env.VITEST) return;
  if (typeof fetch !== 'function') return;
  try {
    void fetch(LOG_ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ line }),
      keepalive: true,
    }).catch(() => undefined);
  } catch {
    // fetch может кинуть синхронно (например, в сломанном WebView) — логи
    // не должны ронять воспроизведение.
  }
}

/**
 * Записать отладочную строку. Вне VITE_APP_DEBUG — no-op полностью:
 * вызывающий код не обязан гейтить вызовы сам.
 */
export function debugLog(scope: string, message: string, data?: unknown): void {
  if (!ENABLED) return;
  const line = formatLine(scope, message, data);
  buffer.push(line);
  if (buffer.length > BUFFER_MAX) buffer.splice(0, buffer.length - BUFFER_MAX);
  // eslint-disable-next-line no-console
  console.debug(line);
  sendToFile(line);
}

/** Снимок кольцевого буфера (текущие строки, старые вытеснены). */
export function dumpDebugLog(): string[] {
  return [...buffer];
}

/** Очистка буфера — между сценариями e2e, чтобы снимок был по кейсу. */
export function clearDebugLog(): void {
  buffer.length = 0;
}

/** Логи включены (для условной диагностики, где без лога не обойтись). */
export function isDebugLogging(): boolean {
  return ENABLED;
}

// DEV-зонд для e2e и ручной диагностики: буфер читается из тестов,
// файл читается с диска — два способа одного и того же снимка.
if (ENABLED && import.meta.env.DEV && typeof window !== 'undefined') {
  (window as unknown as { __skyfiDebug: unknown }).__skyfiDebug = {
    dump: dumpDebugLog,
    clear: clearDebugLog,
  };
}
