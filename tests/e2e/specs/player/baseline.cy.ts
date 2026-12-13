/**
 * Baseline плеера «тап → звук» (слой 2): реальный код плеера гоняет
 * реальный mp3. Мокается только координация с бэком (стейт, команды)
 * и ссылка потока — на test_audio/1.mp3. Зелёный эталон: дальше тот
 * же спек ловит регрессии при переносе движков.
 *
 * Сеть: как в auth.cy.ts, живой бэк нужен для стартового зонда
 * онлайна и сокета; все данные плеера перехвачены.
 */

const TRACK = {
  type: 'track' as const,
  source_type: 'skyfi' as const,
  source_id: 'e2e-audio-1',
  title: 'E2E Audio 1',
  artists: [{ name: 'E2E' }],
  duration_ms: 6_500,
  cover_url: null,
  album: null,
  stream_url: null,
};
const KEY = 'skyfi:e2e-audio-1';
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

describe('плеер: snapshot → test_audio → звук (baseline)', () => {
  /** uuid устройства из PATCH activate: play/seek обязаны повторять его,
   *  иначе isActiveDevice падает и движок глушит себя перед стартом. */
  let activeUuid = 'unknown-device';

  beforeEach(() => {
    cy.clearSkyFiSession();

    // Catch-all под API: фейковый токен на живом бэке дал бы 401, а любой
    // 401 с токеном сносит сессию (onUnauthorized). Конкретные маршруты
    // ниже перекрывают этот: Cypress матчит перехваты в обратном порядке.
    cy.intercept({ method: 'GET', url: '**/api/v1/skyfy/**' }, envelope({}));
    cy.intercept({ method: 'POST', url: '**/api/v1/skyfy/**' }, envelope({}));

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
      req.reply(envelope({ state: playerState({ is_playing: true, active_device_id: activeUuid, version: 3 }), queue: [] }));
    }).as('play');
    cy.intercept('POST', '**/player/seek', (req) => {
      req.reply(envelope({ state: playerState({ active_device_id: activeUuid, version: 4 }), queue: [] }));
    }).as('seek');
    cy.intercept('GET', '**/favorites', envelope({ tracks: [] })).as('getFavorites');

    // Поток: вместо Яндекса — короткий реальный файл с dev-сервера.
    // Абсолютный URL той же страницы: не наш API (isOwnApiStream=false),
    // элемент берёт его как есть, без CORS.
    cy.intercept('POST', '**/audio/get-url', (req) => {
      req.reply(envelope({ url: `${Cypress.config('baseUrl')}/test_audio/1.mp3`, ttlSec: 600 }));
    }).as('getUrl');

    cy.visit('/', {
      onBeforeLoad(win) {
        // Capacitor Preferences на вебе кладёт ключ с префиксом группы.
        win.localStorage.setItem('CapacitorStorage.skyfi.session', JSON.stringify(SESSION));
      },
    });
    // Бут дождался серверного стейта — __player и __skyfiOutput выставлены.
    cy.wait('@getPlayer');
  });

  it('реальный код плеера проигрывает реальный файл: output звучит', () => {
    // Тот же вход, что тап по строке списка (open-snapshot).
    cy.window().then((win) => {
      (win as unknown as { __player: { playSnapshot(s: unknown, src: string): Promise<void> } }).__player.playSnapshot(
        TRACK,
        'favorites',
      );
    });
    cy.wait('@activate');
    cy.wait('@play');
    cy.wait('@getUrl');

    // Факт звука: элемент сигналил playing, output свёл ключ снапшота.
    cy.window().should((win) => {
      const w = win as unknown as {
        __player: { audioPlaying: boolean };
        __skyfiOutput: { snapshot(): { sounding: boolean; soundingKey: string | null } };
      };
      expect(w.__player.audioPlaying, 'audioPlaying со стора').to.eq(true);
      const out = w.__skyfiOutput.snapshot();
      expect(out.sounding, 'output.sounding').to.eq(true);
      expect(out.soundingKey, 'output.soundingKey').to.eq(KEY);
    });

    // Декодирование идёт: позиция ползёт.
    cy.window().should((win) => {
      const time = (win as unknown as {
        __skyfiOutput: { elementTime(): number | null };
      }).__skyfiOutput.elementTime();
      expect(time, 'currentTime элемента').to.be.greaterThan(0.5);
    });

    // Анализатор слышит ненулевой сигнал, а не тишину.
    cy.window().then((win) => {
      (win as unknown as { __skyfiOutput: { attachProbe(): boolean } }).__skyfiOutput.attachProbe();
    });
    cy.window().should((win) => {
      const rms = (win as unknown as { __skyfiOutput: { rms(): number } }).__skyfiOutput.rms();
      expect(rms, 'rms сигнала').to.be.greaterThan(0.001);
    });
  });
});
