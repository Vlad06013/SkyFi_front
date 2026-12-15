import { registerPlugin, type PluginListenerHandle } from '@capacitor/core';

interface ApkInstallerStatus {
  ok: boolean;
}

interface ApkInstallerNative {
  /** Заглушка-зонд: резолвится, только если нативный плагин на месте.
   *  У старой оболочки (OTA-бандл на прежнем нативе) вызов падает
   *  «not implemented» — тогда скачивание отдаём браузеру. */
  status(): Promise<ApkInstallerStatus>;
  /** Скачать APK нативным потоком в cacheDir: .part → переименование,
   *  сверка sha256. Прогресс — ивентами 'progress'. */
  download(options: { url: string; sha256: string }): Promise<void>;
  /** Открыть скачанный APK системным установщиком (FileProvider + ACTION_VIEW). */
  install(): Promise<void>;
  addListener(event: 'progress', listener: (event: { percent: number }) => void): Promise<PluginListenerHandle>;
}

const native = registerPlugin<ApkInstallerNative>('ApkInstaller');

export function isApkInstallerAvailable(): Promise<boolean> {
  return native.status().then(
    () => true,
    () => false,
  );
}

export function downloadApk(options: { url: string; sha256: string }): Promise<void> {
  return native.download(options);
}

export function installDownloadedApk(): Promise<void> {
  return native.install();
}

export function onApkDownloadProgress(listener: (percent: number) => void): Promise<PluginListenerHandle> {
  return native.addListener('progress', (event) => listener(event.percent));
}
