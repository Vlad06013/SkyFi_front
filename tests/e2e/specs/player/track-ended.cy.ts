import { installFakeReverb, stubStartupProbe } from '../../support/player';

/**
 * Автопереход по естественному концу трека (7d): реальный файл играет до
 * конца, факт ended с элемента доходит до диспетчера ядра и уходит в стор
 * через onCommand — стор решает переход (здесь: фолбэк в избранное, оно
 * пустое → тост). Мокается только координация с бэком и ссылка потока;
 * файл 1.mp3 (~3.2 с) доигрывает реально.
 */

const TRACK = {
  type: 'track' as const,
  source_type: 'skyfi' as const,
  source_id: 'e2e-audio-end',
  title: 'E2E End',
  artists: [{ name: 'E2E' }],
  // Совпадает с реальным файлом потока (1.mp3 = 3.239 по декодеру,
  // см. test-audio-durations.cy.ts): метадата не врёт, ended честный.
  duration_ms: 3_239,
  cover_url: null,
  album: null,
  stream_url: null,
};
const SESSION = {
  token: 'e2e-token',
  user: { id: 1, name: 'E2E', email: 'e2e@test.skyfi', avatar_url: null },
};

/** Серверный стейт плеера: трек выбран, никто не играет. */
function playerState(over: Record<string, unknown> = {}) {
  return {
    id: 1,
    current_snapshot: TRACK,
    position_seconds: 0,
    is_playing: false,
    repeat_mode: 'off',
    shuffle_enabled: false,
    version: 1,
    play_source: 'favorites',
    previous_play_source: 'favorites',
    previous_play_source_snapshot: null,
    context_ref: null,
    clips_enabled: false,
    shuffle_seed: null,
    active_device_id: null,
    devices: [],
    ...over,
  };
}

/** Ответ API: конверт {errors, data, pagination} (api.md §1.2). */
function envelope(data: unknown) {
  return { errors: null, data, pagination: null };
}

describe('плеер: естественный конец трека (ended → переход)', () => {
  let activeUuid = 'unknown-device';

  beforeEach(() => {
    cy.clearSkyFiSession();

    // Catch-all под API: фейковый токен на живом бэке дал бы 401, а любой
    // 401 с токеном сносит сессию (onUnauthorized). Конкретные маршруты
    // ниже перекрывают этот: Cypress матчит перехваты в обратном порядке.
    stubStartupProbe();
    cy.intercept({ method: 'GET', url: '**/api/v1/skyfy/**' }, envelope({}));
    cy.intercept({ method: 'POST', url: '**/api/v1/skyfy/**' }, envelope({}));
    cy.intercept('POST', '**/broadcasting/auth', { auth: 'e2e-auth' });

    // Бутовые справочники (главная спрашивает при входе).
    cy.intercept('GET', '**/yandex-music/auth/device/status', envelope({ status: 'connected', connected: true }));
    cy.intercept('GET', '**/wave/stations', envelope({
      current_id: 'reshuffle',
      reshuffle: { id: 'reshuffle', name: 'Reshuffle', description: null, cover_url: null, background_color: null },
      recommendations: [],
      contexts: [],
    }));
    cy.intercept('GET', '**/friends', envelope({ friends: [], incoming: [], outgoing: [] }));
    cy.intercept('GET', '**/chats', []);

    // Координация плеера: детерминированные ответы вместо живых.
    cy.intercept('GET', '**/player', envelope({ state: playerState(), queue: [] })).as('getPlayer');
    cy.intercept('GET', '**/player/queue', []).as('getQueue');
    cy.intercept('GET', '**/player/devices', envelope({ devices: [] })).as('getDevices');
    cy.intercept('PATCH', '**/player/devices/*/activate', (req) => {
      activeUuid = (req.url.match(/devices\/(.+)\/activate/) ?? [])[1] ?? 'unknown-device';
      req.reply(envelope({ state: playerState({ active_device_id: activeUuid, version: 2 }), queue: [] }));
    }).as('activate');
    cy.intercept('POST', '**/player/play', (req) => {
      activeUuid = (req.body as { origin_device_id?: string }).origin_device_id ?? activeUuid;
      req.reply(envelope({ state: playerState({ is_playing: true, active_device_id: activeUuid, version: 3 }), queue: [] }));
    }).as('play');
    // Избранное пустое: ended с пустым контекстом уходит в фолбэк и тостит.
    cy.intercept('GET', '**/favorites', envelope({ tracks: [], videos: [], albums: [], artists: [], playlists: [] })).as('getFavorites');

    // Поток: короткий реальный файл — успевает доиграть за тест.
    cy.intercept('POST', '**/audio/get-url', (req) => {
      req.reply(envelope({ url: `${Cypress.config('baseUrl')}/test_audio/1.mp3`, ttlSec: 600 }));
    }).as('getUrl');

    cy.visit('/', {
      onBeforeLoad(win) {
        installFakeReverb(win);
        win.localStorage.setItem('CapacitorStorage.skyfi.session', JSON.stringify(SESSION));
      },
    });
    cy.wait('@getPlayer');
  });

  it('факт ended доезжает до стора через диспетчер и запускает переход', () => {
    cy.window().then((win) => {
      (win as unknown as { __player: { playSnapshot(s: unknown, src: string): Promise<void> } }).__player.playSnapshot(
        TRACK,
        'favorites',
      );
    });
    cy.wait('@play');
    cy.wait('@getUrl');

    // Звук пошёл — файл (3.2 с) реально играет.
    cy.window().should((win) => {
      const w = win as unknown as { __player: { audioPlaying: boolean } };
      expect(w.__player.audioPlaying, 'audioPlaying на старте').to.eq(true);
    });

    // Естественный конец: элемент замолчал сам, без команд.
    cy.window().should((win) => {
      const w = win as unknown as { __player: { audioPlaying: boolean } };
      expect(w.__player.audioPlaying, 'audioPlaying после конца файла').to.eq(false);
    });

    // Факт прошёл цепочку: элемент → диспетчер (ended наружу) → стор.
    cy.window().should((win) => {
      const dump = (win as unknown as {
        __skyfiDebug?: { dump(): string[] };
      }).__skyfiDebug?.dump() ?? [];
      const text = dump.join('\n');
      expect(text, 'лог аудио-драйвера').to.contain('[audio] факт ended');
      expect(text, 'лог диспетчера').to.contain('[dispatcher] факт ended');
    });

    // Стор обработал переход: пустой контекст → фолбэк в избранное → тост.
    cy.contains('.sky-toast strong', 'В избранном пусто', { timeout: 10_000 }).should('be.visible');
  });
});
