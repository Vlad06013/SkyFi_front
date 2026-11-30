import { computed, defineComponent, type PropType } from 'vue';
import BindPicker from '@/components/BindPicker/BindPicker.vue';
import EntityMenu from '@/components/EntityMenu/EntityMenu.vue';
import MediaActionSheet from '@/components/MediaActionSheet/MediaActionSheet.vue';
import type { MediaSheet, MenuEntity, MenuItem } from '@/lib/media-menu';

export default defineComponent({
  name: 'MediaOverlays',
  components: { BindPicker, EntityMenu, MediaActionSheet },
  props: {
    open: { type: Boolean, required: true },
    top: { type: Number, required: true },
    right: { type: Number, required: true },
    items: { type: Array as PropType<MenuItem[]>, required: true },
    sheet: { type: String as PropType<MediaSheet>, default: null },
    entity: { type: Object as PropType<MenuEntity>, required: true },
  },
  emits: ['close', 'action', 'update:sheet'],
  setup(props, { emit }) {
    const bindMode = computed(() =>
      props.sheet === 'bind-track' || props.sheet === 'bind-video' ? props.sheet : null,
    );
    return { emit, bindMode };
  },
});
