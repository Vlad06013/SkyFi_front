import { installFakeReverb, stubStartupProbe } from '../../support/player';

/**
 * Baseline видео «снапшот → клип → кадр» (слой 2): реальный код
 * video-driver/hls-driver гоняет реальный прогрессив-файл из docs/player.md
 * (MDN flower.mp4, CORS открыт — проверен 2026-12-13). Мокается только
 * координация с бэком (стейт, команды) и ссылка потока — на живой файл.
 * Видео офлайн не скачиваем, поэтому тестовые ролики — только онлайн.
 */

const VIDEO = {
  type: 'video' as const,
  source_type: 'youtube' as const,
  source_id: 'e2e-video-1',
  title: 'E2E Video 1',
  artists: [{ name: 'E2E' }],
  duration_ms: 30_000,
  cover_url: null,
  watch_url: null,
};
const KEY = 'youtube:e2e-video-1';
// Прогрессив из docs/player.md «Видео для тестов» (проверен, CORS открыт).
const PROGRESSIVE_URL = 'https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.mp4';
const SESSION = {
  token: 'e2e-token',
  user: { id: 1, name: 'E2E', email: 'e2e@test.skyfi', avatar_url: null },
};

/** Серверный стейт плеера: видео выбрано, никто не играет. */
function playerState(over: Record<string, unknown> = {}) {
  return {
    id: 1,
    current_snapshot: VIDEO,
    position_seconds: 0,
    is_playing: false,
    repeat_mode: 'off',
    shuffle_enabled: false,
    version: 1,
    play_source: 'search',
    previous_play_source: 'search',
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

describe('плеер: видео-снапшот → живой прогрессив → кадр и звук (baseline)', () => {
  /** uuid устройства из PATCH activate: без него isActiveDevice глушит движок. */
  let activeUuid = 'unknown-device';

  beforeEach(() => {
    cy.clearSkyFiSession();

    // Catch-all, как в baseline.cy.ts: фейковый токен на живом бэке дал бы
    // 401 и снёс сессию. Конкретные маршруты ниже перекрывают этот.
    stubStartupProbe();
    cy.intercept({ method: 'GET', url: '**/api/v1/skyfy/**' }, envelope({}));
    cy.intercept({ method: 'POST', url: '**/api/v1/skyfy/**' }, envelope({}));
    cy.intercept('POST', '**/broadcasting/auth', { auth: 'e2e-auth' });

    // Бутовые справочники.
    cy.intercept('GET', '**/yandex-music/auth/device/status', envelope({ status: 'connected', connected: true }));
    cy.intercept('GET', '**/wave/stations', envelope({
      current_id: 'reshuffle',
      reshuffle: { id: 'reshuffle', name: 'Reshuffle', description: null, cover_url: null, background_color: null },
      recommendations: [],
      contexts: [],
    }));
    cy.intercept('GET', '**/friends', envelope({ friends: [], incoming: [], outgoing: [] }));
    cy.intercept('GET', '**/chats', []);

    // Координация плеера.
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
    // Полная форма избранного: гидрация присваивает каждую секцию как есть
    // (audio-baseline читал только tracks и потому выживал с {tracks: []}).
    cy.intercept('GET', '**/favorites', envelope({ tracks: [], videos: [], albums: [], artists: [], playlists: [] })).as('getFavorites');

    // Потоки видео: прогрессив на живой файл, hls null — честный путь
    // video-driver → элемент → сеть, без hls.js (он тестируется отдельно).
    cy.intercept('POST', '**/videos/get-url', (req) => {
      req.reply(envelope({ streams: [{ quality: 720, url: PROGRESSIVE_URL }], hls: null, ttl_sec: 600 }));
    }).as('getVideoUrl');

    cy.visit('/', {
      onBeforeLoad(win) {
        installFakeReverb(win);
        win.localStorage.setItem('CapacitorStorage.skyfi.session', JSON.stringify(SESSION));
      },
    });
    cy.wait('@getPlayer');
  });

  it('реальный видео-движок проигрывает живой файл: флаг звучания и кадр', () => {
    cy.window().then((win) => {
      (win as unknown as { __player: { playSnapshot(s: unknown, src: string): Promise<void> } }).__player.playSnapshot(
        VIDEO,
        'search',
      );
    });
    cy.wait('@play');
    cy.wait('@getVideoUrl');

    // Факт звучания: видео-элемент сигналил playing, output свёл ключ снапшота.
    cy.window().should((win) => {
      const w = win as unknown as {
        __player: { audioPlaying: boolean };
        __skyfiOutput: { snapshot(): { sounding: boolean; soundingKey: string | null } };
      };
      expect(w.__player.audioPlaying, 'audioPlaying со стора (видео его метит)').to.eq(true);
      const out = w.__skyfiOutput.snapshot();
      expect(out.sounding, 'output.sounding').to.eq(true);
      expect(out.soundingKey, 'output.soundingKey').to.eq(KEY);
    });

    // Элемент реально играет живой файл: currentTime ползёт, не paused.
    cy.window().should((win) => {
      const video = (win as unknown as { __clipVideo(): HTMLVideoElement | null }).__clipVideo();
      expect(video, 'видео-элемент создан').to.not.be.null;
      expect(video!.paused, 'элемент не на паузе').to.eq(false);
      expect(video!.currentTime, 'currentTime видео').to.be.greaterThan(0.1);
      expect(video!.videoWidth, 'первый кадр получен').to.be.greaterThan(0);
    });
  });
});
