import { App, type AppInfo } from '@capacitor/app';
import { Preferences } from '@capacitor/preferences';
import { shellSemver } from '@/lib/bundle-version';

export interface ShellInfo {
  /** Версия оболочки semver X.Y.Z (нативный versionName, дополненный нулями). */
  version: string;
  /** applicationId сборки: com.skyfi.app — прод, com.skyfi.app.dev — dev. */
  appId: string;
}

const CACHE_KEY = 'skyfi.shell-info';
const ATTEMPTS = 3;
const RETRY_DELAY_MS = 500;
/** Одна попытка не ждёт нативный мост дольше этого срока (холодный старт
 *  с применённым OTA-бандлом может подвесить ранние вызовы). */
const ATTEMPT_TIMEOUT_MS = 2_000;

let pending: Promise<ShellInfo | null> | null = null;

/** Версия оболочки и канал сборки из нативного слоя. Результат читается
 *  один раз за жизнь процесса (установленный пакет внутри процесса не
 *  меняется) и кладётся в Preferences как фолбэк на следующие запуски.
 *  Никогда не выдумывает версию: на полный отказ — null, и тогда check
 *  уходит без apk=1 (иначе бэк предложит оболочку заново, хотя она уже
 *  стоит — баг «обновил APK, а оффер повторяется»). */
export function getShellInfo(): Promise<ShellInfo | null> {
  pending ??= read().catch(() => null);
  return pending;
}

/** Канал обновлений сборки (api.md §19): dev-сборка (applicationId с
 *  суффиксом .dev) ходит в свой канал, иначе получила бы прод-релизы. */
export function shellPlatform(appId: string | null | undefined): string {
  return appId?.endsWith('.dev') ? 'android-dev' : 'android';
}

async function read(): Promise<ShellInfo | null> {
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    try {
      const info = await withTimeout(App.getInfo(), ATTEMPT_TIMEOUT_MS);
      const shell: ShellInfo = { version: shellSemver(info.version), appId: info.id };
      await Preferences.set({ key: CACHE_KEY, value: JSON.stringify(shell) }).catch(() => undefined);
      return shell;
    } catch (error) {
      console.error('shell info', error);
      if (attempt < ATTEMPTS) await delay(RETRY_DELAY_MS);
    }
  }
  return readCache();
}

async function readCache(): Promise<ShellInfo | null> {
  try {
    const { value } = await Preferences.get({ key: CACHE_KEY });
    if (!value) return null;
    const parsed: unknown = JSON.parse(value);
    if (
      typeof parsed === 'object' && parsed !== null
      && typeof (parsed as Partial<AppInfo>).version === 'string'
      && typeof (parsed as ShellInfo).appId === 'string'
    ) {
      return parsed as ShellInfo;
    }
  } catch {
    // Битый кеш — как отсутствующий.
  }
  return null;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('нативный мост не ответил')), timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
