'use strict';

/**
 * OTA-апдейтер десктопной оболочки: скачивание подписанного ZIP-бандла,
 * сверка sha256, распаковка в updates/<version> и манифест переключения.
 * Модуль чистый (без electron): пути и сетевой транспорт передаются
 * снаружи — так он тестируем, а main.cjs решает, где лежит userData.
 *
 * Жизненный цикл бандла (как notifyAppReady у @capgo, api.md §19):
 *   download → manifest {status:'pending'} → relaunch → boot грузит
 *   pending → renderer стартует → notifyAppReady → status:'confirmed'.
 *   Разборку сигналит main: pending старше PENDING_TTL на boot = прошлый
 *   запуск с этим бандлом упал до подтверждения → откат на встроенный.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');

const { extractZip } = require('./zip.cjs');
const { compareVersions } = require('./version.cjs');

/** Pending, не подтверждённый дольше этого срока, на boot откатывается. */
const PENDING_TTL_MS = 60000;
const MAX_REDIRECTS = 5;
// Таймаут сокета: неактивность на любом этапе (коннект и тело) его рвёт.
const SOCKET_TIMEOUT_MS = 15000;

function updatesRoot(userDataDir) {
  return path.join(userDataDir, 'updates');
}

function manifestPath(root) {
  return path.join(root, 'manifest.json');
}

function readManifest(root) {
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath(root), 'utf8'));
    if (typeof parsed?.version === 'string') return parsed;
  } catch {
    // Манифеста нет или он битый — как отсутствующий.
  }
  return null;
}

function writeManifest(root, manifest) {
  const file = manifestPath(root);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(manifest));
  fs.renameSync(`${file}.tmp`, file);
}

/** Версия бандла, зашитого в установщик (vite кладёт dist/build-info.json). */
function readBuiltinInfo(distDir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(distDir, 'build-info.json'), 'utf8'));
    return { version: parsed.version ?? '0.0.0', platform: parsed.platform ?? null };
  } catch {
    return { version: '0.0.0', platform: null };
  }
}

/**
 * Подтверждённый бандл новее встроенного и с целым index.html — что грузить
 * вместо встроенного dist. null — грузить встроенный.
 */
function findReadyBundle(root, builtinVersion) {
  const manifest = readManifest(root);

  if (
      !manifest ||
      !['pending', 'confirmed'].includes(manifest.status)
  ) {
    return null;
  }

  if (compareVersions(manifest.version, builtinVersion) <= 0) return null;

  const dir = path.join(root, manifest.version);
  if (!fs.existsSync(path.join(dir, 'index.html'))) return null;

  return { version: manifest.version, dir };
}

/** Откат не подтверждённого в срок pending-бандла (битый/крашит на старте). */
function discardStalePending(root) {
  const manifest = readManifest(root);
  if (!manifest || manifest.status !== 'pending') return null;
  const age = Date.now() - (manifest.markedAt ?? 0);
  if (age <= PENDING_TTL_MS) return null;
  discardBundle(root, manifest.version);
  return manifest.version;
}

function discardBundle(root, version) {
  fs.rmSync(path.join(root, String(version)), { recursive: true, force: true });
  const manifest = readManifest(root);
  if (manifest?.version === version) fs.rmSync(manifestPath(root), { force: true });
}

/** Рендерер поднялся на новом бандле — фиксируем его. */
function confirmPending(root) {
  const manifest = readManifest(root);
  if (!manifest || manifest.status !== 'pending') return;
  writeManifest(root, { ...manifest, status: 'confirmed', confirmedAt: Date.now() });
}

/** Оставляем только выбранную версию — остальные ZIP/каталоги под нож. */
function cleanupBundles(root, keepVersion) {
  if (!fs.existsSync(root)) return;
  for (const entry of fs.readdirSync(root)) {
    if (entry === String(keepVersion)) continue;
    if (entry === 'manifest.json') continue;
    fs.rmSync(path.join(root, entry), { recursive: true, force: true });
  }
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function downloadToFile(url, target, onProgress) {
  return new Promise((resolve, reject) => {
    let current = url;
    let redirects = 0;
    const attempt = () => {
      const transport = current.startsWith('https:') ? https : http;
      const request = transport.get(current, { timeout: SOCKET_TIMEOUT_MS }, (response) => {
        const status = response.statusCode ?? 0;
        if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
          response.resume();
          redirects++;
          if (redirects > MAX_REDIRECTS) {
            reject(new Error('Слишком много перенаправлений'));
            return;
          }
          current = new URL(response.headers.location, current).toString();
          attempt();
          return;
        }
        if (status / 100 !== 2) {
          response.resume();
          reject(new Error(`Сервер ответил ${status}`));
          return;
        }
        const total = Number(response.headers['content-length'] ?? 0);
        let done = 0;
        const out = fs.createWriteStream(target);
        response.pipe(out);
        response.on('data', (chunk) => {
          done += chunk.length;
          if (total > 0) onProgress?.(Math.min(100, Math.floor((done * 100) / total)));
        });
        // Готовность — по 'finish' записи: 'end' потока ответа наступает до
        // сброса буфера на диск, и sha256 читал недописанный файл.
        out.on('finish', resolve);
        out.on('error', reject);
        response.on('error', reject);
      });
      request.on('timeout', () => request.destroy(new Error('Таймаут подключения')));
      request.on('error', reject);
    };
    attempt();
  });
}

/**
 * Скачать бандл по подписанной ссылке и поставить его pending-бандлом:
 * tmp-ZIP → сверка sha256 → распаковка во временный каталог → атомарный
 * rename → манифест pending. Расхождение хеша бросает Error и всё чистит.
 */
async function downloadBundle({ root, url, sha256, version, onProgress }) {
  fs.mkdirSync(root, { recursive: true });
  const zipTmp = path.join(root, `${version}.zip.tmp`);
  const dirTmp = path.join(root, `${version}.tmp`);
  const dir = path.join(root, version);
  try {
    await downloadToFile(url, zipTmp, onProgress);
    const actual = sha256File(zipTmp);
    if (sha256 && actual !== String(sha256).toLowerCase()) {
      throw new Error('Хеш обновления не совпал с релизом — попробуй ещё раз');
    }
    fs.rmSync(dirTmp, { recursive: true, force: true });
    extractZip(zipTmp, dirTmp);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(dirTmp, dir);
    writeManifest(root, { version, status: 'pending', markedAt: Date.now() });
  } finally {
    fs.rmSync(zipTmp, { force: true });
    fs.rmSync(dirTmp, { recursive: true, force: true });
  }
}

module.exports = {
  PENDING_TTL_MS,
  updatesRoot,
  readManifest,
  readBuiltinInfo,
  findReadyBundle,
  discardStalePending,
  discardBundle,
  confirmPending,
  cleanupBundles,
  downloadBundle,
  sha256File,
};
