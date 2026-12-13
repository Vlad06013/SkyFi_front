import { describe, expect, it } from 'vitest';
import { dropFromQueue, pendingSnapshots, sameQueue, snapshotId, sortQueue } from '@/player/core/queue';
import type { QueueItem } from '@/types';
import type { AnySnapshot } from '@/types';

function snapshot(id: string): AnySnapshot {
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

function item(id: number, position: number, status: QueueItem['status'], snap: AnySnapshot | null = snapshot(`q${id}`)): QueueItem {
  return { id, player_state_id: 1, added_by_user_id: null, position, status, snapshot: snap };
}

describe('sortQueue', () => {
  it('сортирует копию по position, исходный массив не трогает', () => {
    const items = [item(3, 30, 'pending'), item(1, 10, 'played'), item(2, 20, 'pending')];
    const sorted = sortQueue(items);
    expect(sorted.map((entry) => entry.id)).toEqual([1, 2, 3]);
    expect(items.map((entry) => entry.id)).toEqual([3, 1, 2]);
  });
});

describe('sameQueue', () => {
  it('совпадение по содержимому, а не по идентичности объектов', () => {
    const a = [item(1, 10, 'pending'), item(2, 20, 'pending')];
    const b = [item(1, 10, 'pending'), item(2, 20, 'pending')];
    expect(sameQueue(a, b)).toBe(true);
  });

  it('различает статус, позицию и длину', () => {
    const a = [item(1, 10, 'pending')];
    expect(sameQueue(a, [item(1, 10, 'played')])).toBe(false);
    expect(sameQueue(a, [item(1, 11, 'pending')])).toBe(false);
    expect(sameQueue(a, [item(1, 10, 'pending'), item(2, 20, 'pending')])).toBe(false);
  });
});

describe('pendingSnapshots', () => {
  it('отдаёт только pending с живым снапшотом, в порядке следования', () => {
    const items = [item(1, 10, 'played'), item(2, 20, 'pending'), item(3, 30, 'pending', null), item(4, 40, 'playing_now')];
    expect(pendingSnapshots(items).map((snap) => snap.source_id)).toEqual(['q2']);
  });
});

describe('dropFromQueue', () => {
  it('убирает элемент по source_id снапшота', () => {
    const items = [item(1, 10, 'pending'), item(2, 20, 'pending')];
    expect(dropFromQueue(items, 'q1').map((entry) => entry.id)).toEqual([2]);
  });

  it('source_id null — список без изменений', () => {
    const items = [item(1, 10, 'pending')];
    expect(dropFromQueue(items, null)).toBe(items);
  });
});

describe('snapshotId', () => {
  it('отдаёт source_id снапшота; null — для пустого', () => {
    expect(snapshotId(snapshot('x'))).toBe('x');
    expect(snapshotId(null)).toBeNull();
    expect(snapshotId(undefined)).toBeNull();
  });
});
