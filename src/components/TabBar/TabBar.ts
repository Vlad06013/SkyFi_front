import { computed, defineComponent, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import AppSheet from '@/components/AppSheet/AppSheet.vue';
import SettingRow from '@/components/SettingRow/SettingRow.vue';
import { useFriendsStore } from '@/stores/friends';
import { useLayoutStore } from '@/stores/layout';

export default defineComponent({
  name: 'TabBar',
  components: { AppSheet, SettingRow },
  setup() {
    const friends = useFriendsStore();
    const isTv = computed(() => useLayoutStore().profile === 'tv');
    const tabs = computed(() => {
      const items = [
        { id: 'home', to: '/home', label: 'Главная', badge: false },
        { id: 'search', to: '/search', label: 'Поиск', badge: false },
        { id: 'library', to: '/library', label: 'Моё', badge: false },
        { id: 'friends', to: '/friends', label: 'Друзья', badge: friends.incoming.length > 0 },
        // Настройки — не роут: открывают шит-меню с четырьмя секциями.
        { id: 'settings', to: '', label: 'Настройки', badge: false },
      ];
      return isTv.value ? items.filter((item) => item.id !== 'friends') : items;
    });

    const route = useRoute();
    const router = useRouter();

    const menuOpen = ref(false);
    const menuItems = [
      { id: 'profile', to: '/settings/profile', label: 'Профиль', hint: 'имя, фото, сброс пароля' },
      { id: 'devices', to: '/settings/devices', label: 'Устройства', hint: 'входы, QR, выход с устройств' },
      { id: 'accounts', to: '/settings/accounts', label: 'Аккаунты', hint: 'Яндекс Музыка и YouTube' },
      { id: 'app', to: '/settings/app', label: 'Приложение', hint: 'звук, интерфейс, обновление' },
    ];

    function openSettings() {
      menuOpen.value = true;
    }

    function goSettings(to: string) {
      menuOpen.value = false;
      void router.push(to);
    }

    function isOn(to: string) {
      if (!to) return false;
      if (to === '/library') {
        return (
          route.path === '/library' ||
          route.path.startsWith('/playlist/') ||
          route.path.startsWith('/album/') ||
          route.path.startsWith('/artist/')
        );
      }
      return route.path === to || route.path.startsWith(`${to}/`);
    }

    return { tabs, isOn, isTv, menuOpen, menuItems, openSettings, goSettings };
  },
});
