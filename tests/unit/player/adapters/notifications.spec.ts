import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import type { Router } from 'vue-router';
import { openPlayerQueueTarget } from '@/player/adapters/notifications';
import { ackQueueReveal, queueRevealPending } from '@/lib/player-reveal';
import { usePlayerStore } from '@/player/runtime/store';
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

function routerAt(path: string) {
  const push = vi.fn();
  const router = {
    push,
    currentRoute: { value: { fullPath: path, path } },
  } as unknown as Router;
  return { router, push };
}

describe('player/adapters/notifications (8d)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    ackQueueReveal();
  });

  it('тап по очереди без текущего трека: просит открыть очередь и ведёт на главную', () => {
    const { router, push } = routerAt('/settings');
    openPlayerQueueTarget(router);
    expect(queueRevealPending()).toBe(true);
    expect(push).toHaveBeenCalledWith('/home');
  });

  it('тап по очереди на уже открытой главной без трека: повторный push не делается', () => {
    const { router, push } = routerAt('/home');
    openPlayerQueueTarget(router);
    expect(queueRevealPending()).toBe(true);
    expect(push).not.toHaveBeenCalled();
  });

  it('тап по очереди при выбранном треке: открывает слой очереди поверх текущей страницы', () => {
    usePlayerStore().state.current_snapshot = track;
    const { router, push } = routerAt('/search');
    openPlayerQueueTarget(router);
    expect(queueRevealPending()).toBe(true);
    expect(push).not.toHaveBeenCalled();
  });
});
