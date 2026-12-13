import { snapshotKey, type EngineContext } from '@/player/core/transitions';
import type { CorePlaybackState } from '@/player/core/types';
import type { AnySnapshot, PlaySource } from '@/types';

/**
 * Контекст воспроизведения: указатели, ключи и склейка догрузки.
 * Чистые части из stores/player.ts и lib/context-resolver.ts (шаг 1
 * рефактора). Сам resolver (сетевой) живёт в рантайме — здесь только
 * формы данных и дедуп.
 */

/**
 * Ключ контекста из источника и ref: источник + ref — указатель,
 * не содержимое. Смена плейлиста без смены источника — тоже
 * перезагрузка (null — ещё ни разу не резолвился).
 */
export function contextKeyOf(source: PlaySource, ref: string | null): string {
  return `${source}|${ref ?? ''}`;
}

/** EngineContext движка переходов из состояния ядра: прямая проекция. */
export function buildEngineContext(state: CorePlaybackState): EngineContext {
  return {
    current: state.current,
    playSource: state.playSource,
    previousSource: state.previousSource,
    previous: state.previous,
    repeatMode: state.repeatMode,
    shuffleEnabled: state.shuffleEnabled,
    seed: state.shuffleSeed,
    queuePending: state.queuePending,
    contextItems: state.contextItems,
  };
}

/**
 * Склейка догруженной страницы пагинированного контекста (поиск/
 * плейлист) к уже загруженному: новые элементы appended в конец,
 * дубли по snapshotKey отброшены (сервер может нести уже известное).
 */
export function mergeContextPage(existing: AnySnapshot[], pageItems: AnySnapshot[]): AnySnapshot[] {
  const known = new Set(existing.map((item) => snapshotKey(item)));
  const fresh = pageItems.filter((item) => !known.has(snapshotKey(item)));
  return [...existing, ...fresh];
}
