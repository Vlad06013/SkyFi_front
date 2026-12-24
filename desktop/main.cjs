'use strict';

/**
 * Десктопная оболочка SkyFi (Ubuntu/Windows). Рендерер — та же веб-сборка
 * (dist/), что у APK: бандл грузим либо из встроенного dist установщика,
 * либо из OTA-копии в userData/updates (api.md §19, десктопный апдейтер
 * в updater.cjs). Своя схема skyfi://app — витовый base '/' относительно
 * хоста резолвится без file://-проблем и без смены base у APK-сборки.
 * CJS, а не ESM: Electron не грузит ESM из asar.
 */

const { app, BrowserWindow, ipcMain, protocol, shell } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const {
  updatesRoot,
  readBuiltinInfo,
  findReadyBundle,
  discardStalePending,
  confirmPending,
  cleanupBundles,
  downloadBundle,
} = require('./updater.cjs');

const SCHEME = 'skyfi';
const DEV_SERVER = process.env.VITE_DEV_SERVER || null;
const os = require('node:os');

if (process.platform === 'linux') {
  const channel = process.env.SKYFI_BUILD_CHANNEL ?? 'dev';
  const desktopName = channel === 'prod'
      ? 'skyfi-desktop'
      : 'skyfi-desktop-dev';

  app.setDesktopName(desktopName);
}

// До app ready: стандартная схема с fetch/XHR и нормальным URL-парсингом.
protocol.registerSchemesAsPrivileged([
  { scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
]);

let loadDir = null;

/** Отдача статики активного бандла; не-файлы → index.html (SPA history). */
function registerBundleProtocol() {
  const mime = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.mp3': 'audio/mpeg',
    '.txt': 'text/plain; charset=utf-8',
  };
  const root = path.resolve(loadDir);
  protocol.handle(SCHEME, (request) => {
    const url = new URL(request.url);
    let rel = decodeURIComponent(url.pathname);
    if (rel === '/' || rel === '') rel = '/index.html';
    const file = path.normalize(path.join(root, rel));
    if (!file.startsWith(root + path.sep)) return new Response('not found', { status: 404 });
    const target = fs.existsSync(file) && fs.statSync(file).isFile()
      ? file
      : path.join(root, 'index.html');
    try {
      const body = fs.readFileSync(target);
      return new Response(body, { headers: { 'Content-Type': mime[path.extname(target)] ?? 'application/octet-stream' } });
    } catch {
      return new Response('not found', { status: 404 });
    }
  });
}

function createWindow() {
  const icon = path.join(app.getAppPath(), 'desktop', 'icons', 'skyfi.png');
  const window = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 960,
    minHeight: 640,
    backgroundColor: '#0b0e14',
    autoHideMenuBar: true,
    icon: fs.existsSync(icon) ? icon : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      // Медиасессия/плеер управляют звуком сами, жест для автоплея на
      // десктопе не нужен (как в WebView APK после unlockMediaPlayback).
      autoplayPolicy: 'no-user-gesture-required',
    },
  });



  // Внешние ссылки — в системный браузер, навигацию окна не трогаем.
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  window.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(`${SCHEME}://`)) {
      event.preventDefault();
      if (/^https?:\/\//.test(url)) void shell.openExternal(url);
    }
  });
  window.webContents.session.setPermissionRequestHandler((_wc, permission, callback) => {
    // Камера — сканер QR (вход ТВ); уведомления — соц-ивенты.
    callback(['media', 'notifications', 'speaker-selection'].includes(permission));
  });

  if (DEV_SERVER) {
    void window.loadURL(DEV_SERVER);
  } else {
    void window.loadURL(`${SCHEME}://app/`);
  }
}

function registerIpc() {
  const root = () => updatesRoot(app.getPath('userData'));
  const builtin = () => readBuiltinInfo(path.join(app.getAppPath(), 'dist'));

  ipcMain.handle('skyfi:info', () => {
    const info = builtin();
    const ready = findReadyBundle(root(), info.version);
    return {
      platform: info.platform,
      version: app.getVersion(),
      builtinVersion: info.version,
      bundleVersion: ready?.version ?? null,
    };
  });
  ipcMain.handle('skyfi:device-info', () => ({
    name: os.hostname(),
    platform: process.platform,
  }));
  ipcMain.handle('skyfi:download', async (event, options) => {
    await downloadBundle({
      root: root(),
      url: String(options?.url ?? ''),
      sha256: String(options?.sha256 ?? ''),
      version: String(options?.version ?? ''),
      onProgress: (percent) => {
        if (!event.sender.isDestroyed()) event.sender.send('skyfi:progress', percent);
      },
    });
  });
  ipcMain.handle('skyfi:apply-update', () => {
    app.relaunch();
    app.exit(0);
  });
  ipcMain.handle('skyfi:notify-app-ready', () => {
    confirmPending(root());
  });
  ipcMain.handle('skyfi:open-external', (_event, url) => {
    if (/^https?:\/\//.test(String(url))) void shell.openExternal(String(url));
  });
}

app.whenReady().then(() => {
  if (!DEV_SERVER) {
    const root = updatesRoot(app.getPath('userData'));
    const builtin = readBuiltinInfo(path.join(app.getAppPath(), 'dist'));
    discardStalePending(root);
    const ready = findReadyBundle(root, builtin.version);
    if (ready) cleanupBundles(root, ready.version);
    loadDir = ready?.dir ?? path.join(app.getAppPath(), 'dist');
    registerBundleProtocol();
  }
  registerIpc();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
