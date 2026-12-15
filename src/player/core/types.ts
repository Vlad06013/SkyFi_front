import type { NextReason } from '@/player/core/transitions';
import type { AnySnapshot, PlaySource, RepeatMode } from '@/types';

/**
 * Доменные типы ядра плеера (src/player/core). Ядро чистое: без DOM,
 * сети и Pinia. Вход — команды (PlayerCommand), выход — новое
 * состояние + события (PlayerEvent) + эффекты (PlayerEffect),
 * которые исполняет рантайм (source-resolver, драйверы, server-sync).
 */

/**
 * Состояние воспроизведения, которым владеет ядро. Неизменяемое:
 * каждая команда возвращает новый объект, исходное состояние
 * вызывающий переиспользает как предыдущий слепок.
 */
export interface CorePlaybackState {
  /** Текущий снапшот, который ядро считает выбранным для игры. */
  current: AnySnapshot | null;
  /** Источник воспроизведения текущего снапшота. */
  playSource: PlaySource;
  /** Источник, игравший до входа в очередь (серверные previous_*). */
  previousSource: PlaySource | null;
  /** Снапшот, игравший до входа в очередь. */
  previous: AnySnapshot | null;
  /** Opaque context_ref (поиск/плейлист); у остальных источников null. */
  contextRef: string | null;
  repeatMode: RepeatMode;
  shuffleEnabled: boolean;
  /**
   * Эффективный сид детерминированного шаффла: серверный либо
   * статический фолбэк, который вычисляет рантайм. Ядро его только
   * хранит и роллит по правилам.
   */
  shuffleSeed: string;
  /**
   * Транспортное намерение: true — должно играть. Факт звука ядро
   * не знает: его видит output на элементе (серверное мнение и факт
   * разведены намеренно — баги 10/11/14 шли из их слияния).
   */
  wantPlaying: boolean;
  /** Позиция в целых секундах, как на бэке (api.md §5). */
  positionSeconds: number;
  /**
   * Pending-элементы очереди в порядке следования. Ядру нужны только
   * снапшоты (решения); id и статусы элементов владеет рантайм.
   */
  queuePending: AnySnapshot[];
  /** Материализованный контекст; для волны — серверное окно целиком. */
  contextItems: AnySnapshot[];
}

/** Команды ядру. Все входы (UI, клавиши, сокеты) нормализуются
 *  адаптерами в эти команды; ядру пофиг, кто прислал. */
export type PlayerCommand =
  | {
      /** Прямой запуск: пользовательский тап или переход движка. */
      type: 'play';
      snapshot: AnySnapshot;
      source: PlaySource;
      /** Явный context_ref; undefined — правила по умолчанию. */
      contextRef?: string | null;
      /** Тап из списка несёт список — движок строит переходы сразу. */
      contextItems?: AnySnapshot[];
      /** Стартовая позиция; обычный старт — 0. */
      position?: number;
      /**
       * true (дефолт) — пользовательский тап: ролл сида shuffle.
       * false — переход движка: сид не трогаем.
       */
      rollSeed?: boolean;
    }
  | { type: 'pause' }
  | { type: 'resume' }
  /** Пауза/плей по факту wantPlaying. */
  | { type: 'toggle' }
  /** Переход вперёд: ручной тап или автопереход (ended с элемента). */
  | { type: 'next'; reason: 'manual' | 'ended' }
  | { type: 'previous' }
  /** Перемотка в абсолютные секунды (драг ползунка, пульт). */
  | { type: 'seek'; seconds: number }
  /** Текущий трек с начала, воспроизведение продолжается. */
  | { type: 'restart' }
  /** Естественный конец элемента (ended с драйвера). */
  | { type: 'track-ended' }
  /** Полная остановка (logout, смена пользователя). */
  | { type: 'stop' };

/** События наружу: UI и рантайм подписаны на них. Эмитятся только
 *  при реальном изменении соответствующего поля состояния. */
export type PlayerEvent =
  | { type: 'snapshot-changed'; snapshot: AnySnapshot | null }
  | { type: 'want-playing-changed'; wantPlaying: boolean }
  | { type: 'position-changed'; positionSeconds: number };

/**
 * Эффекты: просьбы к рантайму, у ядра нет средств их исполнить.
 * resolve-and-load — интент играть выбранный снапшот (переход движка
 * или прямой play): диспетчер передаёт его координатору (playSnapshot)
 * либо напрямую в драйвер, если координатор не подключён.
 * load-context — догрузить контекст (фолбэк в избранное) с учётом
 * причины перехода (расширение страницы/исчерпание волны в рантайме).
 */
export type PlayerEffect =
  | { type: 'resolve-and-load'; snapshot: AnySnapshot; source: PlaySource; position: number }
  | { type: 'driver-play' }
  | { type: 'driver-pause' }
  | { type: 'driver-seek'; seconds: number }
  | { type: 'driver-stop' }
  | { type: 'load-context'; source: PlaySource; contextRef: string | null; reason: NextReason };

/** Результат применения команды: новое состояние + эмиты. */
export interface CommandResult {
  state: CorePlaybackState;
  events: PlayerEvent[];
  effects: PlayerEffect[];
}

/**
 * Зависимости ядра — факты, которые ядру сообщает рантайм. Через них
 * ядро остаётся чистым: про скачанные файлы, сеть и UUID ему не
 * известно ничего, рантайм подставляет ответы.
 */
export interface CoreDeps {
  /** Офлайн: играбельны только локальные файлы, сервер не в счёт. */
  isOffline: () => boolean;
  /** Играбелен ли снапшот офлайн (знает downloads store). */
  isPlayableOffline: (snapshot: AnySnapshot) => boolean;
  /** Генератор сидов shuffle (crypto.randomUUID в приложении,
   *  детерминированный счётчик в тестах). */
  rollId: () => string;
  /**
   * Длительность того, что реально играет, в секундах. В клипе это
   * ролик, не трек: иначе seek к концу длинного клипа обрезается
   * длительностью трека. null/0 — кламп по снапшоту ядра.
   */
  playbackDurationSeconds?: () => number | null;
}
