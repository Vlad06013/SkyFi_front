import { describe, expect, it } from 'vitest';
import { buildEngineContext, contextKeyOf, mergeContextPage } from '@/player/core/context';
import { createInitialState } from '@/player/core/player';
import type { AnySnapshot } from '@/types';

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

describe('contextKeyOf', () => {
  it('ключ = источник + ref; null ref кодируется пустой строкой', () => {
    expect(contextKeyOf('favorites', null)).toBe('favorites|');
    expect(contextKeyOf('playlist', 'yandex_music:pl-1')).toBe('playlist|yandex_music:pl-1');
    expect(contextKeyOf('favorites', null)).not.toBe(contextKeyOf('wave', null));
  });
});

describe('buildEngineContext', () => {
  it('проецирует состояние ядра в контекст движка переходов', () => {
    const current = track('cur');
    const queued = track('queued');
    const items = [current, track('next')];
    const state = {
      ...createInitialState(),
      current,
      playSource: 'playlist' as const,
      contextRef: 'yandex_music:pl-1',
      repeatMode: 'all' as const,
      shuffleEnabled: true,
      shuffleSeed: 'seed-9',
      queuePending: [queued],
      contextItems: items,
    };

    expect(buildEngineContext(state)).toEqual({
      current,
      playSource: 'playlist',
      previousSource: null,
      previous: null,
      repeatMode: 'all',
      shuffleEnabled: true,
      seed: 'seed-9',
      queuePending: [queued],
      contextItems: items,
    });
  });
});

describe('mergeContextPage', () => {
  it('догрузка appended в конец, дубли по snapshotKey отброшены', () => {
    const existing = [track('a'), track('b')];
    const page = [track('b'), track('c')];
    expect(mergeContextPage(existing, page).map((item) => item.source_id)).toEqual(['a', 'b', 'c']);
  });

  it('не мутирует исходные массивы', () => {
    const existing = [track('a')];
    const page = [track('b')];
    mergeContextPage(existing, page);
    expect(existing).toHaveLength(1);
    expect(page).toHaveLength(1);
  });
});
