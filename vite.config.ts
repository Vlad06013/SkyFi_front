/// <reference types="vitest" />

import legacy from '@vitejs/plugin-legacy'
import basicSsl from '@vitejs/plugin-basic-ssl'
import vue from '@vitejs/plugin-vue'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import https from 'node:https'
import type { RequestListener } from 'node:http'
import type { SecureServerOptions } from 'node:http2'
import os from 'node:os'
import path from 'node:path'
import { defineConfig, loadEnv } from 'vite'
import type { Plugin } from 'vite'
import { WebSocketServer } from 'ws'
import { BUNDLE_VERSION } from './src/lib/bundle-version'

// Vite поднимает HTTPS как HTTP/2. Проброс Keenetic приносит первую
// страницу (сплэш SkyFi в index.html) и рвёт мультиплекс: .vue и .ts
// не доходят, Vue не монтируется. Обычный HTTPS/1.1 роутер пересылает.
const nodeRequire = createRequire(import.meta.url)
const http2 = nodeRequire('node:http2') as typeof import('node:http2')
http2.createSecureServer = ((options: SecureServerOptions = {}, listener?: RequestListener) => {
  const { allowHTTP1: _allowHTTP1, maxSessionMemory: _maxSessionMemory, streamResetBurst: _streamResetBurst, streamResetRate: _streamResetRate, ...tls } = options
  return https.createServer(tls, listener)
}) as typeof http2.createSecureServer

const PUBLIC_IP_URL = 'https://api.ipify.org?format=json'

/** Адреса этой машины. Прокси на собственный LAN-IP после policy routing
 *  не доходит до docker: ответ уходит в таблицу роутера, а DNAT — в bridge. */
function ownAddresses(): Set<string> {
  const mine = new Set<string>()
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && entry.address) mine.add(entry.address)
    }
  }
  return mine
}

function reachOwnHost(host: string): string {
  return ownAddresses().has(host) ? '127.0.0.1' : host
}

/**
 * Домашняя ли сеть у dev-машины — тем же способом, что и в клиенте
 * (lib/endpoints): внешний IP совпадает с хостом бэка. Цель прокси
 * выбирается один раз при старте, поэтому при смене сети dev-сервер
 * перезапускают. Сбой ipify = «не дома»; ручной override — VITE_IS_LOCAL_FORCE.
 */
async function recognizeHome(wanHost: string): Promise<boolean> {
  try {
    const response = await fetch(PUBLIC_IP_URL, { signal: AbortSignal.timeout(2_500) })
    if (!response.ok) return false
    const body = (await response.json()) as { ip?: unknown }
    return typeof body.ip === 'string' && body.ip.trim() === wanHost.trim()
  } catch {
    return false
  }
}

// https://vitejs.dev/config/

/** Куда складывать отладочные логи клиента (src/lib/debug-log.ts). */
const DEBUG_LOG_DIR = path.resolve(import.meta.dirname, 'logs')
const DEBUG_LOG_FILE = path.join(DEBUG_LOG_DIR, 'debug.log')
/** Ротация: старше лимита — сдвиг в debug.log.old (одна копия). */
const DEBUG_LOG_MAX_BYTES = 2 * 1024 * 1024

/**
 * Приём логов клиента в файл: браузер держит ОДНО WebSocket-соединение
 * на /__skyfi-debug-log-ws и шлёт строки кадрами (только когда
 * VITE_APP_DEBUG=true). В списке запросов DevTools — одно соединение,
 * спама нет. Только dev-сервер; в прод-сборке эндпоинта нет, клиент молчит.
 * ws — зависимость vite (node_modules/ws), отдельно не ставим.
 */
function debugLogPlugin(): Plugin {
  return {
    name: 'skyfi-debug-log',
    apply: 'serve',
    configureServer(server) {
      // Post-hook: httpServer гарантированно поднят (не middleware mode).
      return () => {
        const wss = new WebSocketServer({ noServer: true })
        wss.on('connection', (ws) => {
          ws.on('message', (data) => {
            const line = data.toString()
            if (!line) return
            fs.mkdirSync(DEBUG_LOG_DIR, { recursive: true })
            try {
              if (fs.existsSync(DEBUG_LOG_FILE) && fs.statSync(DEBUG_LOG_FILE).size > DEBUG_LOG_MAX_BYTES) {
                fs.renameSync(DEBUG_LOG_FILE, `${DEBUG_LOG_FILE}.old`)
              }
            } catch {
              // Ротация не критична: не пишем, но и не падаем.
            }
            fs.appendFileSync(DEBUG_LOG_FILE, `${line}\n`)
          })
        })
        server.httpServer?.on('upgrade', (req, socket, head) => {
          if (!req.url?.startsWith('/__skyfi-debug-log-ws')) return
          wss.handleUpgrade(req, socket, head, (ws) => {
            wss.emit('connection', ws, req)
          })
        })
      }
    },
  }
}

/**
 * Паспорт сборки для десктопной оболочки: Electron-маин читает его, чтобы
 * знать версию встроенного бандла (сравнение с OTA-копией, api.md §19).
 * Платформа — канал обновлений, его бэк передаёт в сборку через
 * APP_UPDATE_PLATFORM (scripts/release-desktop.sh).
 */
function buildInfoPlugin(platform: string): Plugin {
  return {
    name: 'skyfi-build-info',
    apply: 'build',
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'build-info.json',
        source: JSON.stringify({ version: BUNDLE_VERSION, platform }),
      })
    },
  }
}

export default defineConfig(async ({ command, mode }) => {
  const env = loadEnv(mode, process.cwd(), ['VITE_', 'APP_UPDATE_PLATFORM'])
  const wanApi = new URL(env.VITE_API_URL)
  const localApi = env.VITE_API_URL_LOCAL ? new URL(env.VITE_API_URL_LOCAL) : null

  // Канал обновлений десктопа (api.md §19): бэк передаёт APP_UPDATE_PLATFORM
  // в сборку (scripts/release-desktop.sh); локально и в тестах — dev-канал,
  // чтобы случайная сборка не полезла в прод.
  const appUpdatePlatform = process.env.APP_UPDATE_PLATFORM ?? env.APP_UPDATE_PLATFORM ?? 'ubuntu-dev'

  // Куда проксировать, решаем при старте dev-сервера: роутер не умеет
  // hairpin, поэтому с домашней машины внешний адрес бэка недоступен и
  // единственный рабочий путь — локальный. Сборке и тестам сеть не нужна.
  const forceLocal = env.VITE_IS_LOCAL_FORCE === 'true' && Boolean(localApi)
  // ipify через VPN врёт, и dev-сервер уходил на внешний адрес, который
  // с этой машины не открывается. Локальный бэк на своём интерфейсе — дома.
  const localIsHere = Boolean(
    localApi && (localApi.hostname === 'localhost' || localApi.hostname === '127.0.0.1' || ownAddresses().has(localApi.hostname)),
  )
  const home =
    forceLocal ||
    localIsHere ||
    (command === 'serve' && !process.env.VITEST && localApi !== null && (await recognizeHome(wanApi.hostname)))
  const apiUrl = home && localApi ? localApi : wanApi
  const apiOrigin = `${apiUrl.protocol}//${reachOwnHost(apiUrl.hostname)}${apiUrl.port ? `:${apiUrl.port}` : ''}`
  const reverbHost = home && localApi
    ? env.VITE_REVERB_HOST_LOCAL || localApi.hostname
    : env.VITE_REVERB_HOST || wanApi.hostname
  const reverbPort = home && localApi
    ? env.VITE_REVERB_PORT_LOCAL || localApi.port || '8081'
    : env.VITE_REVERB_PORT || '8081'

  return {
    plugins: [
      // Приём отладочных логов клиента в logs/debug.log (lib/debug-log).
      debugLogPlugin(),
      // Паспорт сборки для десктопного OTA (dist/build-info.json).
      buildInfoPlugin(appUpdatePlatform),
      // HTTPS нужен для getUserMedia (сканер QR) и clipboard (копирование
      // кодов/ссылок): браузер даёт доступ только в secure context
      // (https или localhost). На LAN-адресе http://192.168.x.x не работает.
      basicSsl(),
      vue(),
      legacy()
    ],
    define: {
      'import.meta.env.APP_UPDATE_PLATFORM': JSON.stringify(appUpdatePlatform),
    },
    resolve: {
      alias: {
        '@': path.resolve(import.meta.dirname, './src'),
      },
    },
    server: {
      proxy: {
        // Сокеты через dev-сервер: страница https, а Reverb на бэке plain ws —
        // прямое ws:// с https-страницы заблокировано бы как mixed content.
        // Клиент стучится в wss://localhost:5173/app/{key}, vite пересылает
        // на ws://REVERB_HOST:PORT. Активно при VITE_REVERB_PROXY=true.
        '/app': { target: `ws://${reachOwnHost(reverbHost)}:${reverbPort}`, ws: true, changeOrigin: true },
        // API и медиа-ресурсы бэка (api.md §1.7): с https-страницы прямые
        // http://… запросы режутся как mixed content, поэтому клиент шлёт их
        // на dev-сервер, а vite пересылает на выбранную при старте пару.
        '/api': { target: apiOrigin, changeOrigin: true },
        '/yt-resource': { target: apiOrigin, changeOrigin: true },
        '/dzen-resource': { target: apiOrigin, changeOrigin: true },
        '/storage': { target: apiOrigin, changeOrigin: true },
        // Handshake приватных каналов тем же манером (вне API-префикса).
        '/broadcasting/auth': { target: apiOrigin, changeOrigin: true },
      },
    },
    test: {
      globals: true,
      environment: 'jsdom',
      setupFiles: ['./tests/unit/setup.ts'],
      include: ['tests/unit/**/*.spec.ts'],
    }
  }
})
