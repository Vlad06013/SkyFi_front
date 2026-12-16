import { installFakeReverb, stubStartupProbe } from '../../support/player';

/**
 * Переходы по ended решает ядро (8b): очередь из двух треков.
 * Первый трек (1.mp3, ~3.2 с) доигрывает реально до конца → факт ended
 * проходит в ядро → applyNext выбирает первый pending очереди → интент
 * resolve-and-load исполняется стором (playSnapshot → /play → поток).
 * Затем seek на хвост второго трека (2.mp3, ~25 с) → ended → ядро берёт
 * последний pending (3.mp3, ~12.8 с). Ассерты: current ядра, потребление
 * queuePending и факт звука output на каждом шаге.
 */

const TRACK_A = {
  type: 'track' as const,
  source_type: 'skyfi' as const,
  source_id: 'e2e-queue-a',
  title: 'E2E Queue A',
  artists: [{ name: 'E2E' }],
  duration_ms: 3_239,
  cover_url: null,
  album: null,
  stream_url: null,
};
const TRACK_B = {
  ...TRACK_A,
  source_id: 'e2e-queue-b',
  title: 'E2E Queue B',
  duration_ms: 25_025,
};
const TRACK_C = {
  ...TRACK_A,
  source_id: 'e2e-queue-c',
  title: 'E2E Queue C',
  duration_ms: 12_826,
};

const FILES: Record<string, string> = {
  'e2e-queue-a': '1.mp3',
  'e2e-queue-b': '2.mp3',
  'e2e-queue-c': '3.mp3',
};

const SESSION = {
  token: 'e2e-token',
  user: { id: 1, name: 'E2E', email: 'e2e@test.skyfi', avatar_url: null },
};

function queueItem(id: number, position: number, snapshot: typeof TRACK_A, status = 'pending') {
  return { id, player_state_id: 1, added_by_user_id: null, position, status, snapshot };
}

function playerState(over: Record<string, unknown> = {}) {
  return {
    id: 1,
    current_snapshot: TRACK_A,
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

function envelope(data: unknown) {
  return { errors: null, data, pagination: null };
}

describe('плеер: ended → ядро ведёт по очереди из двух треков (8b)', () => {
  let activeUuid = 'unknown-device';
  let version = 1;
  let currentSnapshot = TRACK_A;
  let currentSource = 'favorites';
  let serverQueue = [
    queueItem(11, 1, TRACK_B),
    queueItem(12, 2, TRACK_C),
  ];

  beforeEach(() => {
    cy.clearSkyFiSession();
    activeUuid = 'unknown-device';
    version = 1;
    currentSnapshot = TRACK_A;
    currentSource = 'favorites';
    serverQueue = [queueItem(11, 1, TRACK_B), queueItem(12, 2, TRACK_C)];

    stubStartupProbe();
    cy.intercept({ method: 'GET', url: '**/api/v1/skyfy/**' }, envelope({}));
    cy.intercept({ method: 'POST', url: '**/api/v1/skyfy/**' }, envelope({}));
    cy.intercept('POST', '**/broadcasting/auth', { auth: 'e2e-auth' });

    cy.intercept('GET', '**/yandex-music/auth/device/status', envelope({ status: 'connected', connected: true }));
    cy.intercept('GET', '**/wave/stations', envelope({
      current_id: 'reshuffle',
      reshuffle: { id: 'reshuffle', name: 'Reshuffle', description: null, cover_url: null, background_color: null },
      recommendations: [],
      contexts: [],
    }));
    cy.intercept('GET', '**/friends', envelope({ friends: [], incoming: [], outgoing: [] }));
    cy.intercept('GET', '**/chats', []);

    cy.intercept('GET', '**/player', envelope({ state: playerState(), queue: serverQueue })).as('getPlayer');
    cy.intercept('GET', '**/player/devices', envelope({ devices: [] }));
    cy.intercept('PATCH', '**/player/devices/*/activate', (req) => {
      activeUuid = (req.url.match(/devices\/(.+)\/activate/) ?? [])[1] ?? 'unknown-device';
      version += 1;
      req.reply(envelope({ state: playerState({ active_device_id: activeUuid, version }), queue: serverQueue }));
    }).as('activate');
    cy.intercept('POST', '**/player/play', (req) => {
      const body = req.body as { snapshot?: typeof TRACK_A; playback_source?: string; origin_device_id?: string };
      activeUuid = body.origin_device_id ?? activeUuid;
      const snapshot = body.snapshot ?? TRACK_A;
      // Жизненный цикл очереди (api.md §6): прежний playing_now удаляется,
      // выбранный pending становится playing_now.
      if (body.playback_source === 'queue') {
        serverQueue = serverQueue
          .filter((item) => item.status !== 'playing_now')
          .map((item) => (item.snapshot.source_id === snapshot.source_id ? { ...item, status: 'playing_now' } : item));
      }
      currentSnapshot = snapshot;
      currentSource = body.playback_source ?? 'favorites';
      version += 1;
      req.reply(
        envelope({
          state: playerState({
            current_snapshot: currentSnapshot,
            play_source: currentSource,
            is_playing: true,
            active_device_id: activeUuid,
            version,
          }),
          queue: serverQueue,
        }),
      );
    }).as('play');
    cy.intercept('POST', '**/player/seek', (req) => {
      const body = req.body as { position_seconds?: number };
      version += 1;
      req.reply(
        envelope({
          state: playerState({
            current_snapshot: currentSnapshot,
            play_source: currentSource,
            position_seconds: body.position_seconds ?? 0,
            is_playing: true,
            active_device_id: activeUuid,
            version,
          }),
          queue: serverQueue,
        }),
      );
    }).as('seek');
    cy.intercept('GET', '**/favorites', envelope({ tracks: [], videos: [], albums: [], artists: [], playlists: [] })).as('getFavorites');

    cy.intercept('POST', '**/audio/get-url', (req) => {
      const body = req.body as { source_id?: string };
      const file = FILES[body.source_id ?? ''] ?? '1.mp3';
      req.reply(envelope({ url: `${Cypress.config('baseUrl')}/test_audio/${file}`, ttlSec: 600 }));
    }).as('getUrl');

    cy.visit('/', {
      onBeforeLoad(win) {
        installFakeReverb(win);
        win.localStorage.setItem('CapacitorStorage.skyfi.session', JSON.stringify(SESSION));
      },
    });
    cy.wait('@getPlayer');
  });

  function assertSounding(expectedId: string, checkRms = true) {
    cy.window().should((win) => {
      const w = win as unknown as {
        __player: { current: { source_id: string } | null; audioPlaying: boolean };
        __playerDispatcher?: {
          state(): {
            current: { source_id: string } | null;
            playSource: string;
            queuePending: Array<{ source_id: string }>;
          };
        };
        __skyfiOutput: {
          snapshot(): { sounding: boolean; soundingKey: string | null };
          elementTime(): number | null;
          attachProbe(): boolean;
          rms(): number;
        };
      };
      expect(w.__playerDispatcher?.state().current?.source_id, 'current ядра').to.eq(expectedId);
      expect(w.__player.current?.source_id, 'current стора').to.eq(expectedId);
      expect(w.__player.audioPlaying, 'audioPlaying стора').to.eq(true);
      expect(w.__skyfiOutput.snapshot().sounding, 'output.sounding').to.eq(true);
      expect(w.__skyfiOutput.snapshot().soundingKey, 'output.soundingKey').to.eq(`skyfi:${expectedId}`);
      expect(w.__skyfiOutput.elementTime() ?? 0, 'currentTime элемента').to.be.greaterThan(0.1);
      if (checkRms) {
        // Повторный attachProbe на том же элементе — no-op + resume AudioContext.
        if (w.__skyfiOutput.rms() <= 0.001) w.__skyfiOutput.attachProbe();
        expect(w.__skyfiOutput.rms(), 'rms сигнала').to.be.greaterThan(0.001);
      }
    });
  }

  it('ended первого трека → ядро выбирает второй, ended второго → третий', () => {
    cy.window().then((win) => {
      (win as unknown as { __player: { playSnapshot(s: unknown, src: string): Promise<void> } }).__player.playSnapshot(
        TRACK_A,
        'favorites',
      );
    });
    cy.wait('@play');
    cy.wait('@getUrl');
    assertSounding('e2e-queue-a', false);

    // 1.mp3 (~3.2 с) заканчивается сам: ядро выбирает TRACK_B из очереди.
    cy.wait('@play', { timeout: 12_000 }).its('request.body').should((body) => {
      expect(body.snapshot.source_id).to.eq('e2e-queue-b');
      expect(body.playback_source).to.eq('queue');
    });
    cy.wait('@getUrl');
    assertSounding('e2e-queue-b');
    cy.window().should((win) => {
      const w = win as unknown as {
        __playerDispatcher?: { state(): { playSource: string; queuePending: Array<{ source_id: string }> } };
      };
      expect(w.__playerDispatcher?.state().playSource, 'playSource ядра после входа в очередь').to.eq('queue');
      expect(
        w.__playerDispatcher?.state().queuePending.map((item) => item.source_id),
        'queuePending ядра после потребления первого',
      ).to.deep.eq(['e2e-queue-c']);
    });

    // Перематываем второй трек на хвост 2.mp3 (~25 с) — скоро честный ended.
    cy.window().then((win) => {
      (win as unknown as { __player: { seek(s: number): void } }).__player.seek(24);
    });
    cy.wait('@seek');
    cy.wait('@play', { timeout: 12_000 }).its('request.body').should((body) => {
      expect(body.snapshot.source_id).to.eq('e2e-queue-c');
      expect(body.playback_source).to.eq('queue');
    });
    cy.wait('@getUrl');
    assertSounding('e2e-queue-c');
    cy.window().should((win) => {
      const w = win as unknown as {
        __playerDispatcher?: { state(): { queuePending: Array<{ source_id: string }> } };
      };
      expect(w.__playerDispatcher?.state().queuePending, 'queuePending ядра пуст после второго перехода').to.deep.eq([]);
    });
  });
});
