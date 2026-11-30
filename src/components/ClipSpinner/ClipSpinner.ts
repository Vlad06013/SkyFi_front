import { defineComponent } from 'vue';

export default defineComponent({
  name: 'ClipSpinner',
  props: {
    percent: { default: null as number | null },
  },
});
