import { defineComponent } from 'vue';
import AppBar from '@/components/AppBar/AppBar.vue';
import YandexCard from '@/components/YandexCard/YandexCard.vue';
import YoutubeCard from '@/components/YoutubeCard/YoutubeCard.vue';
import { usePageRefresh } from '@/composables/usePageRefresh';
import { useYandexStore } from '@/stores/yandex';
import { useYoutubeStore } from '@/stores/youtube';

export default defineComponent({
  name: 'SettingsAccountsPage',
  components: { AppBar, YandexCard, YoutubeCard },
  setup() {
    const yandex = useYandexStore();
    const youtube = useYoutubeStore();
    usePageRefresh(() =>
      Promise.all([yandex.refresh().catch(() => undefined), youtube.refresh().catch(() => undefined)]),
    );
    return {};
  },
});
