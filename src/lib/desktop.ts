/** Мост десктопной оболочки (Electron): window.skyfiDesktop из
 *  desktop/preload.cjs. В браузере и в APK его нет — desktopApi() null. */
export interface DesktopBridge {
  /** Версии встроенного и применённого OTA-бандла + платформа сборки. */
  getInfo(): Promise<{
    platform: string | null;
    version: string;
    builtinVersion: string;
    bundleVersion: string | null;
  }>;
  /** Имя и платформа компьютера. */
  getDeviceInfo(): Promise<{
    name: string;
    platform: string;
  }>;
  /** Скачать OTA-бандл: нативное скачивание, сверка sha256, распаковка. */
  download(options: { url: string; sha256: string; version: string }): Promise<void>;
  /** Перезапуск приложения на скачанном бандле. */
  applyUpdate(): Promise<void>;
  /** Рендерер поднялся — подтверждение применённого OTA-бандла. */
  notifyAppReady(): Promise<void>;
  /** Открыть http(s)-ссылку в системном браузере. */
  openExternal(url: string): Promise<void>;
  /** Подписка на прогресс скачивания; возвращает отписку. */
  onProgress(listener: (percent: number) => void): Promise<() => void>;
}

export function desktopApi(): DesktopBridge | null {
  if (typeof window === 'undefined') return null;
  return (window as unknown as { skyfiDesktop?: DesktopBridge }).skyfiDesktop ?? null;
}

/** Канал обновлений этой сборки (api.md §19): бэк передаёт в сборку
 *  APP_UPDATE_PLATFORM; локально — dev-канал по умолчанию. */
export function desktopPlatform(): string {
  return import.meta.env.APP_UPDATE_PLATFORM ?? 'ubuntu-dev';
}
