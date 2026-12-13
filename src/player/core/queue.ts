import type { AnySnapshot, QueueItem } from '@/types';

/**
 * Чистые операции над серверной очередью (api.md §6). Переехали из
 * stores/player.ts (шаг 1 рефактора). Ядру очередь нужна как список
 * pending-снапшотов для движка переходов; id, статусы и позиции
 * элементов — рантайм, здесь только порядок и содержимое.
 */

/**
 * Очередь в порядке следования: бэк хранит position явно, сортируем
 * по нему. Копия: массив вызывающего не мутирует.
 */
export function sortQueue(items: QueueItem[]): QueueItem[] {
  return [...items].sort((a, b) => a.position - b.position);
}

/**
 * Содержательное совпадение очередей: сокет-стейты тащат очередь
 * каждым репортом новыми объектами — без сравнения по содержимому
 * список перерисовывался бы на каждый репорт позиции.
 */
export function sameQueue(a: QueueItem[], b: QueueItem[]): boolean {
  return (
    a.length === b.length &&
    a.every(
      (item, index) =>
        item.id === b[index].id && item.position === b[index].position && item.status === b[index].status,
    )
  );
}

/** source_id снапшота; null — снапшота нет (редкий битый элемент очереди). */
export function snapshotId(snapshot: AnySnapshot | null | undefined): string | null {
  return snapshot && 'source_id' in snapshot ? snapshot.source_id : null;
}

/**
 * Pending-элементы очереди с живым снапшотом, в порядке следования.
 * Только то, что движок переходов может поставить игать; сыгранные
 * и играющие сейчас наружу не идут.
 */
export function pendingSnapshots(items: QueueItem[]): AnySnapshot[] {
  return items
    .filter((item) => item.status === 'pending' && item.snapshot)
    .map((item) => item.snapshot as AnySnapshot);
}

/**
 * Очередь без элемента с данным source_id: сыгранный/выбранный трек
 * выпадает из отображаемой очереди немедленно, без дождания рефетча
 * с сервера (бэк двигает статусы только между элементами).
 */
export function dropFromQueue(items: QueueItem[], sourceId: string | null): QueueItem[] {
  if (!sourceId) return items;
  return items.filter((item) => item.snapshot?.source_id !== sourceId);
}
