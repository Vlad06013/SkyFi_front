import { vi } from 'vitest';
import type { PlaybackDriver } from '@/player/drivers/types';
import { bindPlayerDispatcher, createDispatcher, type PlayerDispatcher } from '@/player/runtime/dispatcher';
import { isOfflinePlayback, isOfflinePlayable } from '@/player/runtime/session';
import { usePlayerStore } from '@/player/runtime/store';
import type { PlayerStateView } from '@/types';

/** Шпион драйвера вывода: записывает приказы ядра, не трогая DOM. */
export function createSpyDriver() {
  const driver: PlaybackDriver = {
    load: vi.fn(),
    play: vi.fn(),
    pause: vi.fn(),
    seek: vi.fn(),
    stop: vi.fn(),
  };
  return driver;
}

/**
 * Боевой вайринг «команда стора → ядро → драйвер/координатор» (как
 * initPlayer в main.ts) с фейковым драйвером. Обязателен тестам, которые
 * вызывают переходы/транспорт стора: без диспетчера команды ядра не
 * исполняются (прежние фолбэки без ядра удалены в 9a).
 */
export function bindTestPlayerDispatcher(driver: PlaybackDriver = createSpyDriver()): PlayerDispatcher {
  const player = usePlayerStore();
  const dispatcher = createDispatcher({
    core: {
      isOffline: () => isOfflinePlayback(),
      isPlayableOffline: (snapshot) => isOfflinePlayable(snapshot),
      rollId: () => crypto.randomUUID(),
    },
    driver,
    onCommand: (command) => {
      if (command.type === 'track-ended') player.handleTrackEnded();
    },
    onPlayIntent: (snapshot, source, position) => {
      void player.playSnapshot(snapshot, source, { rollSeed: false, position });
    },
    onLoadContext: (source, contextRef, reason) => {
      void player.handleLoadContext(source, contextRef, reason);
    },
  });
  bindPlayerDispatcher(dispatcher);
  return dispatcher;
}

/**
 * Полная подмена стейта через боевой applyServerState: в отличие от
 * прямого присваивания player.state, синхронизирует и зеркало ядра (7e).
 */
export function applyTestPlayerState(patch: Partial<PlayerStateView>): void {
  const player = usePlayerStore();
  player.applyServerState({ state: { ...player.state, ...patch }, queue: player.queue } as never, { force: true });
}
