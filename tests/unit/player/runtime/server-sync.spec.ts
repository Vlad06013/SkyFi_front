import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as devicesApi from '@/api/devices';
import * as playerApi from '@/api/player';
import {
  applyCommandState,
  applyServerState,
  applySocketState,
  activateDevice,
  applyActiveDevice,
  getLastPositionPushSeconds,
  initServerSync,
  isServerStateApplied,
  resync,
  resetServerSync,
  type ServerSyncBridge,
} from '@/player/runtime/server-sync';
import {
  clearOfflineSession,
  isOfflinePlayback,
  isOfflineSession,
  shouldResumeWaveAfterCurrent,
} from '@/player/runtime/session';
import { useDevicesStore } from '@/stores/devices';
import { useFavoritesStore } from '@/stores/favorites';
import type { AnySnapshot, PlayerStatePayload, PlayerStateView, QueueItem } from '@/types';

vi.mock('@/api/player', () => ({ fetchPlayerState: vi.fn() }));
vi.mock('@/api/devices', () => ({ activateDevice: vi.fn() }));
vi.mock('@/player/runtime/session', () => ({
  clearOfflineSession: vi.fn(),
  isOfflinePlayback: vi.fn(() => false),
  isOfflineSession: vi.fn(() => false),
  markOfflineSession: vi.fn(),
  shouldResumeWaveAfterCurrent: vi.fn(() => false),
}));
vi.mock('@/stores/devices', () => ({ useDevicesStore: vi.fn() }));
vi.mock('@/stores/favorites', () => ({ useFavoritesStore: vi.fn() }));

const fetchPlayerStateMock = vi.mocked(playerApi.fetchPlayerState);
const activateDeviceApiMock = vi.mocked(devicesApi.activateDevice);
const devicesMock = vi.mocked(useDevicesStore);
const favoritesMock = vi.mocked(useFavoritesStore);
const sessionMock = {
  clearOfflineSession: vi.mocked(clearOfflineSession),
  isOfflinePlayback: vi.mocked(isOfflinePlayback),
  isOfflineSession: vi.mocked(isOfflineSession),
  shouldResumeWaveAfterCurrent: vi.mocked(shouldResumeWaveAfterCurrent),
};

function track(id: string): AnySnapshot {
  return {
    type: 'track',
    source_type: 'yandex_music',
    source_id: id,
    title: `track ${id}`,
    artists: [{ name: 'Artist' }],
    duration_ms: 180_000,
    cover_url: null,
    album: null,
    stream_url: null,
  };
}

interface World {
  state: PlayerStateView;
  queue: QueueItem[];
}

/** Стор-заглушка: живой держатель состояния + шпионы остального. */
function mockBridge(over: Partial<ServerSyncBridge> = {}) {
  const world: World = {
    state: {
      id: 1,
      current_snapshot: null,
      position_seconds: 0,
      is_playing: false,
      repeat_mode: 'off',
      shuffle_enabled: false,
      version: 0,
      play_source: 'favorites',
      previous_play_source: 'favorites',
      previous_play_source_snapshot: null,
      context_ref: null,
      clips_enabled: false,
      shuffle_seed: null,
      active_device_id: null,
      devices: [],
    },
    queue: [],
  };
  const bridge: ServerSyncBridge = {
    getState: () => world.state,
    replaceState: (next) => {
      world.state = next;
    },
    getQueue: () => world.queue,
    setQueue: (items) => {
      world.queue = items;
    },
    setQueueLoaded: vi.fn(),
    setContextItems: vi.fn(),
    isAudioPlaying: () => false,
    isActiveDevice: () => world.state.active_device_id === 'mine',
    canCommand: () => true,
    anchorPosition: vi.fn(),
    writeLocalPosition: vi.fn(),
    applyServerDevices: vi.fn(),
    applyClipsEnabled: vi.fn(),
    syncContextWithSource: vi.fn(),
    toastError: vi.fn(),
    toastUnregistered: vi.fn(),
    withDevice: (run) => run({ origin_device_id: 'mine', command_id: 'c' }),
    ...over,
  };
  initServerSync(bridge);
  return {
    bridge,
    world,
    setState: (patch: Partial<PlayerStateView>) => {
      world.state = { ...world.state, ...patch };
    },
  };
}

function payload(over: Partial<PlayerStateView> = {}, queue: QueueItem[] = []): PlayerStatePayload {
  return {
    state: {
      id: 1,
      current_snapshot: track('srv'),
      position_seconds: 10,
      is_playing: true,
      repeat_mode: 'off',
      shuffle_enabled: false,
      version: 1,
      play_source: 'favorites',
      previous_play_source: 'favorites',
      previous_play_source_snapshot: null,
      context_ref: null,
      clips_enabled: false,
      shuffle_seed: null,
      active_device_id: 'mine',
      devices: [],
      ...over,
    },
    queue,
  };
}

beforeEach(() => {
  resetServerSync();
  vi.clearAllMocks();
  devicesMock.mockReturnValue({ myDeviceUuid: 'mine', applyServerDevices: vi.fn() } as never);
  favoritesMock.mockReturnValue({ tracks: [] } as never);
  sessionMock.isOfflinePlayback.mockReturnValue(false);
  sessionMock.isOfflineSession.mockReturnValue(false);
  sessionMock.shouldResumeWaveAfterCurrent.mockReturnValue(false);
});

describe('applyServerState: version-gate и полная подмена', () => {
  it('первый приходящий стейт встаёт как есть', () => {
    const { world } = mockBridge();
    applyServerState(payload({ version: 5 }));
    expect(world.state.version).toBe(5);
    expect(isServerStateApplied()).toBe(true);
  });

  it('устаревшая версия отсекается; force применяет', () => {
    const { world, setState } = mockBridge();
    applyServerState(payload({ version: 5 }));
    setState({ current_snapshot: track('local'), is_playing: true });
    applyServerState(payload({ version: 4, current_snapshot: track('stale') }));
    expect(world.state.current_snapshot).toEqual(track('local'));
    // force применяет именно переданный стейт (тут — серверный дефолт).
    applyServerState(payload({ version: 4 }), { force: true });
    expect(world.state.current_snapshot).toEqual(track('srv'));
    expect(world.state.version).toBe(4);
  });

  it('полная подмена закрывает офлайн-расхождение и фиксирует позицию', () => {
    mockBridge();
    applyServerState(payload({ position_seconds: 42 }));
    expect(sessionMock.clearOfflineSession).toHaveBeenCalled();
    expect(getLastPositionPushSeconds()).toBe(42);
  });
});

describe('applySocketState: слияние по владению', () => {
  it('активное + совпавший транспорт + своя позиция — слияние (локальный трек цел)', () => {
    const { world, setState } = mockBridge();
    applyServerState(payload({ version: 1, current_snapshot: track('a') }));
    setState({ current_snapshot: track('a'), is_playing: true, position_seconds: 33 });
    applySocketState(payload({ version: 2, position_seconds: 33, current_snapshot: track('a') }));
    // Координация с сервера, транспорт локальный.
    expect(world.state.version).toBe(2);
    expect(world.state.current_snapshot).toEqual(track('a'));
    expect(world.state.is_playing).toBe(true);
  });

  it('активное + чужая позиция (пульт seek’нул) — полная подмена', () => {
    const { world, setState } = mockBridge();
    applyServerState(payload({ version: 1, current_snapshot: track('a') }));
    setState({ current_snapshot: track('a'), is_playing: true, position_seconds: 10 });
    applySocketState(payload({ version: 2, position_seconds: 120, current_snapshot: track('a') }));
    expect(world.state.position_seconds).toBe(120);
  });

  it('пульт (не активное устройство) — полная подмена', () => {
    const { world } = mockBridge();
    applyServerState(payload({ version: 1, active_device_id: 'other' }));
    applySocketState(payload({ version: 2, active_device_id: 'other', current_snapshot: track('remote') }));
    expect(world.state.current_snapshot).toEqual(track('remote'));
  });

  it('транспорт не совпал — полная подмена без проверки позиции', () => {
    const { world, setState } = mockBridge();
    applyServerState(payload({ version: 1, current_snapshot: track('a') }));
    setState({ current_snapshot: track('a'), is_playing: true });
    applySocketState(payload({ version: 2, current_snapshot: track('b'), is_playing: false }));
    expect(world.state.current_snapshot).toEqual(track('b'));
    expect(world.state.is_playing).toBe(false);
  });

  it('офлайн-сессия: broadcast с волновым треком сливается, подмены и сброса сессии нет (баг 78)', () => {
    const { world, setState } = mockBridge();
    applyServerState(payload({ version: 1, play_source: 'wave', current_snapshot: track('wave') }));
    setState({ current_snapshot: track('local'), play_source: 'favorites', is_playing: true, position_seconds: 30 });
    sessionMock.clearOfflineSession.mockClear();
    sessionMock.isOfflineSession.mockReturnValue(true);
    // Сервер всё ещё на волне: тот же волновой трек, но autopause по потере
    // presence — is_playing=false, версия выросла. В микро-онлайн это раньше
    // давало полную подмену + clearOfflineSession → протекание волны в офлайн.
    applySocketState(
      payload({ version: 2, play_source: 'wave', current_snapshot: track('wave'), is_playing: false, position_seconds: 5 }),
    );
    expect(world.state.current_snapshot).toEqual(track('local'));
    expect(world.state.is_playing).toBe(true);
    expect(world.state.play_source).toBe('favorites');
    expect(world.state.version).toBe(2);
    expect(sessionMock.clearOfflineSession).not.toHaveBeenCalled();
  });
});

describe('applyCommandState', () => {
  it('активное устройство — слияние; пульт — подмена', () => {
    const { world, setState } = mockBridge();
    applyServerState(payload({ version: 1, current_snapshot: track('a') }));
    setState({ current_snapshot: track('a'), is_playing: true });
    applyCommandState(payload({ version: 2, current_snapshot: track('a') }));
    expect(world.state.is_playing).toBe(true);
    expect(world.state.version).toBe(2);
  });
});

describe('resync: reconnect', () => {
  it('активное устройство — слияние: локальный транспорт не тронут', async () => {
    const { world, setState } = mockBridge();
    applyServerState(payload({ version: 1, current_snapshot: track('a') }));
    setState({ current_snapshot: track('a'), is_playing: true, position_seconds: 55 });
    fetchPlayerStateMock.mockResolvedValue(payload({ version: 9, position_seconds: 20 }));
    await resync();
    expect(world.state.version).toBe(9);
    expect(world.state.is_playing).toBe(true);
    expect(world.state.current_snapshot).toEqual(track('a'));
  });

  it('пульт — полная подмена зеркала', async () => {
    const { world } = mockBridge();
    applyServerState(payload({ version: 1, active_device_id: 'other' }));
    fetchPlayerStateMock.mockResolvedValue(payload({ version: 9, active_device_id: 'other', current_snapshot: track('remote') }));
    await resync();
    expect(world.state.current_snapshot).toEqual(track('remote'));
  });

  it('офлайн — resync не идёт на сервер', async () => {
    mockBridge();
    sessionMock.isOfflinePlayback.mockReturnValue(true);
    await resync();
    expect(fetchPlayerStateMock).not.toHaveBeenCalled();
  });

  it('реконнект с флагом возврата: контекст пересобирается по полному избранному (баг 36)', async () => {
    const full = [track('f1'), track('f2')];
    favoritesMock.mockReturnValue({ tracks: full } as never);
    sessionMock.shouldResumeWaveAfterCurrent.mockReturnValue(true);
    const { bridge, world, setState } = mockBridge();
    applyServerState(payload({ version: 1, play_source: 'favorites', active_device_id: 'mine' }));
    setState({ play_source: 'favorites' });
    void world;
    fetchPlayerStateMock.mockResolvedValue(payload({ version: 9, active_device_id: 'mine' }));
    await resync();
    expect(bridge.setContextItems).toHaveBeenCalledWith(full);
  });
});

describe('activateDevice', () => {
  it('успех: само-реактивация посреди звука — слияние (транспорт локальный)', async () => {
    const world = mockBridge({ isAudioPlaying: () => true });
    applyServerState(payload({ version: 1 }));
    world.setState({ current_snapshot: track('a'), is_playing: true });
    activateDeviceApiMock.mockResolvedValue(payload({ version: 2 }));
    const ok = await activateDevice('mine');
    expect(ok).toBe(true);
    expect(world.world.state.active_device_id).toBe('mine');
    expect(world.world.state.version).toBe(2);
    expect(world.world.state.is_playing).toBe(true);
    expect(world.world.state.current_snapshot).toEqual(track('a'));
  });

  it('успех без звука на этом устройстве: полная подмена ответом сервера', async () => {
    const world = mockBridge();
    applyServerState(payload({ version: 1 }));
    activateDeviceApiMock.mockResolvedValue(payload({ version: 2, current_snapshot: track('srv') }));
    const ok = await activateDevice('mine');
    expect(ok).toBe(true);
    expect(world.world.state.current_snapshot).toEqual(track('srv'));
  });

  it('не зарегистрировано устройство: активный id откатывается', async () => {
    const world = mockBridge({ withDevice: () => Promise.resolve(null) });
    applyServerState(payload({ version: 1, active_device_id: null }));
    const ok = await activateDevice('mine');
    expect(ok).toBe(false);
    expect(world.world.state.active_device_id).toBeNull();
  });

  it('сокет смены активного устройства патчит стейт без версии', () => {
    const world = mockBridge();
    applyServerState(payload({ version: 7 }));
    applyActiveDevice('other');
    expect(world.world.state.active_device_id).toBe('other');
    expect(world.world.state.version).toBe(7);
  });
});
