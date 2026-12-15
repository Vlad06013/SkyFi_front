import { computed, defineComponent, onActivated, ref } from 'vue';
import { storeToRefs } from 'pinia';
import AppBar from '@/components/AppBar/AppBar.vue';
import AppConfirm from '@/components/AppConfirm/AppConfirm.vue';
import AppSheet from '@/components/AppSheet/AppSheet.vue';
import SeekBar from '@/components/SeekBar/SeekBar.vue';
import SettingRow from '@/components/SettingRow/SettingRow.vue';
import { downloadInstaller, resolvedAppDownloads, type AppDownloadItem } from '@/lib/app-downloads';
import { useAppUpdateStore } from '@/stores/app-update';
import { useDownloadsStore } from '@/stores/downloads';
import { useLayoutStore } from '@/stores/layout';
import { useOnlineStore } from '@/stores/online';
import { usePlayerStore } from '@/player/runtime/store';
import { useToastStore } from '@/stores/toast';
import type { LayoutProfile } from '@/lib/layout-profile';
import { clearNetLog, formatNetLog, netEventLabel, netLog, type NetLogEntry } from '@/lib/net-log';

export default defineComponent({
  name: 'SettingsAppPage',
  components: { AppBar, AppConfirm, AppSheet, SeekBar, SettingRow },
  setup() {
    const toast = useToastStore();
    const { volume } = storeToRefs(usePlayerStore());

    const sheet = ref<'download' | 'netlog' | null>(null);

    // --- Скачивание приложения (браузер): установщики с бэка (api.md §19)
    const downloadGroups = computed(resolvedAppDownloads);
    function downloadBuild(item: AppDownloadItem) {
      sheet.value = null;
      downloadInstaller(item.path);
    }

    // --- Обновление: в APK/десктопе — check OTA, в браузере — скачивание выше.
    const updates = useAppUpdateStore();
    const { idle: updateIdle, ready: updateReady, checking: updateChecking, downloading: updateDownloading } =
      storeToRefs(updates);
    // Страница живёт в keep-alive: onActivated — каждый заход, не только первый.
    onActivated(() => {
      void updates.check();
    });
    async function checkUpdate() {
      if (isOffline.value) return;
      await updates.check(true);
    }

    // --- Интерфейс
    const layout = useLayoutStore();
    const { profile: layoutProfile, options: layoutOptions } = storeToRefs(layout);
    async function setLayout(next: LayoutProfile) {
      await layout.setProfile(next);
    }

    // Офлайн (баг 25): проверка обновлений требует сети.
    const online = useOnlineStore();
    const isOffline = computed(() => online.isOnline === false);

    // --- Скачанное
    const downloads = useDownloadsStore();
    const { items: downloadedItems, downloadedBytes } = storeToRefs(downloads);
    const hasDownloads = computed(() => downloadedItems.value.length > 0);
    const downloadedSize = computed(() => formatBytes(downloadedBytes.value));
    const confirmClear = ref(false);

    function formatBytes(bytes: number): string {
      if (bytes < 1024 * 1024) {
        const kb = Math.max(1, Math.round(bytes / 1024));
        return `${kb} КБ`;
      }
      const mb = bytes / (1024 * 1024);
      if (mb < 1024) return `${mb.toFixed(1).replace('.', ',')} МБ`;
      const gb = mb / 1024;
      return `${gb.toFixed(1).replace('.', ',')} ГБ`;
    }

    function askClearDownloads() {
      if (!hasDownloads.value) return;
      confirmClear.value = true;
    }

    async function clearDownloads() {
      confirmClear.value = false;
      await downloads.clearDownloads();
      toast.show('Скачанное', 'удалено');
    }

    // Журнал сетевых событий (коннекты/разрывы сокета, переходы
    // онлайн-стейта) — новые сверху: флап ловим на устройстве,
    // консоль WebView недоступна.
    const netlog = computed(() => [...netLog.value].reverse());

    function netlogTime(at: number) {
      const date = new Date(at);
      const pad = (value: number) => String(value).padStart(2, '0');
      return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
    }

    function netlogStatus(entry: NetLogEntry) {
      return entry.transition ?? netEventLabel(entry.event);
    }

    async function copyNetlog() {
      try {
        await navigator.clipboard.writeText(formatNetLog(netLog.value));
        toast.show('Диагностика', 'журнал скопирован');
      } catch {
        toast.show('Не удалось скопировать журнал', '', true);
      }
    }

    function clearNetlog() {
      clearNetLog();
    }

    return {
      volume,
      sheet,
      inApk: updates.inApk,
      updatesEnabled: updates.updatesEnabled,
      updateIdle,
      updateReady,
      updateBusy: computed(() => updateChecking.value || updateDownloading.value),
      checkUpdate,
      hasDownloads,
      downloadedSize,
      confirmClear,
      askClearDownloads,
      clearDownloads,
      downloadGroups,
      downloadBuild,
      layoutProfile,
      layoutOptions,
      setLayout,
      isOffline,
      netlog,
      netlogTime,
      netlogStatus,
      copyNetlog,
      clearNetlog,
    };
  },
});
