import {
  resolveNext,
  resolveOfflineNext,
  resolveOfflinePrevious,
  resolvePrevious,
  snapshotKey,
  type EngineAction,
  type NextReason,
} from '@/player/core/transitions';
import { buildEngineContext } from '@/player/core/context';
import type { Trace } from '@/player/core/trace';
import type {
  CommandResult,
  CoreDeps,
  CorePlaybackState,
  PlayerCommand,
  PlayerEvent,
} from '@/player/core/types';
import type { AnySnapshot, PlaySource } from '@/types';

/**
 * Ядро плеера: редьюсер команд. Принимает неизменяемое состояние и
 * команду, возвращает новое состояние + события наружу + эффекты
 * рантайму. Чистый: все факты о мире (офлайн? скачан? новый сид)
 * приходят через CoreDeps. Жизненный цикл элемента (loading →
 * warming → playing → stalled) здесь намеренно не моделируется — он
 * живёт в drivers/output, ядру нужен только «что играем и куда».
 */

/**
 * Начальное состояние: ничего не выбрано, не играет. Сид пустой —
 * эффективный (серверный или статический) вычисляет рантайм до
 * первой команды с шаффлом.
 */
export function createInitialState(): CorePlaybackState {
  return {
    current: null,
    playSource: 'single',
    previousSource: null,
    previous: null,
    contextRef: null,
    repeatMode: 'off',
    shuffleEnabled: false,
    shuffleSeed: '',
    wantPlaying: false,
    positionSeconds: 0,
    queuePending: [],
    contextItems: [],
  };
}

/**
 * Длительность снапшота в секундах; null — неизвестна, кламп позиции
 * тогда не делаем (рантайм доклампит по элементу).
 */
function durationSeconds(snapshot: AnySnapshot | null): number | null {
  if (snapshot && (snapshot.type === 'track' || snapshot.type === 'video')) {
    return snapshot.duration_ms != null ? snapshot.duration_ms / 1000 : null;
  }
  return null;
}

/**
 * Дифф-события против прежнего состояния: эмитим только реальные
 * изменения (стор-watchers строятся на смене значений, а не на
 * пересоздании объектов).
 */
function diffEvents(
  prev: CorePlaybackState,
  next: CorePlaybackState,
  events: PlayerEvent[],
): PlayerEvent[] {
  const prevKey = prev.current ? snapshotKey(prev.current) : null;
  const nextKey = next.current ? snapshotKey(next.current) : null;
  if (prevKey !== nextKey) events.push({ type: 'snapshot-changed', snapshot: next.current });
  if (prev.wantPlaying !== next.wantPlaying) {
    events.push({ type: 'want-playing-changed', wantPlaying: next.wantPlaying });
  }
  if (prev.positionSeconds !== next.positionSeconds) {
    events.push({ type: 'position-changed', positionSeconds: next.positionSeconds });
  }
  return events;
}

/**
 * Установка текущего снапшота: снапшот, источник, позиция, транспорт
 * в «играет». Общий ход команд play и переходов движка. Выбранный из
 * очереди элемент из pending выпадает (бэк двигает статусы только
 * между элементами — локально догоняем сразу).
 */
function applyPlay(
  state: CorePlaybackState,
  snapshot: AnySnapshot,
  source: PlaySource,
  opts: { position?: number; contextItems?: AnySnapshot[] } = {},
): CommandResult {
  const next: CorePlaybackState = {
    ...state,
    current: snapshot,
    playSource: source,
    positionSeconds: Math.max(0, Math.round(opts.position ?? 0)),
    wantPlaying: true,
    queuePending:
      source === 'queue' ? state.queuePending.filter((item) => snapshotKey(item) !== snapshotKey(snapshot)) : state.queuePending,
    contextItems: opts.contextItems ?? state.contextItems,
  };
  return {
    state: next,
    events: diffEvents(state, next, []),
    effects: [{ type: 'resolve-and-load', snapshot, source, position: next.positionSeconds }],
  };
}

/**
 * context_ref для прямого запуска (api.md §5): явный из вызова
 * побеждает; search/playlist без явного сохраняют текущий (переходы
 * идут внутри того же контекста); queue его не трогает (в очереди
 * живёт прежний контекст возврата); остальные — null.
 */
function playContextRef(state: CorePlaybackState, source: PlaySource, explicit: string | null | undefined): string | null {
  if (explicit !== undefined) return explicit;
  if (source === 'queue') return state.contextRef;
  if (source === 'search' || source === 'playlist') return state.contextRef;
  return null;
}

/**
 * Пауза/остановка транспорта: wantPlaying вниз, драйверу — pause.
 * Позиция не трогается: часы владеют ею рантайма.
 */
function applyPause(state: CorePlaybackState): CommandResult {
  const next: CorePlaybackState = { ...state, wantPlaying: false };
  return {
    state: next,
    events: diffEvents(state, next, []),
    effects: [{ type: 'driver-pause' }],
  };
}

/** Старт/продолжение транспорта: wantPlaying вверх, драйверу — play. */
function applyResume(state: CorePlaybackState): CommandResult {
  const next: CorePlaybackState = { ...state, wantPlaying: true };
  return {
    state: next,
    events: diffEvents(state, next, []),
    effects: [{ type: 'driver-play' }],
  };
}

/**
 * Текущий трек с начала: позиция 0, транспорт продолжается.
 * seek + play вместе: после естественного ended элемент стоит на паузе,
 * одного seek(0) мало — автоповтор repeat=one обязан возобновить звук.
 */
function applyRestart(state: CorePlaybackState): CommandResult {
  const next: CorePlaybackState = { ...state, positionSeconds: 0, wantPlaying: true };
  return {
    state: next,
    events: diffEvents(state, next, []),
    effects: [{ type: 'driver-seek', seconds: 0 }, { type: 'driver-play' }],
  };
}

/**
 * Применение решения движка переходов: play — обычная установка
 * снапшота (сид не роллим: переходы движка сид не трогают);
 * restart — сброс в 0; fallback — просьба рантайму догрузить
 * избранное с учётом причины (ручной next не считает трек прослушанным
 * в волне); noop — пусто.
 */
function applyEngineAction(state: CorePlaybackState, action: EngineAction, reason: NextReason = 'manual'): CommandResult {
  switch (action.action) {
    case 'play':
      return applyPlay(state, action.snapshot, action.playbackSource);
    case 'restart':
      return applyRestart(state);
    case 'fallback_favorites':
      return {
        state,
        events: [],
        effects: [{ type: 'load-context', source: 'favorites', contextRef: null, reason }],
      };
    case 'noop':
      return { state, events: [], effects: [] };
  }
}

/**
 * Переход вперёд. Офлайн — офлайн-ветка с фильтром играбельного;
 * онлайн — общий движок. Ролл сида перемешки (офлайн, конец
 * перемешанного списка) приезжает из решения и уходит в состояние.
 */
function applyNext(state: CorePlaybackState, reason: 'manual' | 'ended', deps: CoreDeps, trace?: Trace): CommandResult {
  const ctx = buildEngineContext(state);
  if (deps.isOffline()) {
    const result = resolveOfflineNext(ctx, reason, deps.isPlayableOffline, deps.rollId);
    trace?.push('decision', `offline-next(${reason}) → ${result.action.action}`);
    if (result.nextShuffleSeed) {
      const withSeed: CorePlaybackState = { ...state, shuffleSeed: result.nextShuffleSeed };
      const applied = applyEngineAction(withSeed, result.action, reason);
      return { ...applied, state: { ...applied.state, shuffleSeed: result.nextShuffleSeed } };
    }
    return applyEngineAction(state, result.action, reason);
  }
  const action = resolveNext(ctx, reason);
  trace?.push('decision', `next(${reason}) → ${action.action}`);
  return applyEngineAction(state, action, reason);
}

/**
 * Переход назад. Позиция за порогом — рестарт текущего (общее для
 * обоих режимов правило движка); дальше офлайн/онлайн решают сами.
 */
function applyPrevious(state: CorePlaybackState, deps: CoreDeps, trace?: Trace): CommandResult {
  const ctx = buildEngineContext(state);
  if (deps.isOffline()) {
    const action = resolveOfflinePrevious(ctx, state.positionSeconds, deps.isPlayableOffline);
    trace?.push('decision', `offline-prev → ${action.action}`);
    return applyEngineAction(state, action);
  }
  const action = resolvePrevious(ctx, state.positionSeconds);
  trace?.push('decision', `prev → ${action.action}`);
  return applyEngineAction(state, action);
}

/**
 * Перемотка в абсолютные секунды: кламп в [0, длительность].
 * Длительность — того, что играет (клип длиннее трека), иначе снапшота
 * ядра. Позиция сразу в состоянии — UI не ждёт элемента.
 */
function applySeek(state: CorePlaybackState, seconds: number, deps: CoreDeps): CommandResult {
  const playingFor = deps.playbackDurationSeconds?.();
  const duration = playingFor != null && playingFor > 0 ? playingFor : durationSeconds(state.current);
  const clamped = Math.round(
    duration != null ? Math.min(duration, Math.max(0, seconds)) : Math.max(0, seconds),
  );
  const next: CorePlaybackState = { ...state, positionSeconds: clamped };
  return {
    state: next,
    events: diffEvents(state, next, []),
    effects: [{ type: 'driver-seek', seconds: clamped }],
  };
}

/**
 * Точка входа ядра: применение одной команды. Смолл-ток, трейс
 * записывает команду, ключевые решения и исходящие эффекты.
 */
export function applyCommand(
  state: CorePlaybackState,
  command: PlayerCommand,
  deps: CoreDeps,
  trace?: Trace,
): CommandResult {
  trace?.push('command', command.type);
  let result: CommandResult;
  switch (command.type) {
    case 'play': {
      const position = command.position ?? 0;
      const next: CorePlaybackState = {
        ...state,
        contextRef: playContextRef(state, command.source, command.contextRef),
        shuffleSeed: command.rollSeed === false ? state.shuffleSeed : deps.rollId(),
        contextItems: command.contextItems ?? state.contextItems,
        current: command.snapshot,
        playSource: command.source,
        positionSeconds: Math.max(0, Math.round(position)),
        wantPlaying: true,
        queuePending:
          command.source === 'queue'
            ? state.queuePending.filter((item) => snapshotKey(item) !== snapshotKey(command.snapshot))
            : state.queuePending,
      };
      result = {
        state: next,
        events: diffEvents(state, next, []),
        effects: [{ type: 'resolve-and-load', snapshot: command.snapshot, source: command.source, position: next.positionSeconds }],
      };
      break;
    }
    case 'pause':
      result = applyPause(state);
      break;
    case 'resume':
      result = applyResume(state);
      break;
    case 'toggle':
      result = state.wantPlaying ? applyPause(state) : applyResume(state);
      break;
    case 'next':
      result = applyNext(state, command.reason, deps, trace);
      break;
    case 'previous':
      result = applyPrevious(state, deps, trace);
      break;
    case 'seek':
      result = applySeek(state, command.seconds, deps);
      break;
    case 'restart':
      result = applyRestart(state);
      break;
    case 'track-ended':
      // Естественный конец элемента = автопереход вперёд. Сессионные
      // гейты (resumeWaveAfterCurrent / обрыв нескачанного в офлайне)
      // уже пройдены стором до отправки команды ядру (8b).
      result = applyNext(state, 'ended', deps, trace);
      break;
    case 'stop': {
      const next = createInitialState();
      result = {
        state: next,
        events: diffEvents(state, next, []),
        effects: [{ type: 'driver-stop' }],
      };
      break;
    }
  }
  for (const event of result.events) trace?.push('event', `${event.type}`);
  for (const effect of result.effects) trace?.push('effect', `${effect.type}`);
  return result;
}
