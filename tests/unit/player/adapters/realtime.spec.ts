import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import {
  applyPlayerActiveDevice,
  applyPlayerSocketState,
  handlePlayerQueueUpdated,
  handlePlayerWaveUpdated,
  refreshPlayerQueue,
} from '@/player/adapters/realtime';
import * as queueApi from '@/api/queue';
import * as waveApi from '@/api/wave';
import { usePlayerStore } from '@/player/runtime/store';
import { useToastStore } from '@/stores/toast';
import type { QueueItem, TrackSnapshot } from '@/types';
import type { PlaybackStateUpdatedPayload } from '@/types/realtime';

vi.mock('@/api/queue', () => ({
  fetchQueue: vi.fn(),
  addToQueue: vi.fn(),
  removeFromQueue: vi.fn(),
  movePending: vi.fn(),
}));

const track: TrackSnapshot = {
  type: 'track',
  source_type: 'yandex_music',
  source_id: 't1',
  title: 'трек',
  artists: [{ name: 'артист' }],
  duration_ms: 200_000,
  cover_url: null,
  album: null,
  stream_url: null,
};

const queueItem: QueueItem = {
  id: 7,
  player_state_id: 1,
  added_by_user_id: null,
  position: 1,
  status: 'pending',
  snapshot: track,
};

function socketPayload(over: Record<string, unknown> = {}): PlaybackStateUpdatedPayload {
  const player = usePlayerStore();
  return {
    state: { ...player.state, version: 4, ...over },
    queue: [queueItem],
    origin_device_id: 'other-device',
    command_id: 'cmd-1',
  } as PlaybackStateUpdatedPayload;
}

describe('player/adapters/realtime (8d)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
    vi.mocked(queueApi.fetchQueue).mockResolvedValue([] as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('applyPlayerSocketState: state + queue применяются в стор (пульт — полная подмена по версии)', () => {
    const player = usePlayerStore();
    applyPlayerSocketState(socketPayload({ current_snapshot: track, position_seconds: 15 }));

    expect(player.current?.source_id).toBe('t1');
    expect(player.state.position_seconds).toBe(15);
    expect(player.queue.map((item) => item.id)).toEqual([7]);

    // Устаревшая версия отсекается version-gate.
    applyPlayerSocketState(socketPayload({ version: 3, position_seconds: 99 }));
    expect(player.state.position_seconds).toBe(15);
  });

  it('applyPlayerSocketState без state — no-op', () => {
    const spy = vi.spyOn(usePlayerStore(), 'applySocketState');
    applyPlayerSocketState(null as never);
    expect(spy).not.toHaveBeenCalled();
  });

  it('handlePlayerQueueUpdated: с item — тост «артист · добавлено в очередь» + рефетч, без item — только рефетч', async () => {
    const refresh = vi.spyOn(usePlayerStore(), 'refreshQueue').mockResolvedValue(undefined);

    handlePlayerQueueUpdated({ item: track, origin_device_id: null, command_id: null });
    expect(useToastStore().toast?.who).toBe('артист · добавлено в очередь');
    expect(refresh).toHaveBeenCalledTimes(1);

    useToastStore().hide();
    handlePlayerQueueUpdated({ item: null, origin_device_id: null, command_id: null });
    expect(useToastStore().toast).toBeNull();
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('handlePlayerWaveUpdated: в режиме волны перечитывает окно в контекст', async () => {
    const player = usePlayerStore();
    player.state = { ...player.state, play_source: 'wave' };
    const waveSpy = vi.spyOn(waveApi, 'fetchWaveWindow').mockResolvedValue([{ ...track, played: false }] as never);

    handlePlayerWaveUpdated({ origin_device_id: null, command_id: null });
    await vi.waitFor(() => expect(waveSpy).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(player.previewNext?.source_id ?? player.current?.source_id).toBeDefined());
  });

  it('applyPlayerActiveDevice и refreshPlayerQueue делегируют в стор', async () => {
    const player = usePlayerStore();
    player.state = { ...player.state, active_device_id: 'old', version: 9 };

    applyPlayerActiveDevice('new-uuid');
    expect(player.state.active_device_id).toBe('new-uuid');
    expect(player.state.version).toBe(9);

    const refresh = vi.spyOn(player, 'refreshQueue').mockResolvedValue(undefined);
    refreshPlayerQueue();
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});
