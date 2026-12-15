import {
  E2E_SESSION,
  assertSounding,
  envelope,
  installFakeReverb,
  makeTrack,
  outputKey,
  waitForPlayerBoot,
  type FakeReverbControl,
  type TestTrack,
} from '../../support/player';

/**
 * Сценарии 3–4 из docs/player-verify.md.
 * Три реальных файла (длительности — test-audio-durations.cy.ts):
 * 1.mp3 = 3.239 с, 2.mp3 = 25.025 с, 3.mp3 = 12.826 с.
 * Контекст — плейлист, чтобы «next у края» уходил в избранное,
 * а не зацикливался по тому же списку.
 */

const T1 = makeTrack('e2e-tr-1', 3_239, 'Track One');
const T2 = makeTrack('e2e-tr-2', 25_025, 'Track Two');
const T3 = makeTrack('e2e-tr-3', 12_826, 'Track Three');
const EDGE = makeTrack('e2e-tr-edge', 25_025, 'Edge Favorite');
const PLAYLIST_REF = 'skyfi:e2e-pl';
const CONTEXT = [T1, T2, T3];

const FILE_BY_ID: Record<string, string> = {
  [T1.source_id]: '1.mp3',
  [T2.source_id]: '2.mp3',
  [T3.source_id]: '3.mp3',
  [EDGE.source_id]: '2.mp3',
};

interface PlayerHandle {
  current: { source_id: string } | null;
  play_source: string;
  state: { repeat_mode: string; is_playing: boolean; position_seconds: number };
  audioPlaying: boolean;
  playSnapshot(
    track: TestTrack,
    source: string,
    opts: { contextItems?: TestTrack[]; contextRef?: string; rollSeed?: boolean },
  ): Promise<void>;
  skipNext(): void;
  skipPrevious(): Promise<void>;
  seek(seconds: number): void;
  toggleRepeat(): Promise<void>;
}

function playerOf(win: Window): PlayerHandle {
  return (win as unknown as { __player: PlayerHandle }).__player;
}

function elementTime(win: Window): number {
  const time = (win as unknown as { __skyfiOutput: { elementTime(): number | null } }).__skyfiOutput.elementTime();
  return time ?? 0;
}

function audioSrcs(win: Window): string[] {
  return [...win.document.querySelectorAll<HTMLAudioElement>('#skyfi-audio audio')].map((el) => el.src);
}

describe('плеер: переходы по реальным файлам', () => {
  let activeUuid = 'unknown-device';
  let serverVersion = 1;
  let serverCurrent: TestTrack = T1;
  let serverSource = 'single';
  let serverContextRef: string | null = null;
  let serverRepeat = 'off';
  let serverPlaying = false;
  let serverPosition = 0;

  function playerState() {
    return {
      id: 1,
      current_snapshot: serverCurrent,
      position_seconds: serverPosition,
      is_playing: serverPlaying,
      repeat_mode: serverRepeat,
      shuffle_enabled: false,
      version: serverVersion,
      play_source: serverSource,
      previous_play_source: 'single',
      previous_play_source_snapshot: null,
      context_ref: serverContextRef,
      clips_enabled: false,
      shuffle_seed: null,
      active_device_id: activeUuid || null,
      devices: [],
    };
  }

  function replyState() {
    return envelope({ state: playerState(), queue: [] });
  }

  beforeEach(() => {
    activeUuid = 'unknown-device';
    serverVersion = 1;
    serverCurrent = T1;
    serverSource = 'single';
    serverContextRef = null;
    serverRepeat = 'off';
    serverPlaying = false;
    serverPosition = 0;

    cy.intercept({ method: 'GET', url: '**/api/v1/skyfy/**' }, envelope({}));
    cy.intercept({ method: 'POST', url: '**/api/v1/skyfy/**' }, envelope({}));
    cy.intercept({ method: 'PATCH', url: '**/api/v1/skyfy/**' }, envelope({}));
    cy.intercept('POST', '**/broadcasting/auth', { auth: 'e2e-auth' });

    cy.intercept('GET', '**/yandex-music/auth/device/status', envelope({ status: 'connected', connected: true }));
    cy.intercept('GET', '**/wave/stations', envelope({
      current_id: 'rec:a',
      reshuffle: { id: 'diversity:reshuffle', name: 'Встряхнуть', description: null, cover_url: null, background_color: null },
      recommendations: [{ id: 'rec:a', name: 'Первая', description: null, cover_url: null, background_color: null }],
      contexts: [],
    }));
    cy.intercept('GET', '**/wave', envelope([]));
    cy.intercept('GET', '**/friends', envelope({ friends: [], incoming: [], outgoing: [] }));
    cy.intercept('GET', '**/chats', []);
    cy.intercept('GET', '**/favorites', envelope({
      tracks: [EDGE],
      videos: [],
      albums: [],
      artists: [],
      playlists: [],
    }));

    // Резолв контекста плейлиста (POST /details). Пустой catch-all стирал
    // список после /play, и next падал в избранное с первого трека.
    cy.intercept('POST', '**/details', envelope({
      entity: { type: 'playlist', source_type: 'skyfi', source_id: 'e2e-pl', title: 'E2E', cover_url: null },
      tracks: { items: CONTEXT, has_more: false, total: CONTEXT.length },
      albums: { items: [], has_more: false, total: 0 },
    }));

    cy.intercept('GET', '**/player', () => replyState()).as('getPlayer');
    cy.intercept('GET', '**/player/queue', []);
    cy.intercept('PATCH', '**/player/devices/*/activate', (req) => {
      activeUuid = (req.url.match(/devices\/(.+)\/activate/) ?? [])[1] ?? 'unknown-device';
      serverVersion += 1;
      req.reply(replyState());
    }).as('activate');
    cy.intercept('POST', '**/player/play', (req) => {
      const body = req.body as { snapshot?: TestTrack; playback_source?: string; context_ref?: string | null };
      serverCurrent = body.snapshot ?? T1;
      serverSource = body.playback_source ?? 'single';
      if ('context_ref' in (req.body as object)) serverContextRef = body.context_ref ?? null;
      serverPlaying = true;
      serverPosition = 0;
      serverVersion += 1;
      req.reply(replyState());
    }).as('play');
    cy.intercept('POST', '**/player/seek', (req) => {
      const body = req.body as { position_seconds?: number };
      serverPosition = body.position_seconds ?? serverPosition;
      serverVersion += 1;
      req.reply(replyState());
    }).as('seek');
    cy.intercept('PATCH', '**/player/options', (req) => {
      const body = req.body as { options?: { repeat_mode?: string } };
      const repeat = body.options?.repeat_mode;
      if (repeat === 'off' || repeat === 'all' || repeat === 'one') serverRepeat = repeat;
      serverVersion += 1;
      req.reply(replyState());
    }).as('options');
    cy.intercept('POST', '**/audio/get-url', (req) => {
      const body = req.body as { source_id?: string };
      const file = FILE_BY_ID[body.source_id ?? ''] ?? '2.mp3';
      req.reply(envelope({ url: `${Cypress.config('baseUrl')}/test_audio/${file}`, ttlSec: 600 }));
    }).as('getUrl');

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
      expect(reverb.activity(), 'pusher принял handshake').to.be.greaterThan(0);
    });
  });

  function playInContext(track: TestTrack) {
    cy.window().then((win) => {
      return playerOf(win).playSnapshot(track, 'playlist', {
        contextItems: CONTEXT,
        contextRef: PLAYLIST_REF,
        rollSeed: false,
      });
    });
  }

  function skip(direction: 'next' | 'prev') {
    cy.window().then((win) => {
      const player = playerOf(win);
      if (direction === 'next') player.skipNext();
      else return player.skipPrevious();
    });
  }

  it('сценарий 3: next внутри списка и у края уходит в избранное, а не на первый трек', () => {
    playInContext(T1);
    cy.wait('@activate');
    cy.wait('@play');
    cy.wait('@getUrl');
    cy.window().should((win) => assertSounding(win, outputKey(T1)));

    skip('next');
    cy.wait('@play').its('request.body').should((body) => {
      expect(body.snapshot.source_id, 'next на второй трек').to.eq(T2.source_id);
      expect(body.playback_source).to.eq('playlist');
    });
    cy.window().should((win) => assertSounding(win, outputKey(T2)));

    skip('next');
    cy.wait('@play').its('request.body').should((body) => {
      expect(body.snapshot.source_id, 'next на край списка').to.eq(T3.source_id);
    });
    cy.window().should((win) => assertSounding(win, outputKey(T3)));

    skip('next');
    cy.wait('@play').its('request.body').should((body) => {
      expect(body.snapshot.source_id, 'за краем — избранное, не первый трек списка').to.eq(EDGE.source_id);
      expect(body.playback_source).to.eq('favorites');
    });
    cy.window().should((win) => assertSounding(win, outputKey(EDGE)));
  });

  it('сценарий 3: prev дальше 3 с рестартит трек, у начала — переходит назад', () => {
    playInContext(T2);
    cy.wait('@activate');
    cy.wait('@play');
    cy.window().should((win) => assertSounding(win, outputKey(T2)));

    cy.window().then((win) => playerOf(win).seek(5));
    cy.window().should((win) => {
      expect(elementTime(win), 'seek(5) доехал до элемента').to.be.greaterThan(4.5);
    });
    skip('prev');
    cy.window().should((win) => {
      expect(playerOf(win).current?.source_id, 'дальше 3 с — тот же трек').to.eq(T2.source_id);
      expect(elementTime(win), 'рестарт с начала, а не смена трека').to.be.lessThan(1.5);
    });
    cy.window().should((win) => assertSounding(win, outputKey(T2)));

    cy.window().then((win) => playerOf(win).seek(1));
    cy.window().should((win) => {
      const time = elementTime(win);
      expect(time, 'позиция у начала, ниже порога рестарта').to.be.greaterThan(0.6);
      expect(time).to.be.lessThan(2.5);
    });
    skip('prev');
    cy.wait('@play').its('request.body').should((body) => {
      expect(body.snapshot.source_id, 'у начала prev берёт предыдущий трек').to.eq(T1.source_id);
    });
    cy.window().should((win) => assertSounding(win, outputKey(T1)));
  });

  it('сценарий 3: repeat=one держит трек, когда файл реально кончается', () => {
    cy.window().then((win) => playerOf(win).toggleRepeat());
    cy.wait('@options').its('request.body.options.repeat_mode').should('eq', 'all');
    cy.window().then((win) => playerOf(win).toggleRepeat());
    cy.wait('@options').its('request.body.options.repeat_mode').should('eq', 'one');
    cy.window().should((win) => {
      expect(playerOf(win).state.repeat_mode, 'стор в repeat=one').to.eq('one');
    });

    playInContext(T1);
    cy.wait('@activate');
    cy.wait('@play');
    cy.window().should((win) => {
      assertSounding(win, outputKey(T1));
      expect(elementTime(win)).to.be.greaterThan(0.2);
    });
    // 1.mp3 = 3.2 с. Четыре секунды звука — уже за концом файла: без
    // repeat=one играл бы T2, с ним — снова T1 с начала.
    cy.wait(4_000);
    cy.window().should((win) => {
      expect(playerOf(win).current?.source_id, 'автопереход не сменил трек').to.eq(T1.source_id);
      expect(playerOf(win).audioPlaying, 'после рестарта снова играет').to.eq(true);
      expect(elementTime(win), 'позиция после рестарта, не хвост файла').to.be.lessThan(3);
      assertSounding(win, outputKey(T1));
    });
  });

  it('сценарий 3: 1.mp3 доигрывает сам и включает следующий трек, без seek', () => {
    playInContext(T1);
    cy.wait('@activate');
    cy.wait('@play');
    cy.window().should((win) => assertSounding(win, outputKey(T1)));

    cy.wait('@play', { timeout: 10_000 }).its('request.body').should((body) => {
      expect(body.snapshot.source_id, 'ended сам перешёл на следующий').to.eq(T2.source_id);
      expect(body.playback_source).to.eq('playlist');
    });
    cy.window().should((win) => {
      assertSounding(win, outputKey(T2));
      expect(elementTime(win), 'следующий трек начался с нуля').to.be.lessThan(3);
      const srcs = audioSrcs(win);
      expect(srcs.some((src) => src.includes('/test_audio/2.mp3')), `играет 2.mp3 (${srcs.join(' | ')})`).to.eq(true);
    });
  });

  it('сценарий 4: два быстрых next подряд — картинка и звук на последнем треке', () => {
    playInContext(T1);
    cy.wait('@activate');
    cy.wait('@play');
    cy.window().should((win) => assertSounding(win, outputKey(T1)));

    cy.window().then((win) => {
      const player = playerOf(win);
      player.skipNext();
      player.skipNext();
    });

    cy.window().should((win) => {
      const player = playerOf(win);
      expect(player.current?.source_id, 'UI на последнем выбранном').to.eq(T3.source_id);
      assertSounding(win, outputKey(T3));
      const srcs = audioSrcs(win);
      expect(srcs.some((src) => src.includes('/test_audio/3.mp3')), `элемент играет 3.mp3 (${srcs.join(' | ')})`).to.eq(true);
      expect(srcs.some((src) => src.includes('/test_audio/1.mp3')), 'первый файл уже не источник').to.eq(false);
      expect(elementTime(win), 'последний трек начат заново').to.be.lessThan(4);
    });
  });
});
