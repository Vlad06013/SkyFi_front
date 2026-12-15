import { Capacitor } from '@capacitor/core';
import { App as CapacitorApp } from '@capacitor/app';
import { CapacitorUpdater } from '@capgo/capacitor-updater';
import { createApp } from 'vue';
import { createPinia } from 'pinia';
import { IonicVue } from '@ionic/vue';

import App from './App.vue';
import router from './router';
import { onUnauthorized } from '@/api/http';
import { bindSessionRealtime, restartRealtime } from '@/realtime';
import { useAudioPlayback } from '@/player/drivers/audio/audio-driver';
import { createAudioDriver, setAudioDriverEvents } from '@/player/drivers/audio/audio-driver';
import { createVideoDriver, setVideoDriverEvents } from '@/player/drivers/video/video-driver';
import { combineDrivers } from '@/player/drivers/types';
import { bindMediaKeys } from '@/player/adapters/media-keys';
import { bindMediaSession } from '@/player/adapters/media-session';
import { bindPlayerOutput } from '@/player/drivers/output';
import { bindPlayerDispatcher, createDispatcher } from '@/player/runtime/dispatcher';
import { isOfflinePlayback, isOfflinePlayable } from '@/player/runtime/session';
import { useStreamPrefetch } from '@/composables/useStreamPrefetch';
import { getClipVideoElement } from '@/player/drivers/elements';
import { useVideoPlayback } from '@/player/drivers/video/video-driver';
import { useClipResolve } from '@/player/runtime/clips/resolve';
import { useAuthStore } from '@/stores/auth';
import { useAppStore } from '@/stores/app';
import { useDevicesStore } from '@/stores/devices';
import { useOnlineStore } from '@/stores/online';
import { bindImageRetry } from '@/lib/image-retry';
import { recordNetEvent } from '@/lib/net-log';
import { initPushNotifications } from '@/lib/push';
import { endpointReady } from '@/lib/endpoints';
import { hydrateStreamCache } from '@/lib/stream-url-cache';
import { useDownloadsStore } from '@/stores/downloads';
import { useLayoutStore } from '@/stores/layout';
import { usePlayerStore } from '@/stores/player';

import '@ionic/vue/css/core.css';
import '@ionic/vue/css/normalize.css';
import '@ionic/vue/css/structure.css';

import './styles/tokens.css';
import './styles/kit.css';
import './styles/base.css';
import './styles/app.css';
import './styles/adaptive.css';
import './styles/layout-phone.css';
import './styles/layout-tv.css';
import './styles/layout-car.css';

if (Capacitor.isNativePlatform()) {
  // Битый бандл без этого отката плагин откатит сам. Звать до сети:
  // таймаут плагина короткий, bootstrap его не ждёт.
  void CapacitorUpdater.notifyAppReady().catch((error: unknown) => {
    console.error('notifyAppReady', error);
  });
}

if (Capacitor.getPlatform() === 'android') {
  // Пока нативный инсет не доехал, верхний край не должен сидеть на батарее.
  // Точное значение потом пишет MainActivity в те же переменные.
  document.documentElement.style.setProperty('--safe-top', '32px');
  document.documentElement.style.setProperty('--safe-bottom', '24px');
}

const app = createApp(App);
const pinia = createPinia();

app.use(pinia);
app.use(IonicVue, { mode: 'md' });
app.use(router);

onUnauthorized(() => {
  const auth = useAuthStore(pinia);
  void auth.reset().then(() => router.replace('/login'));
});

const appStore = useAppStore(pinia);
// Профиль интерфейса — до первого кадра, иначе магнитола мигнёт телефоном.
void useLayoutStore(pinia)
  .hydrate()
  .finally(() => {
    app.mount('#app');
    // До первого запроса: домашний Wi‑Fi не открывает внешний адрес бэка.
    // Гвард роутера ждёт ту же promise (endpointReady) — двойного ipify нет.
    void endpointReady().finally(() => {
      const online = useOnlineStore(pinia);
      // Мёртвый бэк: офлайн сразу по зонду, не ждём ~15 с таймаутов сокета (баг 14).
      void online.probeAtStartup();
      void appStore.bootstrap().finally(async () => {
        // Session-scoped сервисы: presence устройства + сокеты (сокет же — источник онлайн-стейта).
        useDevicesStore(pinia).bindPresence();
        bindSessionRealtime();
        // Жизненный цикл в журнале: разбор «что приложение делало в фоне»
        // (закачка в фоне читается по событиям вокруг паузы/разблокировки).
        void CapacitorApp.addListener('appStateChange', ({ isActive }) => {
          recordNetEvent('app-state', isActive ? 'активно' : 'свернуто');
        });
        online.setReconnectHandler(restartRealtime);
        // Свежесть сессии отдельно не проверяем: handshake сокета идёт с
        // токеном, а любой запрос с протухшим токеном → 401 → onUnauthorized
        // выше сносит сессию. Профиль свежим делаем лениво — при входе
        // на страницу «Профиль» (restoreSession({refresh: true}) там).
        // Ссылки get-url из прошлой сессии — до движка, иначе он запросит текущий трек заново.
        await hydrateStreamCache();
        await useDownloadsStore(pinia).hydrate();
        // Плеер: серверное состояние + реконнект-рефетч + аудио-движок.
        usePlayerStore(pinia).bindServerPlayback();
        useAudioPlayback();
        // Диспетчер ядра: эффекты ядра исполняются через PlaybackDriver'ы
        // (аудио+видео в маршрутизаторе); факты элемента доходят до ядра.
        // Команды стора переключаются по одной (seek/restart/транспорт —
        // уже через ядро; play — зеркалирование).
        const playerStore = usePlayerStore(pinia);
        const dispatcher = createDispatcher({
          core: {
            isOffline: () => isOfflinePlayback(),
            isPlayableOffline: (snapshot) => isOfflinePlayable(snapshot),
            rollId: () => crypto.randomUUID(),
          },
          driver: combineDrivers(createAudioDriver(), createVideoDriver()),
          onCommand: (command) => {
            // Факт ended с элемента: стор пропускает сессионные гейты
            // (возврат в волну / офлайн-фолбэк) и передаёт track-ended ядру.
            if (command.type === 'track-ended') playerStore.handleTrackEnded();
          },
          onPlayIntent: (snapshot, source, position) => {
            // Ядро выбрало снапшот для игры (переход по ended) — исполняем
            // через серверную координацию стора (локальный старт + /play).
            void playerStore.playSnapshot(snapshot, source, { rollSeed: false, position });
          },
          onLoadContext: (source, contextRef, reason) => {
            // Конец контекста: стор расширяет страницу/станцию волны или
            // уходит в фолбэк избранного.
            void playerStore.handleLoadContext(source, contextRef, reason);
          },
        });
        bindPlayerDispatcher(dispatcher);
        setAudioDriverEvents((event) => dispatcher.handleDriverEvent(event));
        setVideoDriverEvents((event) => dispatcher.handleDriverEvent(event));
        if (import.meta.env.DEV) {
          (window as unknown as { __playerDispatcher: typeof dispatcher }).__playerDispatcher = dispatcher;
        }
        // Факт звука для тестов «до звука» и будущего эквалайзера.
        bindPlayerOutput();
        bindMediaKeys();
        // Нативная медиасессия: foreground-service, иначе фон глушит звук.
        bindMediaSession();
        useVideoPlayback();
        // Резолв «трек → клип» (api.md §8): после видео-движка — порядок
        // вотчеров резолв до подъёма потоков.
        useClipResolve();
        // Предзагрузка stream URL: 2 трека вперёд/назад, только на активном (§9).
        useStreamPrefetch();
        // Картинки, упавшие в офлайне, догружаем на возврате сети.
        bindImageRetry();
        // FCM: каналы chat/friends, токен на бэк, тап в чат или профиль заявки.
        initPushNotifications(router);
        // DEV-диагностика: доступ из консоли (window.__player/__devices/__clipVideo).
        if (import.meta.env.DEV) {
          (window as unknown as { __player: ReturnType<typeof usePlayerStore> }).__player = usePlayerStore(pinia);
          (window as unknown as { __devices: ReturnType<typeof useDevicesStore> }).__devices = useDevicesStore(pinia);
          (window as unknown as { __clipVideo: () => HTMLVideoElement | null }).__clipVideo = () =>
            getClipVideoElement();
        }
      });
    });
  });
