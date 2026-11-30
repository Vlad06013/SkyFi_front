import { defineComponent } from 'vue';
import ContextMenu from '@/components/ContextMenu/ContextMenu.vue';

export default defineComponent({
  name: 'ClipLikeMenu',
  components: { ContextMenu },
  props: {
    open: { type: Boolean, required: true },
    top: { type: Number, required: true },
    right: { type: Number, required: true },
    trackLiked: { type: Boolean, required: true },
    videoLiked: { type: Boolean, required: true },
  },
  emits: {
    close: () => true,
    pick: (_side: 'track' | 'video') => true,
  },
  setup(_props, { emit }) {
    return { emit };
  },
});
