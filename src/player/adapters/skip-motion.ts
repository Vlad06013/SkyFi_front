/**
 * Видимая лента (главная или мини-плеер) рисует смену трека тем же
 * свайпом, что палец. Медиа-кнопки зовут playSkipMotion; если ленты
 * на экране нет, hardwareSkip переключает сразу.
 */

type SkipMotion = (direction: 'next' | 'prev') => boolean;

const motions = new Set<SkipMotion>();

export function registerSkipMotion(run: SkipMotion): () => void {
  motions.add(run);
  return () => {
    motions.delete(run);
  };
}

/** true — лента сама доиграет жест и вызовет skip. */
export function playSkipMotion(direction: 'next' | 'prev'): boolean {
  for (const run of motions) {
    if (run(direction)) return true;
  }
  return false;
}
