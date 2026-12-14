import type { AnySnapshot } from '@/types';

/**
 * Шов драйверов вывода (src/player/drivers). Интерфейс фиксируем
 * ДО переноса реализаций: существующие composable-движки станут
 * адаптерами под него, новые (audio/video/hls) — реализациями.
 * Драйвер получил команду — исполняет. Что играть и почему — не
 * его зона; сеть, сервер и кеши ему неизвестны.
 */

/** События от драйвера наверх: факты элемента, без решений.
 *  Рантайм переводит их в команды/флаги (ended → track-ended и т.п.). */
export type DriverEvent =
  | { type: 'playing'; snapshot: AnySnapshot }
  | { type: 'paused'; snapshot: AnySnapshot | null }
  | { type: 'ended'; snapshot: AnySnapshot }
  | { type: 'stalled'; snapshot: AnySnapshot; positionSeconds: number }
  | { type: 'error'; snapshot: AnySnapshot | null };

/**
 * Драйвер вывода: источник на вход — звук/картинка на выходе.
 * load() асинхронен внутри (драйвер сам дожидается данных), вызовы
 * не блокируют: ядро не ждёт, драйвер эмитит события по готовности.
 */
export interface PlaybackDriver {
  /** Поднять источник снапшота и встать на позицию в секундах. */
  load(snapshot: AnySnapshot, positionSeconds: number): void;
  /** Воспроизведение с текущей позиции элемента. */
  play(): void;
  pause(): void;
  /** Перемотка элемента в абсолютные секунды. */
  seek(seconds: number): void;
  /** Полная остановка: снять ресурсы, замолчать. */
  stop(): void;
}

/**
 * Драйвер-маршрутизатор: приказ уходит всем, каждый гейтит свой тип
 * (аудио молчит на видео-снапшот и наоборот). Точка роста: сюда же лягут
 * TV/авто-драйверы без смены диспетчера.
 */
export function combineDrivers(...drivers: PlaybackDriver[]): PlaybackDriver {
  return {
    load: (snapshot, positionSeconds) => drivers.forEach((driver) => driver.load(snapshot, positionSeconds)),
    play: () => drivers.forEach((driver) => driver.play()),
    pause: () => drivers.forEach((driver) => driver.pause()),
    seek: (seconds) => drivers.forEach((driver) => driver.seek(seconds)),
    stop: () => drivers.forEach((driver) => driver.stop()),
  };
}
