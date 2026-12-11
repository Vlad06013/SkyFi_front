import { Capacitor, registerPlugin } from '@capacitor/core';

interface DownloadServiceNative {
  start(): Promise<void>;
  stop(): Promise<void>;
}

const native = registerPlugin<DownloadServiceNative>('DownloadService');

/**
 * Foreground-service закачки (android, баг 56): пока жив, приложение для
 * системы «на переднем плане» и фоновая заморозка сети закачку не рвёт.
 * В браузере нативного сервиса нет — вызовы превращаются в no-op.
 * Ошибки глушим: Android 12+ запрещает поднимать FGS из фона — тогда
 * закачка просто идёт без защиты, как раньше.
 */
export const downloadService = {
  start(): Promise<void> {
    if (!Capacitor.isNativePlatform()) return Promise.resolve();
    return native.start().catch(() => undefined);
  },
  stop(): Promise<void> {
    if (!Capacitor.isNativePlatform()) return Promise.resolve();
    return native.stop().catch(() => undefined);
  },
};
