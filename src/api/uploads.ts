import { http } from '@/api/http';
import type { TrackSnapshot, UploadPatch, VideoAudioExtract, VideoSnapshot } from '@/types';

/** Список своих загрузок (api.md §15). */
export function fetchUploads() {
  return http.get<TrackSnapshot[]>('uploads');
}

/** multipart: файл + мета; artist_names уходит массивом. */
export function uploadTrack(
  file: File,
  meta: { title: string; artistNames: string[]; albumTitle?: string; lyrics?: string },
  onProgress?: (ratio: number) => void,
) {
  const form = new FormData();
  form.append('audio', file);
  form.append('title', meta.title);
  for (const name of meta.artistNames) {
    form.append('artist_names[]', name);
  }
  if (meta.albumTitle) form.append('album_title', meta.albumTitle);
  if (meta.lyrics) form.append('lyrics', meta.lyrics);
  return http.post<TrackSnapshot>('uploads', form, {
    timeout: 180_000,
    onUploadProgress: (event) => {
      const total = event.total ?? 0;
      if (total > 0) onProgress?.(event.loaded / total);
      else if (typeof event.progress === 'number') onProgress?.(event.progress);
    },
  });
}

/** Мета загрузки: title, artist_names, album_title, lyrics, visibility. */
export function updateUpload(id: string, patch: UploadPatch) {
  return http.patch<TrackSnapshot>(`uploads/${id}`, patch);
}

export function deleteUpload(id: string) {
  return http.delete<{ message: string }>(`uploads/${id}`);
}

/** Вытащить звук из видео Дзена или YouTube (api.md §15). Ответ не ждёт файл. */
export function extractVideoAudio(video: VideoSnapshot) {
  return http.post<VideoAudioExtract>('uploads/extract', video);
}
