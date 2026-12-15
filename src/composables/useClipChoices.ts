import { computed, ref } from 'vue';
import { storeToRefs } from 'pinia';
import { bindVideo } from '@/api/videos';
import { isOfflineError } from '@/api/http';
import { snapshotKey } from '@/player/core/transitions';
import { useOnlineStore } from '@/stores/online';
import { usePlayerStore } from '@/player/runtime/store';
import { useToastStore } from '@/stores/toast';
import type { VideoSnapshot } from '@/types';

/** Текущий клип и другие ролики резолва. Выбор — POST /videos/bind, затем свежий резолв. */
export function useClipChoices() {
  const player = usePlayerStore();
  const toast = useToastStore();
  const online = useOnlineStore();
  const { current, clipPlaybackVideo, clipAlternatives } = storeToRefs(player);
  const busy = ref(false);

  const currentId = computed(() => (clipPlaybackVideo.value ? snapshotKey(clipPlaybackVideo.value) : ''));

  const choices = computed(() => {
    const video = clipPlaybackVideo.value;
    const track = current.value;
    if (!video || track?.type !== 'track') return [];
    const rest = clipAlternatives.value.filter((item) => snapshotKey(item) !== snapshotKey(video));
    if (!rest.length) return [];
    return [video, ...rest];
  });

  async function pick(video: VideoSnapshot) {
    const track = current.value;
    const playing = clipPlaybackVideo.value;
    if (!track || track.type !== 'track' || busy.value) return;
    if (playing && snapshotKey(playing) === snapshotKey(video)) return;
    if (online.isOnline === false) return;
    busy.value = true;
    try {
      await bindVideo(track, video);
      player.noteVideoBound(track);
    } catch (cause) {
      if (!isOfflineError(cause)) {
        toast.show(cause instanceof Error ? cause.message : 'Не удалось привязать видео', '', true);
      }
    } finally {
      busy.value = false;
    }
  }

  return { choices, currentId, busy, pick };
}
