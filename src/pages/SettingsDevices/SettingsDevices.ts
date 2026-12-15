import { computed, defineComponent, onActivated, ref } from 'vue';
import { useRouter } from 'vue-router';
import { storeToRefs } from 'pinia';
import AppBar from '@/components/AppBar/AppBar.vue';
import AppConfirm from '@/components/AppConfirm/AppConfirm.vue';
import QrScannerSheet from '@/components/QrScannerSheet/QrScannerSheet.vue';
import SettingRow from '@/components/SettingRow/SettingRow.vue';
import { usePageRefresh } from '@/composables/usePageRefresh';
import { removeDevice } from '@/api/devices';
import { useAuthStore } from '@/stores/auth';
import { useDevicesStore } from '@/stores/devices';
import { useLayoutStore } from '@/stores/layout';
import { useOnlineStore } from '@/stores/online';
import { usePlayerStore } from '@/player/runtime/store';
import { useToastStore } from '@/stores/toast';
import type { DeviceType, PlayerDevice } from '@/types';

const TYPE_LABELS: Record<DeviceType, string> = {
  phone: 'телефон',
  computer: 'компьютер',
  car: 'магнитола',
  tv: 'ТВ',
};

export default defineComponent({
  name: 'SettingsDevicesPage',
  components: { AppBar, AppConfirm, QrScannerSheet, SettingRow },
  setup() {
    const router = useRouter();
    const auth = useAuthStore();
    const toast = useToastStore();
    const devices = useDevicesStore();
    const { devices: list, myDeviceUuid } = storeToRefs(devices);
    const activeDeviceId = computed(() => usePlayerStore().state.active_device_id);
    const isTv = computed(() => useLayoutStore().profile === 'tv');
    const online = useOnlineStore();
    const isOffline = computed(() => online.isOnline === false);

    // Список сессий: свежесть — только GET'ом (api.md §4).
    usePageRefresh(() => devices.ensure());
    onActivated(() => {
      void devices.ensure();
    });

    const scanOpen = ref(false);

    function openScanner() {
      if (isOffline.value) return;
      scanOpen.value = true;
    }

    function onScanned(code: string) {
      scanOpen.value = false;
      void router.push({ path: '/qr-confirm', query: { code } });
    }

    // --- Выход с устройства: удаление сессии (api.md §4). Бэк сносит
    // устройство и его токен; своё устройство — дополнительно чистим
    // локальную сессию и уходим на логин.
    const confirmUuid = ref<string | null>(null);
    const exiting = ref(false);

    const confirmDevice = computed(
      () => list.value.find((device) => device.device_uuid === confirmUuid.value) ?? null,
    );

    function askExit(device: PlayerDevice) {
      if (isOffline.value || exiting.value) return;
      confirmUuid.value = device.device_uuid;
    }

    async function exit() {
      const device = confirmDevice.value;
      if (!device || exiting.value) return;
      if (!(await devices.ensurePresence()) || !myDeviceUuid.value) {
        toast.show('Нет соединения с сервером', '', true);
        confirmUuid.value = null;
        return;
      }
      exiting.value = true;
      try {
        await removeDevice(device.device_uuid, {
          origin_device_id: myDeviceUuid.value,
          command_id: crypto.randomUUID(),
        });
        confirmUuid.value = null;
        if (device.device_uuid === myDeviceUuid.value) {
          await auth.reset();
          await router.replace('/login');
          return;
        }
        devices.applyDisconnected(device.device_uuid);
        toast.show(device.name, 'устройство вышло из аккаунта');
      } catch (error) {
        confirmUuid.value = null;
        toast.show(error instanceof Error ? error.message : 'Не удалось выйти с устройства', '', true);
      } finally {
        exiting.value = false;
      }
    }

    function typeLabel(type: DeviceType) {
      return TYPE_LABELS[type] ?? type;
    }

    return {
      list,
      loaded: computed(() => devices.loaded),
      myDeviceUuid,
      activeDeviceId,
      isTv,
      isOffline,
      scanOpen,
      openScanner,
      onScanned,
      confirmUuid,
      confirmDevice,
      exiting,
      askExit,
      exit,
      typeLabel,
    };
  },
});
