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
  // Длительность ОБЯЗАНА совпадать с реальным файлом потока (2.mp3 = 25.025
  // по декодеру, см. test-audio-durations.cy.ts): seek за EOF клампится
  // элементом в конец файла, трек эндится — тест падает на вранье метадаты.
  duration_ms: 25_025,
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
  /** Последняя позиция из pause: resume-ответ обязан её эхом нести, иначе
   *  force-применение отматывало бы элемент к 0 (тот же класс бага мока,
   *  что и у seek). */
  let lastPosition = 0;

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
    // Resume — ОТДЕЛЬНЫЙ эндпоинт (player/resume, не player/play): мокаем
    // явно, иначе запрос уходил в catch-all и ответ без state схлопывался.
    cy.intercept('POST', '**/player/resume', (req) => {
      req.reply(envelope({ state: playerState({ is_playing: true, position_seconds: lastPosition, active_device_id: activeUuid, version: 6 }), queue: [] }));
    }).as('resume');
    cy.intercept('POST', '**/player/pause', (req) => {
      const body = req.body as { position_seconds?: number };
      lastPosition = body.position_seconds ?? lastPosition;
      // repeat/shuffle в ответе — детерминированный дискриминатор синка:
      // play-команда их не трогает, так что в зеркале они могли появиться
      // только через replaceState-sync (7e).
      req.reply(envelope({ state: playerState({ is_playing: false, position_seconds: lastPosition, active_device_id: activeUuid, version: 5, repeat_mode: 'all', shuffle_enabled: true }), queue: [] }));
    }).as('pause');
    cy.intercept('POST', '**/player/seek', (req) => {
      // Ответ обязан эхом нести запрошенную позицию: иначе applyServerState
      // силой дёргал бы элемент назад (баг мока, не плеера).
      const body = req.body as { position_seconds?: number };
      lastPosition = body.position_seconds ?? lastPosition;
      req.reply(envelope({ state: playerState({ position_seconds: body.position_seconds ?? 0, is_playing: true, active_device_id: activeUuid, version: 4 }), queue: [] }));
    }).as('seek');
    cy.intercept('GET', '**/favorites', envelope({ tracks: [] })).as('getFavorites');

    // Поток: вместо Яндекса — короткий реальный файл с dev-сервера.
    // Абсолютный URL той же страницы: не наш API (isOwnApiStream=false),
    // элемент берёт его как есть, без CORS. 2.mp3 (~25 с): запас хода под
    // все ассерты и seek — 1.mp3 (~3.2 с) естественно эндится посреди теста.
    cy.intercept('POST', '**/audio/get-url', (req) => {
      req.reply(envelope({ url: `${Cypress.config('baseUrl')}/test_audio/2.mp3`, ttlSec: 600 }));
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

    // Факт звука: элемент сигналил playing, output свёл ключ снапшота;
    // зеркало ядра выучило выбор (7d: current/wantPlaying/позиция).
    cy.window().should((win) => {
      const w = win as unknown as {
        __player: { audioPlaying: boolean };
        __skyfiOutput: { snapshot(): { sounding: boolean; soundingKey: string | null } };
        __playerDispatcher?: {
          state(): { current: { source_id: string } | null; wantPlaying: boolean; positionSeconds: number };
        };
      };
      expect(w.__player.audioPlaying, 'audioPlaying со стора').to.eq(true);
      const out = w.__skyfiOutput.snapshot();
      expect(out.sounding, 'output.sounding').to.eq(true);
      expect(out.soundingKey, 'output.soundingKey').to.eq(KEY);
      expect(w.__playerDispatcher?.state().current?.source_id, 'current ядра').to.eq('e2e-audio-1');
      expect(w.__playerDispatcher?.state().wantPlaying, 'wantPlaying ядра').to.eq(true);
      expect(w.__playerDispatcher?.state().positionSeconds, 'positionSeconds ядра').to.eq(0);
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

    // Seek по новому пути (стор → диспетчер ядра → PlaybackDriver → элемент):
    // позиция прыгает на 5 с и декодирование продолжается оттуда.
    cy.window().then((win) => {
      (win as unknown as { __player: { seek(s: number): void } }).__player.seek(5);
    });
    cy.window().should((win) => {
      const w = win as unknown as {
        __player: { state: { position_seconds: number } };
        __playerDispatcher?: { state(): { positionSeconds: number } };
      };
      expect(w.__player.state.position_seconds, 'position_seconds стора после seek').to.eq(5);
      expect(w.__playerDispatcher?.state().positionSeconds, 'positionSeconds ядра после seek').to.eq(5);
    });
    cy.window().should((win) => {
      const time = (win as unknown as {
        __skyfiOutput: { elementTime(): number | null };
      }).__skyfiOutput.elementTime();
      expect(time, 'currentTime после seek(5)').to.be.greaterThan(4);
    });
    cy.window().should((win) => {
      const rms = (win as unknown as { __skyfiOutput: { rms(): number } }).__skyfiOutput.rms();
      expect(rms, 'rms сигнала после seek').to.be.greaterThan(0.001);
    });

    // Pause/resume по новому пути (7c: стор → диспетчер → драйвер → элемент):
    // транспорт опускается, зеркало ядра отражает намерение, элемент встаёт.
    cy.window().then((win) => {
      (win as unknown as { __player: { togglePlay(): Promise<void> } }).__player.togglePlay();
    });
    cy.wait('@pause');
    cy.window().should((win) => {
      const w = win as unknown as {
        __player: { state: { is_playing: boolean }; audioPlaying: boolean };
        __playerDispatcher?: {
          state(): { wantPlaying: boolean; repeatMode: string; shuffleEnabled: boolean };
        };
      };
      expect(w.__player.state.is_playing, 'is_playing после toggle').to.eq(false);
      expect(w.__player.audioPlaying, 'audioPlaying после toggle').to.eq(false);
      expect(w.__playerDispatcher?.state().wantPlaying, 'wantPlaying ядра').to.eq(false);
      // Дискриминатор replaceState-sync (7e): play-команда режимы не трогает,
      // в зеркале они могли появиться только из серверного ответа.
      expect(w.__playerDispatcher?.state().repeatMode, 'repeatMode ядра из серверного ответа').to.eq('all');
      expect(w.__playerDispatcher?.state().shuffleEnabled, 'shuffleEnabled ядра из серверного ответа').to.eq(true);
    });
    // Элемент реально встал: позиция не ползёт, пока стоит пауза.
    cy.window().then((win) => {
      const frozenAt = (win as unknown as { __skyfiOutput: { elementTime(): number | null } }).__skyfiOutput.elementTime();
      cy.wrap(frozenAt).as('frozenAt');
    });
    cy.wait(700);
    cy.get('@frozenAt').then((frozenAt) => {
      cy.window().should((win) => {
        const time = (win as unknown as { __skyfiOutput: { elementTime(): number | null } }).__skyfiOutput.elementTime();
        expect(time, 'позиция на паузе не ползёт').to.be.closeTo(Number(frozenAt), 0.15);
      });
    });
    // Resume: транспорт возвращается, воспроизведение продолжается с позиции.
    cy.window().then((win) => {
      const w = win as unknown as { __player: { togglePlay(): Promise<void> } };
      // Промис дожидается ответа сервера: реджект/тихий ранний return
      // падают здесь, а не по таймауту cy.wait.
      return w.__player.togglePlay();
    });
    cy.wait('@resume');
    cy.window().should((win) => {
      const w = win as unknown as {
        __player: { state: { is_playing: boolean }; audioPlaying: boolean };
        __playerDispatcher?: { state(): { wantPlaying: boolean } };
      };
      expect(w.__player.state.is_playing, 'is_playing после resume').to.eq(true);
      expect(w.__playerDispatcher?.state().wantPlaying, 'wantPlaying ядра после resume').to.eq(true);
      expect(w.__player.audioPlaying, 'audioPlaying после resume').to.eq(true);
    });
    cy.window().should((win) => {
      const time = (win as unknown as { __skyfiOutput: { elementTime(): number | null } }).__skyfiOutput.elementTime();
      expect(time, 'currentTime после resume').to.be.greaterThan(4);
    });
    cy.window().should((win) => {
      const rms = (win as unknown as { __skyfiOutput: { rms(): number } }).__skyfiOutput.rms();
      expect(rms, 'rms сигнала после resume').to.be.greaterThan(0.001);
    });
  });
});
