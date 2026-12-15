import { Capacitor } from '@capacitor/core';
import { CapacitorUpdater } from '@capgo/capacitor-updater';
import { defineStore } from 'pinia';
import { computed, ref, watch } from 'vue';
import { fetchAppUpdate } from '@/api/app-updates';
import { isOfflineError } from '@/api/http';
import {
  downloadApk,
  installDownloadedApk,
  isApkInstallerAvailable,
  onApkDownloadProgress,
} from '@/lib/apk-installer';
import { BUNDLE_VERSION } from '@/lib/bundle-version';
import { openExternalUrl } from '@/lib/external-url';
import { getShellInfo, shellPlatform } from '@/lib/shell-info';
import { useAuthStore } from '@/stores/auth';
import { useOnlineStore } from '@/stores/online';
import { useToastStore } from '@/stores/toast';
import type { AppUpdatePayload } from '@/types/app-update';

function errorDetail(error: unknown): string {
  const message = error instanceof Error
    ? error.message
    : typeof error === 'string'
      ? error
      : error && typeof error === 'object' && 'message' in error && typeof error.message === 'string'
        ? error.message
        : '';
  return message.replace(/https?:\/\/\S+/g, (url) => {
    try {
      const parsed = new URL(url);
      return `${parsed.origin}${parsed.pathname}`;
    } catch {
      return 'ссылка';
    }
  });
}

export const useAppUpdateStore = defineStore('app-update', () => {
  const inApk = Capacitor.isNativePlatform();
  const checking = ref(false);
  const downloading = ref(false);
  const progress = ref(0);
  const promptOpen = ref(false);
  const pending = ref<AppUpdatePayload | null>(null);
  const bundleId = ref<string | null>(null);
  /** Версия оболочки (APK) из нативного слоя; до ответа — null. */
  const shell = ref<string | null>(null);

  const ready = computed(() => bundleId.value != null && pending.value != null);
  const mandatory = computed(() => pending.value?.mandatory === true);

  const idle = computed(() => {
    if (downloading.value) return `загрузка ${Math.round(progress.value)}%`;
    if (pending.value) {
      return pending.value.kind === 'apk' ? `APK ${pending.value.version}` : `бандл ${pending.value.version}`;
    }
    // Две версии рядом: обновление оболочки не двигает версию бандла.
    return shell.value ? `бандл ${BUNDLE_VERSION} · APK ${shell.value}` : `бандл ${BUNDLE_VERSION}`;
  });

  const promptTitle = computed(() => {
    const update = pending.value;
    if (!update) return 'Обновление';
    if (update.kind === 'apk') {
      return update.mandatory
        ? `Нужно обновление приложения ${update.version}`
        : `Обновить приложение до ${update.version}?`;
    }
    return update.mandatory ? `Нужно обновление ${update.version}` : `Обновить до ${update.version}?`;
  });

  const promptMessage = computed(() => {
    if (downloading.value) return `Загрузка ${Math.round(progress.value)}%`;
    return pending.value?.notes ?? '';
  });

  function fail(title: string, error?: unknown) {
    if (error !== undefined) console.error(title, error);
    useToastStore().show(title, error === undefined ? '' : errorDetail(error), true);
  }

  /** getInfo ходит в нативный мост и на холодном старте (особенно с
   *  применённым OTA-бандлом) может зависнуть: читаем через lib/shell-info
   *  (ретраи + кеш в Preferences), фолбэк на выдуманную версию убран —
   *  он давал ложные офферы оболочки (баг «APK обновил, оффер повторяется»). */
  async function check(manual = false) {
    if (!inApk) return;
    if (checking.value || downloading.value) {
      if (manual) useToastStore().show('Проверка уже идёт');
      return;
    }
    // Автопроверка (заход в настройки, pull-refresh) в офлайне бессмысленна
    // и шумит тостом «Не удалось проверить обновление» — офлайн и так виден
    // баннером. Ручная проверка кнопкой отвечает честно и в офлайне.
    if (!manual && useOnlineStore().isOnline === false) return;
    checking.value = true;
    try {
      const info = await getShellInfo();
      shell.value = info?.version ?? null;
      const update = await fetchAppUpdate(BUNDLE_VERSION, info?.version ?? null, shellPlatform(info?.appId));
      if (!update) {
        pending.value = null;
        bundleId.value = null;
        promptOpen.value = false;
        if (manual) {
          const who = info ? `бандл ${BUNDLE_VERSION} · APK ${info.version}` : `бандл ${BUNDLE_VERSION}`;
          useToastStore().show('Обновлений нет', who);
        }
        return;
      }
      if (pending.value?.version !== update.version) bundleId.value = null;
      pending.value = update;
      promptOpen.value = true;
    } catch (error) {
      if (manual || !isOfflineError(error)) fail('Не удалось проверить обновление', error);
    } finally {
      checking.value = false;
    }
  }

  /** Открыть APK снаружи: ссылку забирает браузер, дальше штатный
   *  установщик Android. Подпись пакета сверяет сам Android, поэтому sha256
   *  здесь не проверяем. Факт установки не отслеживаем — если оболочка
   *  осталась старой, оффер повторится при следующей проверке. */
  function installApkViaBrowser(update: AppUpdatePayload) {
    openExternalUrl(update.url);
    promptOpen.value = false;
    useToastStore().show('Скачивание APK', 'После загрузки открой файл и подтверди обновление');
  }

  /** APK скачиваем и ставим сами: нативный плагин качает в cacheDir с
   *  прогрессом и сверкой sha256, затем поднимает системный установщик
   *  через FileProvider (REQUEST_INSTALL_PACKAGES в манифесте). Старая
   *  оболочка без плагина — фолбэк на браузер. */
  async function installApk(update: AppUpdatePayload) {
    if (!(await isApkInstallerAvailable())) {
      installApkViaBrowser(update);
      return;
    }
    downloading.value = true;
    progress.value = 0;
    let events: { remove: () => Promise<void> } | undefined;
    try {
      events = await onApkDownloadProgress((percent) => {
        progress.value = percent;
      });
      await downloadApk({ url: update.url, sha256: update.sha256 });
    } catch (error) {
      fail('Не удалось скачать обновление', error);
      return;
    } finally {
      downloading.value = false;
      await events?.remove();
    }
    promptOpen.value = false;
    useToastStore().show('Обновление скачано', 'Подтверди установку в системном окне');
    try {
      await installDownloadedApk();
    } catch (error) {
      fail('Не удалось начать установку', error);
    }
  }

  async function download(update: AppUpdatePayload) {
    downloading.value = true;
    progress.value = 0;
    let events: { remove: () => Promise<void> } | undefined;
    try {
      events = await CapacitorUpdater.addListener('download', (state) => {
        progress.value = state.percent;
      });
      const bundle = await CapacitorUpdater.download({
        url: update.url,
        version: update.version,
        checksum: update.sha256,
      });
      bundleId.value = bundle.id;
      return true;
    } catch (error) {
      fail('Не удалось скачать обновление', error);
      return false;
    } finally {
      downloading.value = false;
      await events?.remove();
    }
  }

  async function accept() {
    const update = pending.value;
    if (!update || downloading.value) return;
    if (update.kind === 'apk') {
      await installApk(update);
      return;
    }
    if (!bundleId.value) {
      const ok = await download(update);
      if (!ok) return;
    }
    const id = bundleId.value;
    if (!id) return;
    try {
      await CapacitorUpdater.set({ id });
    } catch (error) {
      fail('Не удалось установить обновление', error);
      promptOpen.value = true;
    }
  }

  function dismiss() {
    if (mandatory.value) return;
    promptOpen.value = false;
  }

  /** После входа и возврата сети. До сессии запрос не уходит (эндпоинт с токеном). */
  function bind() {
    if (!inApk) return;
    // Версия оболочки — локальный нативный вызов, сети не надо: показываем сразу.
    void getShellInfo().then((info) => {
      shell.value = info?.version ?? null;
    });
    const auth = useAuthStore();
    const online = useOnlineStore();
    watch(
      () => [auth.isAuthed, online.isOnline] as const,
      ([authed, isOnline]) => {
        if (authed && isOnline) void check();
      },
      { immediate: true },
    );
  }

  return {
    inApk,
    checking,
    downloading,
    progress,
    promptOpen,
    pending,
    ready,
    mandatory,
    idle,
    promptTitle,
    promptMessage,
    check,
    accept,
    dismiss,
    bind,
  };
});
