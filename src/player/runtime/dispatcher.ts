import { applyCommand, createInitialState } from '@/player/core/player';
import type { Trace } from '@/player/core/trace';
import type { NextReason } from '@/player/core/transitions';
import type {
  CommandResult,
  CoreDeps,
  CorePlaybackState,
  PlayerCommand,
  PlayerEvent,
} from '@/player/core/types';
import type { DriverEvent, PlaybackDriver } from '@/player/drivers/types';
import type { AnySnapshot, PlaySource } from '@/types';
import { debugLog } from '@/lib/debug-log';

/**
 * Диспетчер ядра (src/player/runtime): мост между чистым applyCommand и
 * миром. Владеет состоянием CorePlaybackState (стор дёргает sync(), когда
 * его факты меняются), маршрутизирует эффекты: транспортные — в
 * PlaybackDriver, интенты play/load-context — в координацию стора
 * (серверный раундтрип, офлайн, волна), и переводит факты драйвера
 * обратно в команды.
 */

export interface DispatcherDeps {
  /** Факты, которые ядру сообщает рантайм (офлайн/играбельность/сид). */
  core: CoreDeps;
  /** Куда исполнять транспортные эффекты (createAudioDriver и далее видео). */
  driver: PlaybackDriver;
  /** Команды из фактов драйвера (ended → track-ended): стор пропускает
   *  через свои сессионные гейты (волна/офлайн-фолбэк) и шлёт ядру. */
  onCommand?: (command: PlayerCommand) => void;
  /** События состояния наружу (UI/логи). */
  onEvent?: (event: PlayerEvent) => void;
  /**
   * Интент resolve-and-load: ядро выбрало снапшот для игры. Координатор
   * (стор) исполняет через playSnapshot — локальный старт + серверный
   * раундтрип. Без хука эффект идёт напрямую в driver.load.
   */
  onPlayIntent?: (snapshot: AnySnapshot, source: PlaySource, position: number) => void;
  /** Эффект load-context: догрузить контекст с учётом причины перехода
   *  (страница поиска/плейлиста, исчерпание волны, фолбэк в избранное). */
  onLoadContext?: (source: PlaySource, contextRef: string | null, reason: NextReason) => void;
}

export interface PlayerDispatcher {
  /** Применить команду к зеркалу и исполнить эффекты; вернуть результат ядра. */
  dispatch(command: PlayerCommand, trace?: Trace): CommandResult;
  /** Текущее зеркальное состояние ядра. */
  state(): CorePlaybackState;
  /** Подтянуть зеркало из фактов стора (только переданные поля). */
  sync(patch: Partial<CorePlaybackState>): void;
  /** Факт драйвера → команда ядру (через onCommand, если стор подписан). */
  handleDriverEvent(event: DriverEvent): void;
  /** В начальное состояние (logout/смена пользователя). */
  reset(): void;
}

/** Создать диспетчер над ядром и драйвером вывода. */
export function createDispatcher(deps: DispatcherDeps): PlayerDispatcher {
  let coreState = createInitialState();

  /** Исполнение одного эффекта ядра: play/load-context — координатору, транспорт — драйверу. */
  function executeEffect(effect: CommandResult['effects'][number]): void {
    switch (effect.type) {
      case 'resolve-and-load':
        debugLog('dispatcher', 'эффект resolve-and-load', {
          key: effect.snapshot ? `${effect.snapshot.type}:${effect.snapshot.source_id}` : null,
          source: effect.source,
          position: effect.position,
          via: deps.onPlayIntent ? 'coordinator' : 'driver',
        });
        if (deps.onPlayIntent) deps.onPlayIntent(effect.snapshot, effect.source, effect.position);
        else deps.driver.load(effect.snapshot, effect.position);
        return;
      case 'driver-play':
        debugLog('dispatcher', 'эффект driver-play');
        deps.driver.play();
        return;
      case 'driver-pause':
        debugLog('dispatcher', 'эффект driver-pause');
        deps.driver.pause();
        return;
      case 'driver-seek':
        debugLog('dispatcher', 'эффект driver-seek', { seconds: effect.seconds });
        deps.driver.seek(effect.seconds);
        return;
      case 'driver-stop':
        debugLog('dispatcher', 'эффект driver-stop');
        deps.driver.stop();
        return;
      case 'load-context':
        debugLog('dispatcher', 'эффект load-context', { source: effect.source, contextRef: effect.contextRef, reason: effect.reason });
        deps.onLoadContext?.(effect.source, effect.contextRef, effect.reason);
        return;
    }
  }

  return {
    dispatch(command, trace) {
      debugLog('dispatcher', 'команда', { type: command.type });
      const result = applyCommand(coreState, command, deps.core, trace);
      coreState = result.state;
      for (const event of result.events) deps.onEvent?.(event);
      for (const effect of result.effects) executeEffect(effect);
      return result;
    },
    state() {
      return coreState;
    },
    sync(patch) {
      debugLog('dispatcher', 'sync зеркала', patch);
      coreState = { ...coreState, ...patch };
    },
    handleDriverEvent(event) {
      // Факт «элемент доиграл до конца» — единственный, что ядро умеет
      // переварить как команду. Остальные факты (playing/paused/stalled/
      // error) — правда для output/рантайма, ядру не нужны.
      if (event.type === 'ended') {
        debugLog('dispatcher', 'факт ended → track-ended наружу');
        deps.onCommand?.({ type: 'track-ended' });
      }
    },
    reset() {
      debugLog('dispatcher', 'reset');
      coreState = createInitialState();
    },
  };
}

// --- Активный диспетчер приложения (main.ts поднимает, стор зовёт). ---

let activeDispatcher: PlayerDispatcher | null = null;

/** Назначить диспетчер приложения; повторный вызов сменяет (тесты/HMR). */
export function bindPlayerDispatcher(dispatcher: PlayerDispatcher | null): void {
  activeDispatcher = dispatcher;
}

/**
 * Команда ядру через активный диспетчер: результат applyCommand
 * (новое состояние + события + эффекты) либо null, если диспетчер не поднят.
 */
export function dispatchPlayerCommand(command: PlayerCommand): CommandResult | null {
  if (!activeDispatcher) {
    // Не поднят: main.ts ещё не отработал или тест без вайринга — приказ
    // теряется. Логируем: молча потерянная команда — классика «не понимаю,
    // почему не перемотало».
    debugLog('dispatcher', 'команда без диспетчера (потеряна)', { type: command.type });
    return null;
  }
  return activeDispatcher.dispatch(command);
}

/**
 * Подтянуть зеркало ядра из фактов стора (7e): серверные подмены и патчи
 * (remote-пауза/скип, ответы команд, сокеты) доходят до стора через
 * replaceState — там же зеркало учит current/транспорт/режимы. Без этого
 * remote-изменения расходили бы зеркало с реальностью, и решения ядра
 * (шаг 8) шли бы по протухшим данным. Зовётся только из стора.
 */
export function syncPlayerDispatcher(patch: Partial<CorePlaybackState>): void {
  activeDispatcher?.sync(patch);
}

/** Сброс зеркала в начальное состояние (logout/смена пользователя). */
export function resetPlayerDispatcher(): void {
  activeDispatcher?.reset();
}
