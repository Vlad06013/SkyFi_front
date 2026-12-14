import { snapshotKey } from '@/player/core/transitions';
import type { AnySnapshot, VideoSnapshot } from '@/types';

/**
 * Выбор «что играет» в клип-режиме (src/player/runtime/clips): чистое
 * решение эффективного видео из фактов стора — без Pinia и драйверов.
 * Стор держит реактивность и делегирует сюда; меняется, когда меняются
 * правила подмены трека клипом (api.md §8), а не форма стейта.
 */

/**
 * Эффективное видео для видео-движка: чистое видео из выдачи или клип,
 * закреплённый за текущим треком. Клип действует, только пока трек тот же
 * (clipTrackKey совпал) и режим включён.
 */
export function clipPlaybackVideoFor(
  current: AnySnapshot | null,
  clipMode: boolean,
  clipVideo: VideoSnapshot | null,
  clipTrackKey: string | null,
): VideoSnapshot | null {
  if (current?.type === 'video') return current;
  if (current && clipMode && clipVideo && clipTrackKey === snapshotKey(current)) {
    return clipVideo;
  }
  return null;
}

/** Клип реально играет — аудио-движок молчит, позицию ведёт видео. */
export function clipActiveFor(playbackVideo: VideoSnapshot | null): boolean {
  return playbackVideo !== null;
}

/**
 * Эффективный снапшот воспроизведения: клип фактически подменяет трек —
 * движки и прогресс видят видео, очередь/волна/переходы — по-прежнему трек.
 * Позиция одна на оба снапшота: секунда N на клипе ≠ секунде N трека,
 * это осознанный компромисс (frontend.md §7).
 */
export function effectiveSnapshotFor(
  playbackVideo: VideoSnapshot | null,
  current: AnySnapshot | null,
): AnySnapshot | null {
  return playbackVideo ?? current;
}
