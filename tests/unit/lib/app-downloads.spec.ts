import { beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_DOWNLOADS, downloadInstaller, resolvedAppDownloads } from '@/lib/app-downloads';

describe('app-downloads', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('список установщиков по контракту api.md §19', () => {
    const ids = APP_DOWNLOADS.flatMap((group) => group.items.map((item) => item.id));
    expect(ids).toEqual(['android', 'ubuntu', 'windows', 'ubuntu-dev', 'windows-dev']);
    const paths = APP_DOWNLOADS.flatMap((group) => group.items.map((item) => item.path));
    expect(paths).toEqual([
      '/storage/app-downloads/android/SkyFi-latest.apk',
      '/storage/app-downloads/ubuntu/SkyFi-latest.deb',
      '/storage/app-downloads/windows/SkyFi-latest.exe',
      '/storage/app-downloads/ubuntu-dev/SkyFi-latest.deb',
      '/storage/app-downloads/windows-dev/SkyFi-latest.exe',
    ]);
  });

  it('resolve: относительные пути уходят через резолвер с активным хостом', () => {
    const groups = resolvedAppDownloads();
    const android = groups[0].items.find((item) => item.id === 'android');
    expect(android?.href).toContain('/storage/app-downloads/android/SkyFi-latest.apk');
    expect(android?.href).toMatch(/^https?:\/\//);
  });

  it('downloadInstaller открывает ссылку в новой вкладке', () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    downloadInstaller('/storage/app-downloads/ubuntu/SkyFi-latest.deb');
    expect(open).toHaveBeenCalledTimes(1);
    const [url, target] = open.mock.calls[0] as unknown as [string, string];
    expect(url).toContain('/storage/app-downloads/ubuntu/SkyFi-latest.deb');
    expect(target).toBe('_blank');
  });
});
