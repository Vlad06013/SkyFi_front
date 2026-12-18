import { describe, expect, it } from 'vitest';
import { resolveUrl } from '@/lib/endpoints';

describe('resolveUrl', () => {
  const wanOrigin = new URL(import.meta.env.VITE_API_URL).origin;

  it('относительный путь бэка получает хост API', () => {
    expect(resolveUrl('/yt-resource/cover?u=abc')).toBe(`${wanOrigin}/yt-resource/cover?u=abc`);
    expect(resolveUrl('/storage/avatars/1.png')).toBe(`${wanOrigin}/storage/avatars/1.png`);
  });

  it('внешние и служебные ссылки проходят без изменений', () => {
    expect(resolveUrl('https://cdn.example/cover.jpg')).toBe('https://cdn.example/cover.jpg');
    expect(resolveUrl('blob:http://app/1')).toBe('blob:http://app/1');
    expect(resolveUrl('//cdn.example/cover.jpg')).toBe('//cdn.example/cover.jpg');
    expect(resolveUrl('')).toBe('');
    expect(resolveUrl(null)).toBe('');
  });
});
