import { createRouter, createWebHistory } from '@ionic/vue-router';
import type { RouteRecordRaw } from 'vue-router';
import { useAuthStore } from '@/stores/auth';
import { useAppStore } from '@/stores/app';
import { endpointReady } from '@/lib/endpoints';
import TabsLayout from '@/layouts/TabsLayout/TabsLayout.vue';
import Home from '@/pages/Home/Home.vue';
import SearchV2 from '@/pages/SearchV2/SearchV2.vue';
import Library from '@/pages/Library/Library.vue';
import Friends from '@/pages/Friends/Friends.vue';
import Friend from '@/pages/Friend/Friend.vue';
import Chats from '@/pages/Chats/Chats.vue';
import Chat from '@/pages/Chat/Chat.vue';
import SettingsProfile from '@/pages/SettingsProfile/SettingsProfile.vue';
import SettingsDevices from '@/pages/SettingsDevices/SettingsDevices.vue';
import SettingsAccounts from '@/pages/SettingsAccounts/SettingsAccounts.vue';
import SettingsApp from '@/pages/SettingsApp/SettingsApp.vue';
import Playlist from '@/pages/Playlist/Playlist.vue';
import Album from '@/pages/Album/Album.vue';
import Artist from '@/pages/Artist/Artist.vue';
import Login from '@/pages/Login/Login.vue';
import QrConfirm from '@/pages/QrConfirm/QrConfirm.vue';
import WaveLab from '@/pages/WaveLab/WaveLab.vue';

const routes: RouteRecordRaw[] = [
  {
    path: '/login',
    name: 'login',
    component: Login,
    meta: { guestOnly: true },
  },
  {
    path: '/qr-confirm',
    name: 'qr-confirm',
    component: QrConfirm,
    meta: { requiresAuth: true },
  },
  {
    path: '/',
    component: TabsLayout,
    meta: { requiresAuth: true },
    children: [
      { path: '', redirect: '/home' },
      { path: 'home', name: 'home', component: Home },
      { path: 'search', name: 'search', component: SearchV2 },
      { path: 'library', name: 'library', component: Library },
      { path: 'friends', name: 'friends', component: Friends },
      { path: 'friends/:id', name: 'friend', component: Friend },
      { path: 'chats', name: 'chats', component: Chats },
      { path: 'chats/:id', name: 'chat', component: Chat },
      { path: 'settings', redirect: '/home' },
      { path: 'settings/profile', name: 'settings-profile', component: SettingsProfile },
      { path: 'settings/devices', name: 'settings-devices', component: SettingsDevices },
      { path: 'settings/accounts', name: 'settings-accounts', component: SettingsAccounts },
      { path: 'settings/app', name: 'settings-app', component: SettingsApp },
      { path: 'playlist/:source/:id', name: 'playlist', component: Playlist },
      { path: 'album/:source/:id', name: 'album', component: Album },
      { path: 'artist/:source/:id', name: 'artist', component: Artist },
    ],
  },
  {
    path: '/wave-lab',
    name: 'wave-lab',
    component: WaveLab,
  },
  { path: '/:pathMatch(.*)*', redirect: '/home' },
];

export function createAppRouter() {
  const router = createRouter({
    history: createWebHistory(import.meta.env.BASE_URL),
    routes,
  });

  router.beforeEach(async (to) => {
    // Решаем только после бутстрэпа: иначе гость до восстановления
    // сессии мелькнёт на /login, а залогиненный — споткнётся о гвард.
    const appStore = useAppStore();
    if (appStore.phase !== 'ready') {
      // Сначала пара адресов (main.ts ждёт её же): запросы страницы,
      // свежесмонтированной гвардом, не должны уйти на дефолтный WAN.
      await endpointReady();
      await appStore.bootstrap();
    }

    const auth = useAuthStore();
    const needsAuth = to.matched.some((record) => record.meta.requiresAuth);

    if (needsAuth && !auth.isAuthed) {
      return { path: '/login', query: { redirect: to.fullPath } };
    }

    if (to.meta.guestOnly && auth.isAuthed) {
      return '/home';
    }

    return true;
  });

  return router;
}

export default createAppRouter();
