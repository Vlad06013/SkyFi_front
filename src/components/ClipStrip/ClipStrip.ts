import { defineComponent, type PropType } from 'vue';
import CoverSlot from '@/components/CoverSlot/CoverSlot.vue';
import { resolveUrl } from '@/lib/endpoints';
import { snapshotKey } from '@/player/core/transitions';
import type { VideoSnapshot } from '@/types';

export default defineComponent({
  name: 'ClipStrip',
  components: { CoverSlot },
  props: {
    videos: { type: Array as PropType<VideoSnapshot[]>, required: true },
    currentId: { type: String, default: '' },
    busy: { type: Boolean, default: false },
  },
  emits: ['pick', 'activity'],
  setup(props, { emit }) {
    function keyOf(video: VideoSnapshot) {
      return snapshotKey(video);
    }

    function isOn(video: VideoSnapshot) {
      return keyOf(video) === props.currentId;
    }

    function pick(video: VideoSnapshot) {
      if (props.busy || isOn(video)) return;
      emit('pick', video);
    }

    return { resolveUrl, keyOf, isOn, pick };
  },
});
