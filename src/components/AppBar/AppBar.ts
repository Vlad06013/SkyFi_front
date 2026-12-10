import { defineComponent } from 'vue';
import { useRouter } from 'vue-router';

export default defineComponent({
  name: 'AppBar',
  props: {
    title: { type: String, default: '' },
    back: { type: Boolean, default: false },
  },
  setup() {
    const router = useRouter();

    function goBack() {
      router.back();
    }

    return { goBack };
  },
});
