import {
  E2E_SESSION,
  assertSounding,
  clearDownloadsDb,
  clearLibraryDb,
  clearStreamUrlsDb,
  envelope,
  installFakeReverb,
  makeTrack,
  outputKey,
  seedDownloadedTrack,
  stubStartupProbe,
  waitForPlayerBoot,
  type FakeReverbControl,
  type TestTrack,
} from '../../support/player';

/**
 * Сценарии 1–2 из docs/player-verify.md:
 * - скачанный трек играет из локального файла (IndexedDB → Blob), без get-url;
 * - волна → офлайн (обрыв сокета, без health-зондов) → конец буфера волны
 *   включает скачанное → офлайн-переход между скачанными → возврат онлайн
 *   (текущий доигрывает, контекст — полное избранное; конец фолбэка — в волну).
 *
 * Детект сети — настоящий путь pusher-js → Echo → stores/online.ts:
 * Reverb заменён управляемым WebSocket, говорящим протокол Pusher.
 */

const WAVE_TRACK = makeTrack('e2e-wave-1', 25_025, 'Wave Stream');
const WAVE_NEXT = makeTrack('e2e-wave-2', 12_826, 'Wave Next');
/** Короткий скачанный (1.mp3 = 3.239 с) — успевает честно закончиться в тесте. */
const DL_SHORT = makeTrack('e2e-dl-short', 3_239, 'Downloaded Short');
/** Длинный скачанный (2.mp3 = 25.025 с) — доигрывает при возврате онлайн. */
const DL_LONG = makeTrack('e2e-dl-long', 25_025, 'Downloaded Long');
/** Нескачанный трек в полном избранном — детектор контекста бага 36. */
const FAV_ONLINE = makeTrack('e2e-fav-online', 12_826, 'Fav Not Downloaded');

/**
 * Обрыв сокета не роняет онлайн сразу: pusher-js на 1006 ретраит через
 * ~1 с, состояние unavailable — ещё через unavailableTimeout (10 с),
 * и только потом грейс стора (3 с). Баннер — около 14 с после block().
 */
const OFFLINE_BANNER_MS = 20_000;

function playerState(activeUuid: string, version: number, current: TestTrack = WAVE_TRACK, source = 'wave') {
  return {
    id: 1,
    current_snapshot: current,
    position_seconds: 0,
    is_playing: true,
    repeat_mode: 'off',
    shuffle_enabled: false,
    version,
    play_source: source,
    previous_play_source: 'favorites',
    previous_play_source_snapshot: null,
    context_ref: null,
    clips_enabled: false,
    shuffle_seed: null,
    active_device_id: activeUuid || null,
    devices: [],
  };
}

describe('плеер: скачанное и офлайн-фолбэк волны', () => {
  let activeUuid = 'unknown-device';
  let serverVersion = 1;
  let serverCurrent: TestTrack = WAVE_TRACK;
  let serverSource = 'wave';
  let getUrlCalls: string[];
  let favoritesHits: number;
  /** Одноразовый обрыв следующего /play (мёртвая зона до детекта сокета, баг 65). */
  let killNextPlay = false;

  beforeEach(() => {
    getUrlCalls = [];
    favoritesHits = 0;
    killNextPlay = false;
    activeUuid = 'unknown-device';
    serverVersion = 1;
    serverCurrent = WAVE_TRACK;
    serverSource = 'wave';

    stubStartupProbe();
    cy.intercept({ method: 'GET', url: '**/api/v1/skyfy/**' }, envelope({}));
    cy.intercept({ method: 'POST', url: '**/api/v1/skyfy/**' }, envelope({}));
    // Handshake приватных каналов живёт вне /api и отвечает сырым {auth}.
    cy.intercept('POST', '**/broadcasting/auth', { auth: 'e2e-auth' });

    cy.intercept('GET', '**/yandex-music/auth/device/status', envelope({ status: 'connected', connected: true }));
    cy.intercept('GET', '**/wave/stations', envelope({
      current_id: 'rec:a',
      reshuffle: { id: 'diversity:reshuffle', name: 'Встряхнуть', description: null, cover_url: null, background_color: null },
      recommendations: [{ id: 'rec:a', name: 'Первая', description: null, cover_url: null, background_color: null }],
      contexts: [],
    }));
    // GET /wave — {station, snapshots}, не голый массив (api.md §14).
    cy.intercept('GET', '**/wave', envelope({
      station: { id: 'rec:a', name: 'Первая', description: null, cover_url: null, background_color: null },
      snapshots: [
        { ...WAVE_TRACK, played: false },
        { ...WAVE_NEXT, played: false },
      ],
    })).as('getWave');
    cy.intercept('GET', '**/friends', envelope({ friends: [], incoming: [], outgoing: [] }));
    cy.intercept('GET', '**/chats', []);
    cy.intercept('GET', '**/favorites', (req) => {
      favoritesHits += 1;
      req.reply(envelope({
        tracks: [DL_SHORT, DL_LONG, FAV_ONLINE],
        videos: [],
        albums: [],
        artists: [],
        playlists: [],
      }));
    }).as('getFavorites');

    cy.intercept('GET', '**/player', () =>
      envelope({ state: playerState(activeUuid, serverVersion, serverCurrent, serverSource), queue: [] }),
    ).as('getPlayer');
    cy.intercept('GET', '**/player/queue', []);
    cy.intercept('PATCH', '**/player/devices/*/activate', (req) => {
      activeUuid = (req.url.match(/devices\/(.+)\/activate/) ?? [])[1] ?? 'unknown-device';
      req.reply(envelope({ state: playerState(activeUuid, ++serverVersion, serverCurrent, serverSource), queue: [] }));
    }).as('activate');
    cy.intercept('POST', '**/player/play', (req) => {
      if (killNextPlay) {
        killNextPlay = false;
        req.destroy();
        return;
      }
      const body = req.body as { snapshot?: TestTrack; playback_source?: string; origin_device_id?: string };
      activeUuid = body.origin_device_id ?? activeUuid;
      serverCurrent = body.snapshot ?? WAVE_TRACK;
      serverSource = body.playback_source ?? 'single';
      req.reply(envelope({ state: playerState(activeUuid, ++serverVersion, serverCurrent, serverSource), queue: [] }));
    }).as('play');
    cy.intercept('POST', '**/player/seek', (req) => {
      const body = req.body as { position_seconds?: number };
      req.reply(envelope({
        state: { ...playerState(activeUuid, ++serverVersion, serverCurrent, serverSource), position_seconds: body.position_seconds ?? 0 },
        queue: [],
      }));
    }).as('seek');
    cy.intercept('POST', '**/player/resume', () =>
      envelope({ state: playerState(activeUuid, ++serverVersion, serverCurrent, serverSource), queue: [] }),
    ).as('resume');
    cy.intercept('POST', '**/player/pause', () =>
      envelope({
        state: { ...playerState(activeUuid, ++serverVersion, serverCurrent, serverSource), is_playing: false },
        queue: [],
      }),
    ).as('pause');

    cy.intercept('POST', '**/audio/get-url', (req) => {
      const body = req.body as { source_id?: string };
      getUrlCalls.push(body.source_id ?? '');
      const file = body.source_id === WAVE_NEXT.source_id || body.source_id === FAV_ONLINE.source_id ? '3.mp3' : '2.mp3';
      req.reply(envelope({ url: `${Cypress.config('baseUrl')}/test_audio/${file}`, ttlSec: 600 }));
    }).as('getUrl');

    cy.visit('/', {
      onBeforeLoad(win) {
        installFakeReverb(win);
        win.localStorage.setItem('CapacitorStorage.skyfi.session', JSON.stringify(E2E_SESSION));
      },
    });
    cy.window().then(async (win) => {
      await clearDownloadsDb(win);
      await clearStreamUrlsDb(win);
      await clearLibraryDb(win);
      const now = Date.now();
      // DL_SHORT первый у фолбэка (downloadedFavorites: порядок избранного,
      // при неподнятом избранном — по свежести записи).
      await seedDownloadedTrack(win, DL_LONG, '/test_audio/2.mp3', now - 10_000);
      await seedDownloadedTrack(win, DL_SHORT, '/test_audio/1.mp3', now);
    });
    // Перезагружаемся уже с засеянной базой downloads: бутовый hydrate()
    // поднимет треки до старта плеера. Счётчик избранного сбрасываем,
    // чтобы дождаться запроса именно этого визита, а не первого.
    cy.then(() => {
      favoritesHits = 0;
    });
    cy.visit('/', {
      onBeforeLoad(win) {
        installFakeReverb(win);
        win.localStorage.setItem('CapacitorStorage.skyfi.session', JSON.stringify(E2E_SESSION));
      },
    });
    cy.wait('@getPlayer');
    waitForPlayerBoot();
    cy.window().should((win) => {
      const reverb = (win as unknown as { __fakeReverb: FakeReverbControl }).__fakeReverb;
      expect(reverb.connections(), 'сокет поднялся при буте').to.be.greaterThan(0);
      expect(reverb.activity(), 'pusher принял handshake').to.be.greaterThan(0);
    });
    cy.should(() => {
      expect(favoritesHits, 'избранное второго визита').to.be.greaterThan(0);
    });
  });

  function playOnline(track: TestTrack, source: string, context: TestTrack[]) {
    cy.window().then((win) => {
      const player = (win as unknown as {
        __player: { playSnapshot(t: TestTrack, s: string, o: { contextItems: TestTrack[] }): Promise<void> };
      }).__player;
      return player.playSnapshot(track, source, { contextItems: context });
    });
  }

  it('сценарий 2: скачанный трек играет из локального Blob без get-url', () => {
    playOnline(DL_LONG, 'favorites', [DL_SHORT, DL_LONG]);

    cy.wait('@play');
    cy.window().should((win) => {
      assertSounding(win, outputKey(DL_LONG));
      const srcs = [...win.document.querySelectorAll<HTMLAudioElement>('#skyfi-audio audio')].map((el) => el.src);
      expect(srcs.some((src) => src.startsWith('blob:')), `источник элемента — локальный blob (${srcs.join(' | ')})`).to.eq(true);
      // Сосед по избранному не скачан: предзагрузка ссылки (2 вперёд) его
      // прогревает. Сами скачанные get-url не просят.
      expect(getUrlCalls, 'get-url скачанного короткого').to.not.include(DL_SHORT.source_id);
      expect(getUrlCalls, 'get-url скачанного длинного').to.not.include(DL_LONG.source_id);
      const time = (win as unknown as { __skyfiOutput: { elementTime(): number | null } }).__skyfiOutput.elementTime();
      expect(time ?? 0, 'currentTime локального файла растёт').to.be.greaterThan(0.3);
    });
  });

  it('сценарий 1а: волна → офлайн → скачанное → онлайн: текущий доигрывает, next идёт в полное избранное', () => {
    playOnline(WAVE_TRACK, 'wave', [WAVE_TRACK, WAVE_NEXT]);
    cy.wait('@play');
    cy.wait('@getUrl');
    cy.window().should((win) => assertSounding(win, outputKey(WAVE_TRACK)));

    // Обрыв сокета → грейс 3 с → офлайн. Буфер волны «кончается» у края файла.
    cy.window().then((win) => {
      (win as unknown as { __fakeReverb: FakeReverbControl }).__fakeReverb.block();
    });
    cy.get('.offline-banner', { timeout: OFFLINE_BANNER_MS }).should('contain', 'Офлайн-режим');

    cy.window().then((win) => {
      (win as unknown as { __player: { seek(s: number): void } }).__player.seek(24);
    });

    // Конец нескачанной волны офлайн включает скачанное из downloads-базы.
    cy.window().should((win) => {
      const w = win as unknown as {
        __player: { current: { source_id: string } | null; state: { play_source: string; is_playing: boolean } };
      };
      expect([DL_SHORT.source_id, DL_LONG.source_id], 'фолбэк выбрал скачанный трек').to.include(w.__player.current?.source_id);
      expect(w.__player.state.play_source, 'источник фолбэка — избранное').to.eq('favorites');
      expect(w.__player.state.is_playing, 'играет без сервера').to.eq(true);
    });
    // Фолбэк встаёт на короткий (3.2 с). Пока офлайн, переключаемся на длинный:
    // короткий кончился бы раньше, чем сокет вернётся, и тест уехал бы в волну.
    cy.window().then((win) => {
      const player = (win as unknown as {
        __player: {
          current: { source_id: string } | null;
          playSnapshot(t: TestTrack, s: string, o: { rollSeed: boolean }): Promise<void>;
        };
      }).__player;
      if (player.current?.source_id === DL_LONG.source_id) return;
      return player.playSnapshot(DL_LONG, 'favorites', { rollSeed: false });
    });
    cy.window().should((win) => {
      assertSounding(win, outputKey(DL_LONG));
      const srcs = [...win.document.querySelectorAll<HTMLAudioElement>('#skyfi-audio audio')].map((el) => el.src);
      expect(srcs.some((src) => src.startsWith('blob:')), 'фолбэк играет локальный файл').to.eq(true);
    });

    // Возвращаем сеть: текущий НЕ подменяется серверной волной (баг 36),
    // а контекст пересобирается по полному избранному — next после
    // скачанного ведёт на нескачанный.
    cy.window().then((win) => {
      (win as unknown as { __fakeReverb: FakeReverbControl }).__fakeReverb.release();
    });
    cy.get('.offline-banner', { timeout: OFFLINE_BANNER_MS }).should('not.exist');
    cy.wait('@getPlayer');

    cy.window().should((win) => {
      const w = win as unknown as {
        __player: { current: { source_id: string } | null; state: { play_source: string } };
        __playerDispatcher: { state(): { contextItems: { source_id: string }[] } };
      };
      expect(w.__player.current?.source_id, 'длинный скачанный пережил reconnect').to.eq(DL_LONG.source_id);
      expect(w.__player.state.play_source, 'источник остался локальным').to.eq('favorites');
      const ids = w.__playerDispatcher.state().contextItems.map((item) => item.source_id);
      expect(ids, 'контекст пересобран по полному избранному').to.include(FAV_ONLINE.source_id);
    });

    // Ручной next: если контекст остался бы скачанным подмножеством [DL_SHORT, DL_LONG],
    // следующим была бы DL_SHORT. С полным избранным [DL_SHORT, DL_LONG, FAV_ONLINE]
    // следующий после DL_LONG — нескачанный FAV_ONLINE (баг 36).
    cy.window().then((win) => {
      (win as unknown as { __player: { skipNext(): void } }).__player.skipNext();
    });
    cy.wait('@play').its('request.body').should((body) => {
      expect(body.snapshot.source_id, 'после скачанного играет полное избранное, а не только скачанное').to.eq(FAV_ONLINE.source_id);
    });
    cy.wait('@getUrl');
    cy.window().should((win) => {
      assertSounding(win, outputKey(FAV_ONLINE));
      expect(getUrlCalls, 'скачанные ни разу не просили get-url').to.not.include(DL_SHORT.source_id);
      expect(getUrlCalls, 'скачанные ни разу не просили get-url').to.not.include(DL_LONG.source_id);
    });
  });

  it('сценарий 1б: после возврата онлайн конец скачанного фолбэка возвращает в волну', () => {
    playOnline(WAVE_TRACK, 'wave', [WAVE_TRACK, WAVE_NEXT]);
    cy.wait('@play');
    cy.wait('@getUrl');
    cy.window().should((win) => assertSounding(win, outputKey(WAVE_TRACK)));

    cy.window().then((win) => {
      (win as unknown as { __fakeReverb: FakeReverbControl }).__fakeReverb.block();
    });
    cy.get('.offline-banner', { timeout: OFFLINE_BANNER_MS }).should('contain', 'Офлайн-режим');

    // Конец буфера волны включает случайный скачанный (баг 66). Для быстрого
    // честного ended переключаемся на короткий (3.2 с), если выпал длинный.
    cy.window().then((win) => {
      (win as unknown as { __player: { seek(s: number): void } }).__player.seek(24);
    });
    cy.window().should((win) => {
      const w = win as unknown as { __player: { current: { source_id: string } | null } };
      expect([DL_SHORT.source_id, DL_LONG.source_id], 'фолбэк встал на скачанный').to.include(w.__player.current?.source_id);
    });
    cy.window().then((win) => {
      const player = (win as unknown as {
        __player: {
          current: { source_id: string } | null;
          playSnapshot(t: TestTrack, s: string, o: { rollSeed: boolean }): Promise<void>;
        };
      }).__player;
      if (player.current?.source_id === DL_SHORT.source_id) return;
      return player.playSnapshot(DL_SHORT, 'favorites', { rollSeed: false });
    });
    // Сразу в начало: пока should() ждёт звук, 3.2 с успевают кончиться.
    cy.window().then((win) => {
      (win as unknown as { __player: { seek(s: number): void } }).__player.seek(0);
    });
    cy.window().should((win) => assertSounding(win, outputKey(DL_SHORT)));

    // Возвращаем сеть, пока короткий ещё играет: reconnect не подменяет его волной.
    cy.window().then((win) => {
      (win as unknown as { __player: { seek(s: number): void } }).__player.seek(1);
      (win as unknown as { __fakeReverb: FakeReverbControl }).__fakeReverb.release();
    });
    cy.get('.offline-banner', { timeout: OFFLINE_BANNER_MS }).should('not.exist');
    cy.wait('@getPlayer');
    cy.window().should((win) => {
      const w = win as unknown as { __player: { current: { source_id: string } | null } };
      expect(w.__player.current?.source_id, 'короткий скачанный пережил reconnect').to.eq(DL_SHORT.source_id);
    });

    // Конец короткого скачанного после reconnect → joinWave: сначала GET /wave,
    // затем play WAVE_TRACK из волны.
    cy.wait('@getWave', { timeout: 12_000 });
    cy.wait('@play', { timeout: 12_000 }).its('request.body').should((body) => {
      expect(body.snapshot.source_id, 'после фолбэка возврат в волну, а не в скачанное').to.eq(WAVE_TRACK.source_id);
      expect(body.playback_source).to.eq('wave');
    });
    cy.window().should((win) => {
      const w = win as unknown as { __player: { state: { play_source: string } } };
      expect(w.__player.state.play_source, 'плеер снова в волне').to.eq('wave');
    });
  });

  it('сценарий 1в (баг 65): next в мёртвой зоне до детекта сокета сразу включает скачанное и возвращает в волну', () => {
    playOnline(WAVE_TRACK, 'wave', [WAVE_TRACK, WAVE_NEXT]);
    cy.wait('@play');
    cy.wait('@getUrl');
    cy.window().should((win) => assertSounding(win, outputKey(WAVE_TRACK)));

    // Радио-глушилка: HTTP уже мёртв (рвём один /play следующего трека), а сокет
    // ещё числится онлайн. Одновременно паркуем реконнект фейк-сокета.
    cy.window().then((win) => {
      killNextPlay = true;
      (win as unknown as { __fakeReverb: FakeReverbControl }).__fakeReverb.block();
      (win as unknown as { __player: { skipNext(): void } }).__player.skipNext();
    });
    cy.wait('@play');

    // Без отката на прежнюю волну и без стопа: офлайн-фолбэк в случайный скачанный.
    cy.get('.offline-banner', { timeout: 5_000 }).should('contain', 'Офлайн-режим');
    cy.window().should((win) => {
      const w = win as unknown as {
        __player: { current: { source_id: string } | null; state: { play_source: string; is_playing: boolean } };
      };
      expect([DL_SHORT.source_id, DL_LONG.source_id], 'включился скачанный, а не откат на волну').to.include(
        w.__player.current?.source_id,
      );
      expect(w.__player.state.play_source).to.eq('favorites');
      expect(w.__player.state.is_playing).to.eq(true);
    });

    cy.window().then((win) => {
      const player = (win as unknown as {
        __player: {
          current: { source_id: string } | null;
          playSnapshot(t: TestTrack, s: string, o: { rollSeed: boolean }): Promise<void>;
        };
      }).__player;
      if (player.current?.source_id === DL_SHORT.source_id) return;
      return player.playSnapshot(DL_SHORT, 'favorites', { rollSeed: false });
    });
    cy.window().then((win) => {
      (win as unknown as { __player: { seek(s: number): void } }).__player.seek(0);
    });
    cy.window().should((win) => assertSounding(win, outputKey(DL_SHORT)));

    // Сеть появилась: короткий скачанный доигрывает и возвращает в волну.
    cy.window().then((win) => {
      (win as unknown as { __player: { seek(s: number): void } }).__player.seek(1);
      (win as unknown as { __fakeReverb: FakeReverbControl }).__fakeReverb.release();
    });
    cy.get('.offline-banner', { timeout: OFFLINE_BANNER_MS }).should('not.exist');
    cy.wait('@getPlayer');
    cy.wait('@getWave', { timeout: 12_000 });
    cy.wait('@play', { timeout: 12_000 }).its('request.body').should((body) => {
      expect(body.snapshot.source_id).to.eq(WAVE_TRACK.source_id);
      expect(body.playback_source).to.eq('wave');
    });
  });
});
