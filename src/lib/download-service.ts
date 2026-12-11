import { Capacitor, registerPlugin } from '@capacitor/core';
import { recordNetEvent } from '@/lib/net-log';

interface DownloadServiceNative {
  start(): Promise<void>;
  stop(): Promise<void>;
}

const native = registerPlugin<DownloadServiceNative>('DownloadService');

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

/**
 * Foreground-service закачки (android, баг 56): пока жив, приложение для
 * системы «на переднем плане» и фоновая заморозка сети закачку не рвёт.
 * В браузере нативного сервиса нет — вызовы превращаются в no-op.
 * Старт пишет в журнал диагностики сети: упавший старт больше не молчит
 * (Android 12+ запрещает поднимать FGS из фона — тогда закачка просто
 * идёт без защиты, как раньше).
 */
export const downloadService = {
  start(): Promise<void> {
    if (!Capacitor.isNativePlatform()) return Promise.resolve();
    return native
      .start()
      .then(() => recordNetEvent('download-svc', 'старт'))
      .catch((error: unknown) => recordNetEvent('download-svc', `старт не удался: ${describeError(error)}`));
  },
  stop(): Promise<void> {
    if (!Capacitor.isNativePlatform()) return Promise.resolve();
    return native.stop().catch(() => undefined);
  },
};
