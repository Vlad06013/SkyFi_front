import { defineStore } from 'pinia';
import { ref, watch } from 'vue';
import { App } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import * as devicesApi from '@/api/devices';
import * as identity from '@/lib/device';
import { useAuthStore } from '@/stores/auth';
import { useOnlineStore } from '@/stores/online';
import type { PlayerDevice } from '@/types';

export const useDevicesStore = defineStore('devices', () => {
  /** Все устройства-сессии пользователя: офлайн помечается is_online (api.md §4). */
  const devices = ref<PlayerDevice[]>([]);
  /** Список хоть раз успешно загружен (сид) — до этого «новое устройство» по сокету не отличить. */
  const loaded = ref(false);
  /** Постоянный uuid этого устройства — единственный его идентификатор на проводе:
   *  подпись команд (origin_device_id) и эхо-глушение (api.md §1.6). Локальный,
   *  сервер узнаёт его из тела device при login/register/QR. */
  const myDeviceUuid = ref<string | null>(null);
  /**
   * Устройство-сессия известна серверу: токен выдан привязанным к устройству
   * (login/register/QR, api.md §3), значит пока мы залогинены — сессия есть.
   * Регистрировать нечего: роута создания устройства больше нет.
   */
  const registered = ref(false);

  /** Ленивый первичный GET списка для шита устройств. */
  async function ensure() {
    if (loaded.value) return;
    await refresh();
  }

  /**
   * Форс-рефетч списка сессий: открытие шита устройств, старт сессии,
   * сверка после playback.device.disconnected. Свежесть — только GET'ом:
   * автопротухания списка на бэке нет.
   */
  async function refresh() {
    try {
      devices.value = await devicesApi.fetchDevices();
      loaded.value = true;
    } catch {
      /* список догрузится при следующем открытии шита */
    }
  }

  // --- Мутации списка: общие для ответов API и сокет-ивентов playback.device.*
  // Признака «активности» у устройства нет (api.md §4): активное определяется
  // только state.active_device_id плеера (stores/player.applyActiveDevice).

  /**
   * Сид без запроса: тот же список сессий приезжает в state.devices ответа
   * GET /player и каждого broadcast'а (api.md §5/§17) — плеер применяет его
   * сюда. Отдельный GET нужен только странице/шиту устройств (refresh).
   */
  function applyServerDevices(list: PlayerDevice[]) {
    devices.value = list;
    loaded.value = true;
  }

  function applyConnected(device: PlayerDevice) {
    const index = devices.value.findIndex((item) => item.device_uuid === device.device_uuid);
    if (index >= 0) devices.value[index] = device;
    else devices.value = [...devices.value, device];
  }

  /**
   * playback.device.disconnected (api.md §17) шлётся и при logout/удалении
   * сессии, и при офлайне по сокету — по пейлоаду их не отличить. Помечаем
   * устройство офлайн и сверяем список с бэком: удалённая сессия пропадёт,
   * флап сокета останется с серверным is_online.
   */
  function applyDisconnected(deviceUuid: string) {
    devices.value = devices.value.map((device) =>
      device.device_uuid === deviceUuid ? { ...device, is_online: false } : device,
    );
    void refresh();
  }

  // --- Сессия: устройство привязано к токену при выдаче (api.md §3/§4).
  // Онлайн держит подписка realtime на device.{uuid} (presence, api.md §17);
  // heartbeat-роута и POST-регистрации больше нет.

  async function ensureMyDevice(): Promise<string | null> {
    if (myDeviceUuid.value) return myDeviceUuid.value;
    const stored = await identity.ensureDevice();
    myDeviceUuid.value = stored.uuid;
    return stored.uuid;
  }

  /**
   * Команды плеера идут только с известным uuid. uuid — локальный (генерим
   * сами), сессия создана логином: сети здесь нет, только гидратация uuid.
   * false — разлогинены: команда не уйдёт (devices неизвестно серверу).
   */
  async function ensurePresence(): Promise<boolean> {
    if (!useAuthStore().isAuthed) return false;
    await ensureMyDevice();
    registered.value = true;
    return true;
  }

  /** Выход из сессии: чистим состояние, локальный uuid остаётся в Preferences. */
  function reset() {
    devices.value = [];
    loaded.value = false;
    myDeviceUuid.value = null;
    registered.value = false;
  }

  /**
   * Привязка к сессии и сети. Залогинены + онлайн → uuid гидрируется, сессия
   * помечается живой; список сессий приезжает с плеерным стейтом, отдельного
   * запроса нет. Разлогин → reset. Возврат приложения на экран перечитывает
   * список (пока спали, сессии могли измениться).
   */
  function bindPresence() {
    const auth = useAuthStore();
    const online = useOnlineStore();
    watch(
      [() => auth.isAuthed, () => online.isOnline],
      ([authed, isOnline]) => {
        if (authed && isOnline === true) {
          registered.value = true;
          void ensureMyDevice();
          // Список сессий НЕ рефетчим: тот же список приезжает в state.devices
          // ответа GET /player (resync рядом) — applyServerDevices сидит его.
        } else if (!authed) {
          reset();
        }
      },
      { immediate: true },
    );

    if (!Capacitor.isNativePlatform()) return;
    // Листенер живёт весь жизненный цикл приложения — ссылку не храним.
    void App.addListener('appStateChange', ({ isActive }) => {
      if (!isActive) return;
      if (!useAuthStore().isAuthed || useOnlineStore().isOnline !== true) return;
      void refresh();
    });
  }

  return {
    devices,
    loaded,
    myDeviceUuid,
    registered,
    ensure,
    ensurePresence,
    refresh,
    applyConnected,
    applyDisconnected,
    applyServerDevices,
    reset,
    bindPresence,
  };
});
