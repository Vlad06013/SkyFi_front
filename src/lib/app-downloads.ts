import { resolveUrl } from '@/lib/endpoints';

/** Установщики для кнопки «Скачать приложение» (браузер). Публичные
 *  относительные ссылки бэка (api.md §19): токен не нужен, всегда
 *  последний опубликованный релиз; пока релиза нет, ссылка отдаёт 404.
 *  Dev-каналы ubuntu/windows ставятся рядом с продом. */
export interface AppDownloadItem {
  id: string;
  title: string;
  idle: string;
  path: string;
}

export interface AppDownloadGroup {
  label: string | null;
  items: AppDownloadItem[];
}

export const APP_DOWNLOADS: AppDownloadGroup[] = [
  {
    label: null,
    items: [
      { id: 'android', title: 'Android · APK', idle: 'телефон, ТВ, магнитола', path: '/storage/app-downloads/android/SkyFi-latest.apk' },
      { id: 'ubuntu', title: 'Ubuntu · deb', idle: 'пакет установщика', path: '/storage/app-downloads/ubuntu/SkyFi-latest.deb' },
      { id: 'windows', title: 'Windows · exe', idle: 'установщик', path: '/storage/app-downloads/windows/SkyFi-latest.exe' },
    ],
  },
  {
    label: 'Dev-канал — ставится рядом с продом',
    items: [
      { id: 'ubuntu-dev', title: 'Ubuntu · dev', idle: 'deb', path: '/storage/app-downloads/ubuntu-dev/SkyFi-latest.deb' },
      { id: 'windows-dev', title: 'Windows · dev', idle: 'exe', path: '/storage/app-downloads/windows-dev/SkyFi-latest.exe' },
    ],
  },
];

/** Группы с готовыми href: хост подставляем в точке использования
 *  (api.md §1.7), при смене сети computed пересчитается. */
export function resolvedAppDownloads(): Array<AppDownloadGroup & { items: Array<AppDownloadItem & { href: string }> }> {
  return APP_DOWNLOADS.map((group) => ({
    ...group,
    items: group.items.map((item) => ({ ...item, href: resolveUrl(item.path) })),
  }));
}

/** Открыть установщик: навигация на отдачу файла бэка (attachment). */
export function downloadInstaller(path: string): void {
  window.open(resolveUrl(path), '_blank', 'noopener');
}
