import { artistsLine } from '@/lib/cover';
import type { AnySnapshot } from '@/types';

/** «Исполнитель название». Без исполнителя — только название. */
export function snapshotCaption(snapshot: AnySnapshot): string {
  const artist = artistsLine(snapshot.artists);
  if (!artist || artist === snapshot.title) return snapshot.title;
  return `${artist} ${snapshot.title}`;
}

export function trackClipLine(snapshot: AnySnapshot): string {
  return `Трек: ${snapshotCaption(snapshot)}`;
}

export function videoClipLine(snapshot: AnySnapshot): string {
  return `Видео: ${snapshotCaption(snapshot)}`;
}
