/**
 * Общие хелперы e2e плеера: сидинг скачанных треков в IndexedDB
 * (браузерный путь downloads → Blob → objectURL) и управляемый
 * WebSocket для Reverb. Детект онлайна/офлайна в приложении идёт по
 * сокету (health-зондов нет): фейк говорит протокол Pusher, поэтому
 * разрыв и реконнект проходят настоящий путь pusher-js → Echo →
 * stores/online.ts → resync() плеера. Чужие WebSocket (HMR Vite)
 * делегируются нативному конструктору.
 */

export interface TestTrack {
  type: 'track';
  source_type: 'skyfi';
  source_id: string;
  title: string;
  artists: { name: string }[];
  duration_ms: number;
  cover_url: null;
  album: null;
  stream_url: null;
}

export const E2E_SESSION = {
  token: 'e2e-token',
  user: { id: 1, name: 'E2E', email: 'e2e@test.skyfi', avatar_url: null },
};

/** Конверт ответа API {errors, data, pagination} (api.md §1.2). */
export function envelope(data: unknown) {
  return { errors: null, data, pagination: null };
}

/**
 * Стартовый зонд живости бэка (`stores/online.probeAtStartup`, баг 14)
 * ходит fetch'ем на корень `activeOrigin()` мимо `/api/v1/...`: с https
 * dev-сервера это mixed-content/живой бэк, и зонд сразу ронял e2e в офлайн.
 * Отвечаем 200 на корень чужого origin, запросы к самому dev-серверу не трогаем.
 */
export function stubStartupProbe(): void {
  const devOrigin = new URL(Cypress.config('baseUrl')).origin;
  cy.intercept('GET', /^https?:\/\/[^/?#]+\/?$/, (req) => {
    if (req.url.startsWith(devOrigin)) return;
    req.reply({ statusCode: 200, body: 'ok' });
  });
}

export function makeTrack(sourceId: string, durationMs: number, title = sourceId): TestTrack {
  return {
    type: 'track',
    source_type: 'skyfi',
    source_id: sourceId,
    title,
    artists: [{ name: 'E2E' }],
    duration_ms: durationMs,
    cover_url: null,
    album: null,
    stream_url: null,
  };
}

/** Ключ записи в downloads-базе (entityKey: type:source_type:source_id). */
export function trackKey(track: TestTrack): string {
  return `${track.type}:${track.source_type}:${track.source_id}`;
}

/** Ключ снапшота в output плеера (snapshotKey: source_type:source_id, без type). */
export function outputKey(track: Pick<TestTrack, 'source_type' | 'source_id'>): string {
  return `${track.source_type}:${track.source_id}`;
}

interface FakeSocketInstance {
  url: string;
  readyState: number;
  close(code?: number, reason?: string): void;
}

export interface FakeReverbControl {
  /** Разорвать живые сокеты Reverb (1006): pusher-js уйдёт в reconnect. */
  drop(): void;
  /** Разорвать и удерживать офлайн: новые попытки pusher-js паркуются. */
  block(): void;
  /** Вернуть сеть: припаркованный реконнект сразу поднимается. */
  release(): void;
  /** Сколько раз pusher-js открывал соединение к Reverb. */
  connections(): number;
  /**
   * Сколько кадров pusher-js прислал уже после handshake (ping/subscribe).
   * Ноль — соединение не признано: офлайн по обрыву не наступит.
   */
  activity(): number;
}

const NativeWebSocket = window.WebSocket;

/** Установить управляемый WebSocket для Reverb до загрузки приложения. */
export function installFakeReverb(win: Window): void {
  let opened = 0;
  let activity = 0;
  let blocked = false;
  const live = new Set<FakeSocketInstance>();
  const parked = new Set<ReverbSocket>();

  class ReverbSocket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;

    readonly CONNECTING = 0;
    readonly OPEN = 1;
    readonly CLOSING = 2;
    readonly CLOSED = 3;
    binaryType = 'blob';
    bufferedAmount = 0;
    extensions = '';
    protocol = '';
    readyState = 0;
    url: string;
    onopen: ((event: unknown) => void) | null = null;
    onmessage: ((event: { data: string }) => void) | null = null;
    onclose: ((event: { code: number; reason: string; wasClean: boolean }) => void) | null = null;
    onerror: ((event: unknown) => void) | null = null;
    private closed = false;
    private readonly id: number;

    constructor(url: string | URL, protocols?: string | string[]) {
      const href = String(url);
      if (!href.includes('/app/')) {
        // Vite HMR и прочие сокеты страницы — в настоящий WebSocket.
        return new NativeWebSocket(href, protocols) as unknown as ReverbSocket;
      }
      this.url = href;
      this.id = ++opened;
      if (blocked) {
        parked.add(this);
        return;
      }
      this.connect();
    }

    connect(): void {
      if (this.closed) return;
      parked.delete(this);
      live.add(this as unknown as FakeSocketInstance);
      setTimeout(() => {
        if (this.closed) return;
        this.readyState = 1;
        this.onopen?.({ type: 'open' });
        setTimeout(() => {
          if (this.closed) return;
          this.emit('pusher:connection_established', {
            socket_id: `e2e.${this.id}`,
            activity_timeout: 120,
          });
        }, 10);
      }, 0);
    }

    private emit(event: string, data: unknown, channel?: string): void {
      if (this.closed) return;
      // Протокол Pusher: поле data — строка с JSON, не объект.
      const payload = typeof data === 'string' ? data : JSON.stringify(data ?? {});
      this.onmessage?.({ data: JSON.stringify({ event, data: payload, ...(channel ? { channel } : {}) }) });
    }

    send(raw: string): void {
      if (this.closed) return;
      try {
        const msg = JSON.parse(raw) as { event?: string; channel?: string };
        if (msg.event === 'pusher:ping' || msg.event === 'pusher:subscribe') activity += 1;
        if (msg.event === 'pusher:ping') {
          setTimeout(() => this.emit('pusher:pong', {}), 0);
        } else if (msg.event === 'pusher:subscribe' && msg.channel) {
          const channel = msg.channel;
          setTimeout(() => this.emit('pusher_internal:subscription_succeeded', {}, channel), 0);
        }
      } catch {
        /* служебные кадры без JSON игнорируем */
      }
    }

    ping(): void {
      setTimeout(() => this.emit('pusher:pong', {}), 0);
    }

    close(code = 1000, reason = ''): void {
      if (this.closed) return;
      this.closed = true;
      this.readyState = 3;
      parked.delete(this);
      live.delete(this as unknown as FakeSocketInstance);
      setTimeout(() => this.onclose?.({ code, reason, wasClean: code === 1000 }), 0);
    }

    addEventListener(): void {}
    removeEventListener(): void {}
    dispatchEvent(): boolean {
      return true;
    }
  }

  (win as unknown as { WebSocket: unknown }).WebSocket = ReverbSocket;
  (win as unknown as { __fakeReverb: FakeReverbControl }).__fakeReverb = {
    drop() {
      for (const socket of [...live]) socket.close(1006, 'e2e network drop');
    },
    block() {
      blocked = true;
      for (const socket of [...live]) socket.close(1006, 'e2e network block');
    },
    release() {
      blocked = false;
      for (const socket of [...parked]) socket.connect();
    },
    connections: () => opened,
    activity: () => activity,
  };
}

/** DOMException имеет read-only message, который ломает форматтер ошибок Cypress — заворачиваем в Error. */
function asError(cause: unknown, step: string): Error {
  const err = cause as DOMException | null;
  return new Error(`downloads-idb (${step}): ${err?.name ?? 'Error'}: ${err?.message ?? String(cause)}`);
}

function openDb(win: Window, name: string, upgrade: (db: IDBDatabase) => void): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    let req: IDBOpenDBRequest;
    try {
      // Без версии: открываем текущую схему, созданную Dexie на первом визите
      // (на машине разработчика версия БД может быть выше номера в коде).
      req = win.indexedDB.open(name);
    } catch (cause) {
      reject(asError(cause, 'open'));
      return;
    }
    req.onupgradeneeded = () => {
      try {
        upgrade(req.result);
      } catch (cause) {
        reject(asError(cause, 'upgrade'));
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(asError(req.error, 'open'));
    req.onblocked = () => reject(new Error(`${name}: open blocked by an older connection`));
  });
}

function openDownloadsDb(win: Window): Promise<IDBDatabase> {
  return openDb(win, 'SkyFiDownloads', (db) => {
    if (!db.objectStoreNames.contains('tracks')) db.createObjectStore('tracks', { keyPath: 'key' });
    if (!db.objectStoreNames.contains('collections')) db.createObjectStore('collections', { keyPath: 'key' });
    if (!db.objectStoreNames.contains('links')) {
      const links = db.createObjectStore('links', { keyPath: 'id' });
      links.createIndex('trackKey', 'trackKey');
      links.createIndex('ownerKey', 'ownerKey');
    }
    if (!db.objectStoreNames.contains('files')) db.createObjectStore('files', { keyPath: 'path' });
  });
}

/**
 * Кеш «Моё» и последнего стейта плеера (SkyFiLibrary) переживает
 * перезагрузки так же, как downloads: чужой список избранного со
 * прошлого спека иначе становится порядком офлайн-фолбэка.
 */
export async function clearLibraryDb(win: Window): Promise<void> {
  const db = await openDb(win, 'SkyFiLibrary', (idb) => {
    if (!idb.objectStoreNames.contains('favorites')) idb.createObjectStore('favorites', { keyPath: 'userId' });
    if (!idb.objectStoreNames.contains('uploads')) idb.createObjectStore('uploads', { keyPath: 'userId' });
    if (!idb.objectStoreNames.contains('player')) idb.createObjectStore('player', { keyPath: 'userId' });
  });
  try {
    const names = ['favorites', 'uploads', 'player'].filter((name) => db.objectStoreNames.contains(name));
    if (!names.length) return;
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(names, 'readwrite');
      for (const name of names) tx.objectStore(name).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(asError(tx.error, 'clear-library'));
      tx.onabort = () => reject(asError(tx.error, 'clear-library-abort'));
    });
  } finally {
    db.close();
  }
}

/** Полностью очистить базу скачанного между тестами. */
export async function clearDownloadsDb(win: Window): Promise<void> {
  const db = await openDownloadsDb(win);
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(['tracks', 'collections', 'links', 'files'], 'readwrite');
      for (const name of ['tracks', 'collections', 'links', 'files']) tx.objectStore(name).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(asError(tx.error, 'clear'));
      tx.onabort = () => reject(asError(tx.error, 'clear-abort'));
    });
  } finally {
    db.close();
  }
}

/**
 * Вымести кеш get-url (SkyFiStreamUrls): он живёт в IndexedDB с TTL 600 с
 * и переживает перезагрузки страницы — без чистки второй тест в спеке
 * получил бы ссылку из кеша и get-url не ушёл бы.
 */
export async function clearStreamUrlsDb(win: Window): Promise<void> {
  const db = await openDb(win, 'SkyFiStreamUrls', (idb) => {
    if (!idb.objectStoreNames.contains('urls')) idb.createObjectStore('urls', { keyPath: 'key' });
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(['urls'], 'readwrite');
      tx.objectStore('urls').clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(asError(tx.error, 'clear'));
      tx.onabort = () => reject(asError(tx.error, 'clear-abort'));
    });
  } finally {
    db.close();
  }
}

/**
 * Записать скачанный трек в IndexedDB браузера: реальные байты mp3 в
 * files + строка в tracks. Бутовый hydrate() поднимет их в downloads-стор,
 * и резолвер возьмёт локальный Blob вместо get-url.
 */
export async function seedDownloadedTrack(
  win: Window,
  track: TestTrack,
  mp3Path: string,
  downloadedAt: number = Date.now(),
): Promise<void> {
  const response = await win.fetch(mp3Path);
  if (!response.ok) throw new Error(`Не удалось прочитать ${mp3Path}: ${response.status}`);
  const bytes = await response.arrayBuffer();
  const blob = new win.Blob([bytes], { type: 'audio/mpeg' });
  const key = trackKey(track);
  const path = `tracks/${encodeURIComponent(key)}.mp3`;
  const db = await openDownloadsDb(win);
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(['tracks', 'files'], 'readwrite');
      tx.objectStore('tracks').put(
        JSON.parse(
          JSON.stringify({
            key,
            snapshot: track,
            path,
            bytes: bytes.byteLength,
            coverPath: null,
            coverMime: null,
            downloadedAt,
          }),
        ),
      );
      tx.objectStore('files').put({ path, data: blob, mime: 'audio/mpeg' });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(asError(tx.error, 'seed'));
      tx.onabort = () => reject(asError(tx.error, 'seed-abort'));
    });
  } finally {
    db.close();
  }
}

/** Дождаться конца бутстрапа main.ts: __player/__playerDispatcher/__skyfiOutput выставлены. */
export function waitForPlayerBoot(): void {
  cy.window().should((win) => {
    const w = win as unknown as Record<string, unknown>;
    expect(w.__player, '__player выставлен').to.exist;
    expect(w.__playerDispatcher, '__playerDispatcher выставлен').to.exist;
    expect(w.__skyfiOutput, '__skyfiOutput выставлен').to.exist;
  });
}

/** Ассерты «до звука»: флаг стора, снапшот output и ненулевой сигнал анализатора. */
export function assertSounding(win: Window, key: string): void {
  const w = win as unknown as {
    __player: { audioPlaying: boolean };
    __skyfiOutput: {
      snapshot(): { sounding: boolean; soundingKey: string | null };
      attachProbe(): boolean;
      rms(): number;
    };
  };
  expect(w.__player.audioPlaying, `audioPlaying (${key})`).to.eq(true);
  const snap = w.__skyfiOutput.snapshot();
  expect(snap.sounding, `output.sounding (${key})`).to.eq(true);
  expect(snap.soundingKey, `output.soundingKey (${key})`).to.eq(key);
  if (w.__skyfiOutput.rms() <= 0.001) w.__skyfiOutput.attachProbe();
  expect(w.__skyfiOutput.rms(), `rms сигнала (${key})`).to.be.greaterThan(0.001);
}
