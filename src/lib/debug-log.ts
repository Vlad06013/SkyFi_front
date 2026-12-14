/**
 * Отладочные логи (конвенция docs/frontend.md «Логи VITE_APP_DEBUG»).
 *
 * Включение — VITE_APP_DEBUG=true в env (на проде переменная не задана или
 * false — модуль полностью молчит, ни консоли, ни файла, ни буфера).
 * Три приёмника одной строки:
 *   1. консоль (console.log — уровень виден в DevTools по умолчанию,
 *      в отличие от console.debug, который прячется в Verbose);
 *   2. кольцевой буфер в памяти (1000 строк) — снимок через dumpDebugLog()
 *      или window.__skyfiDebug.dump() в DEV (читается из e2e-тестов);
 *   3. файл logs/debug.log на dev-машине — ОДНО WebSocket-соединение
 *      с dev-сервером (vite.config.ts принимает на /__skyfi-debug-log-ws
 *      и дописывает кадры в файл). Не HTTP-запросы на каждую строку:
 *      спама во вкладке Network нет (WS-кадры в список запросов не попадают).
 *      Только dev-сервер: в прод-сборке соединения нет (флаг выключен +
 *      DEV-гейт), эндпоинта там не существует.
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

/** Точка приёма логов на dev-сервере (vite.config.ts). Одно соединение. */
const LOG_SOCKET_PATH = '/__skyfi-debug-log-ws';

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

// --- Канал в файл: одно WebSocket-соединение с dev-сервером. Кадры уходят
// --- текстом, сервер дописывает их в logs/debug.log. В списке запросов
// --- DevTools висит одно соединение, а не поток POST'ов.

let socket: WebSocket | null = null;
/** Строки до открытия/при обрыве; хвост вытесняется, память не растёт. */
const pending: string[] = [];
const PENDING_MAX = 200;
/** Соединение хоть раз открывалось: реконнектим после обрыва (dev-сервер
 *  могли перезапустить). Ни разу не открылось — эндпоинта нет, не долбимся. */
let everOpened = false;
let retryTimer: ReturnType<typeof setTimeout> | null = null;

function socketUrl(): string {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${location.host}${LOG_SOCKET_PATH}`;
}

/** Стряхнуть очередь в открытое соединение. */
function flushPending(): void {
  while (socket?.readyState === WebSocket.OPEN && pending.length) {
    socket.send(pending.shift() as string);
  }
}

/** Поднять соединение лениво — по первой строке, а не при импорте модуля. */
function connectLogSocket(): void {
  if (socket || retryTimer != null) return;
  if (typeof WebSocket !== 'function' || typeof location === 'undefined') return;
  try {
    socket = new WebSocket(socketUrl());
  } catch {
    socket = null;
    return;
  }
  socket.addEventListener('open', () => {
    everOpened = true;
    flushPending();
  });
  socket.addEventListener('close', () => {
    socket = null;
    if (everOpened && retryTimer == null) {
      retryTimer = setTimeout(() => {
        retryTimer = null;
        connectLogSocket();
      }, 2_000);
    }
  });
  socket.addEventListener('error', () => {
    // Эндпоинта нет (прод/сборка без middleware) — закрываемся тихо.
    socket?.close();
  });
}

/** Отправка строки на dev-сервер в файл: fire-and-forget, ошибки глотаются. */
function sendToFile(line: string): void {
  // Только dev-сборка: в проде эндпоинта нет и быть не должно — даже
  // попытки соединения не остаётся (флаг в проде выключен, это вторая стена).
  if (!import.meta.env.DEV) return;
  if (import.meta.env.VITEST) return;
  if (!socket || socket.readyState !== WebSocket.OPEN) {
    pending.push(line);
    if (pending.length > PENDING_MAX) pending.splice(0, pending.length - PENDING_MAX);
    connectLogSocket();
    return;
  }
  socket.send(line);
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
  console.log(line);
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
