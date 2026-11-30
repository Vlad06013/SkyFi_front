import { computed, defineComponent, ref, watch } from 'vue';
import CoverMark from '@/components/CoverMark/CoverMark.vue';

/** Картинка обложки, а если её нет или она не открылась — чёрный знак. */
export default defineComponent({
  name: 'CoverSlot',
  components: { CoverMark },
  props: {
    src: { type: String, default: '' },
  },
  setup(props) {
    const broken = ref(false);
    watch(
      () => props.src,
      () => {
        broken.value = false;
      },
    );
    const shown = computed(() => props.src !== '' && !broken.value);
    return { broken, shown };
  },
});
