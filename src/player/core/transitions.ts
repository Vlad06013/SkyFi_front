import type { AnySnapshot, PlaySource, RepeatMode } from '@/types';

/**
 * Движок переходов плеера: чистые функции
 * resolveNext/resolvePrevious по состоянию ядра. Без DOM, Pinia и
 * сети — обвязка живёт в runtime. Очередь приоритетнее контекста;
 * repeat=one перебивает очередь только на автопереходе; конец
 * контекста при repeat=off — сигнал fallback в избранное (плеер не
 * остаётся пустым). Переехал из lib/playback-engine.ts (2026-12-13,
 * шаг 1 рефактора плеера); офлайн-переходы из stores/player.ts
 * присоединены сюда же — это те же чистые решения.
 */

export interface EngineContext {
  current: AnySnapshot | null;
  playSource: PlaySource;
  /** previous_play_source — контекст, игравший до входа в очередь. */
  previousSource: PlaySource | null;
  /** previous_play_source_snapshot — трек, игравший до входа в очередь. */
  previous: AnySnapshot | null;
  repeatMode: RepeatMode;
  shuffleEnabled: boolean;
  /** Эффективный shuffle_seed (серверный либо статический фолбэк рантайма). */
  seed: string;
  /** Снапшоты pending-элементов серверной очереди в порядке следования. */
  queuePending: AnySnapshot[];
  /** Материализованный контекст; для волны это серверное окно целиком. */
  contextItems: AnySnapshot[];
}

export type EngineAction =
  | { action: 'play'; snapshot: AnySnapshot; playbackSource: PlaySource }
  | { action: 'restart' }
  | { action: 'fallback_favorites' }
  | { action: 'noop' };

export type NextReason = 'manual' | 'ended';

/** Порог рестарта текущего трека вместо перехода назад (секунды). */
export const SKIP_RESTART_AFTER = 3;

/** Идентичность снапшота на проводе — пара source_type + source_id (api.md §1.5). */
export function snapshotKey(snapshot: AnySnapshot): string {
  return `${snapshot.source_type}:${snapshot.source_id}`;
}

/** Строковый хэш (cyrb53) для детерминированной перестановки shuffle. */
export function hashString(input: string): number {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

/**
 * Порядок контекста с учётом shuffle: hash-сортировка по
 * hash(seed, source_type + source_id). Один seed + один список =
 * одинаковый порядок на всех устройствах; при выключенном shuffle —
 * исходный порядок. Копия: исходный массив не мутирует.
 */
export function orderedContext(items: AnySnapshot[], shuffleEnabled: boolean, seed: string): AnySnapshot[] {
  if (!shuffleEnabled) return items;
  return [...items].sort((a, b) => {
    const left = hashString(`${seed}:${snapshotKey(a)}`);
    const right = hashString(`${seed}:${snapshotKey(b)}`);
    if (left < right) return -1;
    if (left > right) return 1;
    return 0;
  });
}

/** Совпадение двух снапшотов по ключу; null не совпадает ни с чем. */
function sameSnapshot(a: AnySnapshot | null, b: AnySnapshot | null): boolean {
  return a != null && b != null && snapshotKey(a) === snapshotKey(b);
}

/**
 * Следующий элемент контекста после current в (перемешанном) порядке.
 * current не найден (протух/убран) — первый элемент. Дальше некуда —
 * null (вызывающий решает: цикл repeat=all или fallback в избранное).
 */
function nextInContext(items: AnySnapshot[], current: AnySnapshot | null): AnySnapshot | null {
  if (!items.length) return null;
  const index = current ? items.findIndex((item) => sameSnapshot(item, current)) : -1;
  if (index < 0) return items[0];
  return items[index + 1] ?? null;
}

/** Предыдущий элемент контекста; у начала списка — null. */
function previousInContext(items: AnySnapshot[], current: AnySnapshot | null): AnySnapshot | null {
  if (!items.length) return null;
  const index = current ? items.findIndex((item) => sameSnapshot(item, current)) : -1;
  if (index <= 0) return null;
  return items[index - 1];
}

/**
 * Следующий шаг онлайн-воспроизведения. Порядок правил:
 * repeat=one удерживает только автопереход; очередь приоритетнее
 * контекста, пока не пуста; после очереди — возврат в previous_*
 * (сервер их только хранит, ставит сам фронт); конец контекста —
 * repeat=all циклится (волна — нет), иначе fallback в избранное.
 */
export function resolveNext(ctx: EngineContext, reason: NextReason): EngineAction {
  // repeat=one удерживает только автопереход; ручной next идёт дальше.
  if (reason === 'ended' && ctx.repeatMode === 'one' && ctx.current) {
    return { action: 'restart' };
  }

  // Очередь приоритетнее контекста; пока она не пуста — заходим в неё.
  const queued = ctx.queuePending[0];
  if (queued) return { action: 'play', snapshot: queued, playbackSource: 'queue' };

  // Очередь кончилась: возврат в сохранённый контекст целиком на фронте —
  // бэк previous_* только хранит, сам ничего не ставит (сверка 2026-11-23).
  if (ctx.playSource === 'queue') {
    if (ctx.previous && ctx.previousSource) {
      return { action: 'play', snapshot: ctx.previous, playbackSource: ctx.previousSource };
    }
    return { action: 'fallback_favorites' };
  }

  // Ничего не играет и играть не из чего — автопереход ничего не запускает.
  if (!ctx.current && !ctx.contextItems.length) return { action: 'noop' };

  // Волна = контекст из серверного окна; repeat=all по окну не циклится —
  // ротация кончилась → общие правила конца контекста.
  const inWave = ctx.playSource === 'wave';
  const items = orderedContext(ctx.contextItems, ctx.shuffleEnabled && !inWave, ctx.seed);
  const next = nextInContext(items, ctx.current);
  if (next) return { action: 'play', snapshot: next, playbackSource: ctx.playSource };
  if (ctx.repeatMode === 'all' && items.length && !inWave) {
    return { action: 'play', snapshot: items[0], playbackSource: ctx.playSource };
  }
  return { action: 'fallback_favorites' };
}

/**
 * Шаг назад. Уже ушли от начала (позиция больше порога) — рестарт
 * текущего в 0; из очереди — возврат в previous_*; в начале контекста
 * рестарт всегда, независимо от repeat.
 */
export function resolvePrevious(ctx: EngineContext, positionSeconds: number): EngineAction {
  // Уже ушли от начала — первый «назад» возвращает этот трек в 0.
  // У нуля — предыдущий. Иначе с начала трека предыдущий недоступен.
  if (positionSeconds > SKIP_RESTART_AFTER) return { action: 'restart' };

  // Возврат из очереди: до неё играл previous — шагаем в него.
  if (ctx.playSource === 'queue') {
    if (ctx.previous && ctx.previousSource) {
      return { action: 'play', snapshot: ctx.previous, playbackSource: ctx.previousSource };
    }
    return { action: 'restart' };
  }

  const inWave = ctx.playSource === 'wave';
  const items = orderedContext(ctx.contextItems, ctx.shuffleEnabled && !inWave, ctx.seed);
  const previous = previousInContext(items, ctx.current);
  // Дальше назад некуда — рестарт всегда, независимо от repeat.
  if (!previous) return { action: 'restart' };
  return { action: 'play', snapshot: previous, playbackSource: ctx.playSource };
}

/**
 * Онлайн-переход по уже отфильтрованному списку (только играбельные).
 * Круг по той же перемешке — запасной шаг; офлайн-стор на последнем
 * треке вместо круга роллит новый сид (см. resolveOfflineNext).
 */
export function resolvePlayableNext(
  items: AnySnapshot[],
  current: AnySnapshot | null,
  opts: { shuffle: boolean; seed: string; repeatMode: RepeatMode; playSource: PlaySource; reason: NextReason },
): EngineAction {
  if (opts.reason === 'ended' && opts.repeatMode === 'one' && current) return { action: 'restart' };
  const order = orderedContext(items, opts.shuffle, opts.seed);
  if (!order.length) return { action: 'noop' };
  const index = current ? order.findIndex((item) => sameSnapshot(item, current)) : -1;
  const next = index < 0 ? order[0] : (order[index + 1] ?? order[0]);
  return { action: 'play', snapshot: next, playbackSource: opts.playSource };
}

/** Назад по тому же отфильтрованному списку. С начала трека дальше
 *  некуда — рестарт. */
export function resolvePlayablePrevious(
  items: AnySnapshot[],
  current: AnySnapshot | null,
  positionSeconds: number,
  opts: { shuffle: boolean; seed: string; playSource: PlaySource },
): EngineAction {
  if (positionSeconds > SKIP_RESTART_AFTER) return { action: 'restart' };
  const order = orderedContext(items, opts.shuffle, opts.seed);
  if (!order.length || !current) return { action: 'restart' };
  const index = order.findIndex((item) => sameSnapshot(item, current));
  if (index <= 0) return { action: 'restart' };
  return { action: 'play', snapshot: order[index - 1], playbackSource: opts.playSource };
}

/** Результат офлайн-перехода «вперёд»: действие + новый сид
 *  перемешки, если текущая доиграна до конца. */
export interface OfflineNextResult {
  action: EngineAction;
  /** Не null — в состояние уходит новый shuffle_seed. */
  nextShuffleSeed: string | null;
}

/**
 * Офлайн-переход «вперёд» (перенос offlineNext стора). Чистый:
 * играбельность решает вызывающий через isPlayable (рантайм смотрит
 * downloads), сид роллит rollId. Порядок: очередь приоритетнее
 * контекста; repeat=one удерживает только автопереход и только
 * играбельный текущий; неиграбельное отсеяно фильтром; пустой
 * отфильтрованный контекст — фолбэк в избранное; конец перемешки —
 * новый сид и старт не с текущего, а не круг по той же.
 */
export function resolveOfflineNext(
  ctx: EngineContext,
  reason: NextReason,
  isPlayable: (snapshot: AnySnapshot) => boolean,
  rollId: () => string,
): OfflineNextResult {
  const queued = ctx.queuePending.find(isPlayable);
  if (reason !== 'ended' && queued) {
    return { action: { action: 'play', snapshot: queued, playbackSource: 'queue' }, nextShuffleSeed: null };
  }
  if (reason === 'ended' && ctx.repeatMode === 'one' && ctx.current && isPlayable(ctx.current)) {
    return { action: { action: 'restart' }, nextShuffleSeed: null };
  }
  if (queued) {
    return { action: { action: 'play', snapshot: queued, playbackSource: 'queue' }, nextShuffleSeed: null };
  }
  const items = ctx.contextItems.filter(isPlayable);
  // В этом списке скачанного нет (волна доиграла буфер) — дальше избранное.
  if (!items.length) {
    return { action: { action: 'fallback_favorites' }, nextShuffleSeed: null };
  }
  const shuffle = ctx.shuffleEnabled && ctx.playSource !== 'wave';
  if (shuffle && items.length > 1 && ctx.current) {
    const order = orderedContext(items, true, ctx.seed);
    const index = order.findIndex((item) => sameSnapshot(item, ctx.current));
    if (index === order.length - 1) {
      const nextSeed = rollId();
      const fresh = orderedContext(items, true, nextSeed);
      const start = fresh.find((item) => !sameSnapshot(item, ctx.current)) ?? fresh[0];
      return { action: { action: 'play', snapshot: start, playbackSource: ctx.playSource }, nextShuffleSeed: nextSeed };
    }
  }
  return {
    action: resolvePlayableNext(items, ctx.current, {
      shuffle,
      seed: ctx.seed,
      repeatMode: ctx.repeatMode,
      playSource: ctx.playSource,
      reason,
    }),
    nextShuffleSeed: null,
  };
}

/**
 * Офлайн-переход «назад» (перенос offlinePrevious стора). Текущий
 * не играбелен офлайн (не скачан) — встаём на последний играбельный
 * списка; иначе обычный ход по отфильтрованному списку с порогом
 * рестарта (позицию передаёт вызывающий).
 */
export function resolveOfflinePrevious(
  ctx: EngineContext,
  positionSeconds: number,
  isPlayable: (snapshot: AnySnapshot) => boolean,
): EngineAction {
  if (ctx.current && !isPlayable(ctx.current)) {
    const items = ctx.contextItems.filter(isPlayable);
    if (!items.length) return { action: 'fallback_favorites' };
    return { action: 'play', snapshot: items[items.length - 1], playbackSource: ctx.playSource };
  }
  return resolvePlayablePrevious(
    ctx.contextItems.filter(isPlayable),
    ctx.current,
    positionSeconds,
    { shuffle: ctx.shuffleEnabled && ctx.playSource !== 'wave', seed: ctx.seed, playSource: ctx.playSource },
  );
}

/** Симулированный шаг курсора: сыгранный элемент очереди из pending убираем. */
function advancePeek(ctx: EngineContext, snapshot: AnySnapshot, playbackSource: PlaySource): EngineContext {
  return {
    ...ctx,
    current: snapshot,
    playSource: playbackSource,
    queuePending: playbackSource === 'queue' ? ctx.queuePending.slice(1) : ctx.queuePending,
  };
}

/**
 * Соседи виртуального потока для предзагрузки ссылок (frontend.md §9):
 * прогулка тем же движком вперёд и назад по симулированному состоянию.
 * Best-effort: неточность означает лишь лишнюю прогретую ссылку или
 * пропуск одной — на воспроизведение не влияет. Текущий снапшот и
 * дубли не отдаём.
 */
export function peekAdjacent(
  ctx: EngineContext,
  aheadCount: number,
  backCount: number,
): { ahead: AnySnapshot[]; back: AnySnapshot[] } {
  const seen = new Set(ctx.current ? [snapshotKey(ctx.current)] : []);

  const ahead: AnySnapshot[] = [];
  let sim = ctx;
  for (let i = 0; i < aheadCount; i++) {
    const action = resolveNext(sim, 'manual');
    if (action.action !== 'play') break;
    const key = snapshotKey(action.snapshot);
    if (seen.has(key)) break;
    seen.add(key);
    ahead.push(action.snapshot);
    sim = advancePeek(sim, action.snapshot, action.playbackSource);
  }

  const back: AnySnapshot[] = [];
  sim = ctx;
  for (let i = 0; i < backCount; i++) {
    // Позиция у нуля: целимся в предыдущий трек, не в рестарт текущего.
    const action = resolvePrevious(sim, 0);
    if (action.action !== 'play') break;
    const key = snapshotKey(action.snapshot);
    if (seen.has(key)) break;
    seen.add(key);
    back.push(action.snapshot);
    sim = advancePeek(sim, action.snapshot, action.playbackSource);
  }
  return { ahead, back };
}
