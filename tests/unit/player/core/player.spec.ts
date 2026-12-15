import { describe, expect, it } from 'vitest';
import { applyCommand, createInitialState } from '@/player/core/player';
import { orderedContext, snapshotKey } from '@/player/core/transitions';
import type { CoreDeps, CorePlaybackState } from '@/player/core/types';
import type { AnySnapshot } from '@/types';

function track(title: string, durationMs = 180_000): AnySnapshot {
  return {
    type: 'track',
    source_type: 'yandex_music',
    source_id: `ym-${title}`,
    title,
    artists: [{ name: 'Artist' }],
    duration_ms: durationMs,
    cover_url: null,
    album: null,
    stream_url: null,
  };
}

/** Депы по умолчанию: онлайн, офлайн не играбельно, сиды из счётчика. */
function deps(overrides: Partial<CoreDeps> = {}): CoreDeps {
  let counter = 0;
  return {
    isOffline: () => false,
    isPlayableOffline: () => false,
    rollId: () => `rolled-${++counter}`,
    ...overrides,
  };
}

/** Состояние «играет трек A» через команду play. */
function playingState(overrides: Partial<CorePlaybackState> = {}): CorePlaybackState {
  return {
    ...createInitialState(),
    current: track('A'),
    playSource: 'favorites',
    wantPlaying: true,
    positionSeconds: 12,
    contextItems: [track('A'), track('B'), track('C')],
    ...overrides,
  };
}

const A = track('A');
const B = track('B');
const C = track('C');

describe('applyCommand: play', () => {
  it('устанавливает снапшот, транспорт и просит загрузку источника', () => {
    const state = createInitialState();
    const result = applyCommand(state, { type: 'play', snapshot: A, source: 'favorites' }, deps());

    expect(result.state.current).toBe(A);
    expect(result.state.wantPlaying).toBe(true);
    expect(result.state.positionSeconds).toBe(0);
    expect(result.effects).toEqual([{ type: 'resolve-and-load', snapshot: A, source: 'favorites', position: 0 }]);
    expect(result.events).toContainEqual({ type: 'snapshot-changed', snapshot: A });
    expect(result.events).toContainEqual({ type: 'want-playing-changed', wantPlaying: true });
    // Позиция была 0 и осталась 0 — дифф-события position-changed нет.
    expect(result.events).not.toContainEqual({ type: 'position-changed', positionSeconds: 0 });
  });

  it('исходное состояние не мутирует', () => {
    const state = createInitialState();
    applyCommand(state, { type: 'play', snapshot: A, source: 'favorites' }, deps());
    expect(state.current).toBeNull();
    expect(state.wantPlaying).toBe(false);
  });

  it('пользовательский тап роллит сид shuffle, переход движка — нет', () => {
    const rolled = applyCommand(createInitialState(), { type: 'play', snapshot: A, source: 'favorites' }, deps());
    expect(rolled.state.shuffleSeed).toBe('rolled-1');

    const engine = applyCommand(
      rolled.state,
      { type: 'play', snapshot: B, source: 'favorites', rollSeed: false },
      deps(),
    );
    expect(engine.state.shuffleSeed).toBe('rolled-1');
  });

  it('тап из списка заменяет contextItems', () => {
    const state = playingState();
    const result = applyCommand(
      state,
      { type: 'play', snapshot: C, source: 'search', contextItems: [C] },
      deps(),
    );
    expect(result.state.contextItems).toEqual([C]);
  });

  it('context_ref: search/playlist без явного сохраняют текущий, single — null', () => {
    const withRef = playingState({ contextRef: 'query|rock' });
    const kept = applyCommand(withRef, { type: 'play', snapshot: B, source: 'search' }, deps());
    expect(kept.state.contextRef).toBe('query|rock');

    const cleared = applyCommand(withRef, { type: 'play', snapshot: B, source: 'single' }, deps());
    expect(cleared.state.contextRef).toBeNull();
  });

  it('выбор из очереди выпадает из pending', () => {
    const state = playingState({ queuePending: [B, C] });
    const result = applyCommand(state, { type: 'play', snapshot: B, source: 'queue' }, deps());
    expect(result.state.queuePending).toEqual([C]);
  });
});

describe('applyCommand: транспорт', () => {
  it('pause/resume: эффекты драйверу и событие только при смене', () => {
    const state = playingState();
    const paused = applyCommand(state, { type: 'pause' }, deps());
    expect(paused.state.wantPlaying).toBe(false);
    expect(paused.effects).toEqual([{ type: 'driver-pause' }]);
    expect(paused.events).toContainEqual({ type: 'want-playing-changed', wantPlaying: false });

    const again = applyCommand(paused.state, { type: 'pause' }, deps());
    expect(again.events).toEqual([]);
  });

  it('toggle переключает транспорт', () => {
    const state = playingState();
    const paused = applyCommand(state, { type: 'toggle' }, deps());
    expect(paused.state.wantPlaying).toBe(false);
    const resumed = applyCommand(paused.state, { type: 'toggle' }, deps());
    expect(resumed.state.wantPlaying).toBe(true);
    expect(resumed.effects).toEqual([{ type: 'driver-play' }]);
  });

  it('restart: позиция 0, seek + play на драйвер, транспорт продолжается', () => {
    const result = applyCommand(playingState({ positionSeconds: 40 }), { type: 'restart' }, deps());
    expect(result.state.positionSeconds).toBe(0);
    expect(result.state.wantPlaying).toBe(true);
    expect(result.effects).toEqual([{ type: 'driver-seek', seconds: 0 }, { type: 'driver-play' }]);
  });

  it('seek клампится в [0, длительность] по снапшоту', () => {
    const state = playingState(); // A длится 180 с
    expect(applyCommand(state, { type: 'seek', seconds: 500 }, deps()).state.positionSeconds).toBe(180);
    expect(applyCommand(state, { type: 'seek', seconds: -5 }, deps()).state.positionSeconds).toBe(0);
    expect(applyCommand(state, { type: 'seek', seconds: 42.4 }, deps()).state.positionSeconds).toBe(42);
  });

  it('seek в клипе длиннее трека клампится по длительности ролика', () => {
    const state = playingState(); // трек 180 с, ролик 256 с
    const clip = deps({ playbackDurationSeconds: () => 256 });
    const result = applyCommand(state, { type: 'seek', seconds: 250 }, clip);
    expect(result.state.positionSeconds).toBe(250);
    expect(result.effects).toEqual([{ type: 'driver-seek', seconds: 250 }]);
    expect(applyCommand(state, { type: 'seek', seconds: 400 }, clip).state.positionSeconds).toBe(256);
  });

  it('stop: чистое состояние и driver-stop', () => {
    const result = applyCommand(playingState(), { type: 'stop' }, deps());
    expect(result.state).toEqual(createInitialState());
    expect(result.effects).toEqual([{ type: 'driver-stop' }]);
  });
});

describe('applyCommand: переходы (онлайн)', () => {
  it('next в середине контекста — следующий снапшот с resolve-and-load', () => {
    const state = playingState();
    const result = applyCommand(state, { type: 'next', reason: 'manual' }, deps());
    expect(result.state.current && snapshotKey(result.state.current)).toBe(snapshotKey(B));
    expect(result.effects).toEqual([{ type: 'resolve-and-load', snapshot: B, source: 'favorites', position: 0 }]);
  });

  it('track-ended = next с reason ended (repeat=one удерживает трек)', () => {
    const state = playingState({ repeatMode: 'one' });
    const result = applyCommand(state, { type: 'track-ended' }, deps());
    expect(result.state.positionSeconds).toBe(0);
    expect(result.effects).toEqual([{ type: 'driver-seek', seconds: 0 }, { type: 'driver-play' }]);
  });

  it('конец контекста repeat=off — просьба догрузить избранное с причиной', () => {
    const state = playingState({ current: C, positionSeconds: 100 });
    const ended = applyCommand(state, { type: 'next', reason: 'ended' }, deps());
    expect(ended.effects).toEqual([{ type: 'load-context', source: 'favorites', contextRef: null, reason: 'ended' }]);
    // Состояние не тронуто: ждём контекст от рантайма.
    expect(ended.state).toBe(state);

    const manual = applyCommand(state, { type: 'next', reason: 'manual' }, deps());
    expect(manual.effects).toEqual([{ type: 'load-context', source: 'favorites', contextRef: null, reason: 'manual' }]);
  });

  it('previous за порогом рестарта — driver-seek 0 + driver-play', () => {
    const result = applyCommand(playingState({ positionSeconds: 30 }), { type: 'previous' }, deps());
    expect(result.effects).toEqual([{ type: 'driver-seek', seconds: 0 }, { type: 'driver-play' }]);
  });

  it('previous у начала — предыдущий снапшот контекста', () => {
    const state = playingState({ current: B, positionSeconds: 1 });
    const result = applyCommand(state, { type: 'previous' }, deps());
    expect(result.state.current && snapshotKey(result.state.current)).toBe(snapshotKey(A));
  });
});

describe('applyCommand: переходы (офлайн)', () => {
  const offlineDeps = (playable: AnySnapshot[]) =>
    deps({
      isOffline: () => true,
      isPlayableOffline: (snapshot) => playable.some((item) => item.source_id === snapshot.source_id),
    });

  it('нескачанный текущий + играбельный pending — очередь первой', () => {
    const state = playingState({ current: A, queuePending: [C] });
    const result = applyCommand(state, { type: 'next', reason: 'manual' }, offlineDeps([C]));
    expect(result.state.current).toBe(C);
  });

  it('нет играбельного в контексте — фолбэк в избранное', () => {
    const state = playingState({ current: A });
    const result = applyCommand(state, { type: 'next', reason: 'ended' }, offlineDeps([]));
    expect(result.effects).toEqual([{ type: 'load-context', source: 'favorites', contextRef: null, reason: 'ended' }]);
  });

  it('конец офлайн-перемешки роллит сид в состояние', () => {
    const items = [A, B, C];
    // Сид, при котором A — последний в перемешке: подбираем перебором.
    let seed = 'none';
    for (let i = 0; i < 100; i += 1) {
      const candidate = `seed-${i}`;
      const order = orderedContext(items, true, candidate);
      if (order[order.length - 1].source_id === A.source_id) {
        seed = candidate;
        break;
      }
    }
    expect(seed).not.toBe('none');

    const state = playingState({ current: A, contextItems: items, shuffleEnabled: true, shuffleSeed: seed });
    const result = applyCommand(state, { type: 'next', reason: 'manual' }, offlineDeps(items));
    expect(result.state.shuffleSeed).toBe('rolled-1');
    expect(result.state.current).not.toBe(A);
  });
});
