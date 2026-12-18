import { setApiBaseUrl } from '@/api/http';

/**
 * Адрес бэка один — внешняя пара из env. Механизм распознавания
 * домашней сети (сверка внешнего IP через ipify, локальная пара
 * `_LOCAL`, `VITE_IS_LOCAL_FORCE`) выпилен: на роутере поднят NAT
 * loopback, внешний адрес открывается и из домашней сети.
 */

export interface EndpointTarget {
  apiUrl: string;
  reverbHost: string;
  reverbPort: number;
  reverbScheme: string;
}

/** Единственная пара адресов — внешняя, из env. */
export function currentEndpoint(): EndpointTarget {
  const api = new URL(import.meta.env.VITE_API_URL);
  return {
    apiUrl: import.meta.env.VITE_API_URL,
    reverbHost: import.meta.env.VITE_REVERB_HOST || api.hostname,
    reverbPort: Number(import.meta.env.VITE_REVERB_PORT || api.port || (api.protocol === 'https:' ? 443 : 80)),
    reverbScheme: import.meta.env.VITE_REVERB_SCHEME || api.protocol.replace(':', ''),
  };
}

/**
 * Dev на https-странице не может ходить на http-бэк напрямую (mixed
 * content): axios и медиа идут на origin dev-сервера, vite проксирует
 * их дальше (см. server.proxy в vite.config.ts).
 */
function proxyActive(): boolean {
  if (!import.meta.env.DEV || typeof window === 'undefined') return false;
  if (window.location.protocol !== 'https:') return false;
  try {
    return new URL(currentEndpoint().apiUrl).protocol === 'http:';
  } catch {
    return false;
  }
}

/**
 * База axios: в прокси-режиме — путь на самом dev-сервере
 * (vite.config проксирует /api), иначе полный адрес API.
 */
function browserBase(apiUrl: string): string {
  if (!proxyActive()) return apiUrl;
  try {
    const url = new URL(apiUrl);
    return url.pathname.endsWith('/') ? url.pathname : `${url.pathname}/`;
  } catch {
    return apiUrl;
  }
}

/**
 * Origin, по которому доступны ресурсы бэка (обложки, потоки, аватары):
 * хост API, а в прокси-режиме — origin dev-сервера.
 */
export function activeOrigin(): string {
  if (proxyActive()) return window.location.origin;
  return new URL(currentEndpoint().apiUrl).origin;
}

/**
 * Ссылки на ресурсы бэка приходят относительными путями (api.md §1.7) —
 * хост подставляем в точке использования. Результат не храним: в
 * локальных БД снапшоты лежат как пришли. Внешние http(s)-ссылки
 * и blob: проходят без изменений.
 */
export function resolveUrl(url: string | null | undefined): string {
  if (!url) return '';
  if (!url.startsWith('/') || url.startsWith('//')) return url;
  return activeOrigin() + url;
}

/**
 * Ставит базу axios по env. Синхронна: выбор адреса больше не ждёт
 * сети. main.ts зовёт до монтирования, чтобы первые запросы (гвард
 * роутера дёргает bootstrap) ушли уже с нужной базой.
 */
export function initEndpoints(): void {
  const target = currentEndpoint();
  setApiBaseUrl(browserBase(target.apiUrl));
  console.info(`[net] ${target.apiUrl} (сокет ${target.reverbHost}:${target.reverbPort})`);
}
