import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { bindPlayerDispatcher, createDispatcher } from '@/player/runtime/dispatcher';
import type { PlaybackDriver } from '@/player/drivers/types';
import { usePlayerStore } from '@/stores/player';
import type { TrackSnapshot } from '@/types';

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

function spyDriver() {
  const seek = vi.fn();
  const play = vi.fn();
  const pause = vi.fn();
  const driver: PlaybackDriver = {
    load: vi.fn(),
    play,
    pause,
    seek,
    stop: vi.fn(),
  };
  return { driver, seek, play, pause };
}

describe('runtime/dispatcher: маршрутизация команд стора (7b)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    bindPlayerDispatcher(null);
  });

  it('store.seek: кламп стора + driver.seek дёргается через диспетчер', () => {
    const { driver, seek } = spyDriver();
    bindPlayerDispatcher(createDispatcher({
      core: { isOffline: () => false, isPlayableOffline: () => false, rollId: () => 's' },
      driver,
    }));
    const player = usePlayerStore();
    player.state = { ...player.state, current_snapshot: track, is_playing: true, position_seconds: 30 };

    player.seek(60);
    expect(seek).toHaveBeenCalledWith(60);
    expect(player.state.position_seconds).toBe(60);

    // За длительность (200 с) — кламп стора, ядро видит ту же позицию.
    player.seek(500);
    expect(seek).toHaveBeenLastCalledWith(200);
    expect(player.state.position_seconds).toBe(200);
  });

  it('store.seek без диспетчера: стейт обновляется, драйвер молчит', () => {
    const player = usePlayerStore();
    player.state = { ...player.state, current_snapshot: track, is_playing: true, position_seconds: 30 };
    player.seek(60);
    expect(player.state.position_seconds).toBe(60);
  });

  it('restart решения движка (skipPrevious на позиции): driver.seek(0), позиция 0', async () => {
    const { driver, seek } = spyDriver();
    bindPlayerDispatcher(createDispatcher({
      core: { isOffline: () => false, isPlayableOffline: () => false, rollId: () => 's' },
      driver,
    }));
    const player = usePlayerStore();
    // Позиция за порогом рестарта: skipPrevious решает «трек с начала».
    player.state = { ...player.state, current_snapshot: track, is_playing: true, position_seconds: 90 };

    await player.skipPrevious();
    expect(seek).toHaveBeenCalledWith(0);
    expect(player.state.position_seconds).toBe(0);
    expect(player.state.is_playing).toBe(true);
  });
});
