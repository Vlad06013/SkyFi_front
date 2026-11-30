import { reactive } from 'vue';
import { useUploadsStore } from '@/stores/uploads';
import type { VideoAudioExtract, VideoAudioExtractStatus } from '@/types';

/** Текущие джобы по ролику. Готовая пропадает: трек уже в загрузках. */
export const extractJobs = reactive(new Map<string, VideoAudioExtract>());

export function extractVideoKey(video: { source_type: string; source_id: string }) {
  return `${video.source_type}:${video.source_id}`;
}

const statusLabel: Record<VideoAudioExtractStatus, string> = {
  queued: 'в очереди',
  running: 'выполняется',
  completed: 'готово',
  failed: 'не удалось',
};

export function extractStatusLabel(status: VideoAudioExtractStatus) {
  return statusLabel[status];
}

/** Ответ POST и сокет upload.extract.updated. Опроса нет: прогресс только из сокета. */
export function applyExtractUpdate(job: VideoAudioExtract) {
  if (!job?.video || typeof job.id !== 'number') return;
  const key = extractVideoKey(job.video);
  if (job.status === 'completed') {
    extractJobs.delete(key);
    if (job.snapshot) useUploadsStore().noteExtracted(job.snapshot);
    return;
  }
  extractJobs.set(key, job);
}
