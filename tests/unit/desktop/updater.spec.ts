import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
// @ts-expect-error CJS-модуль десктопной оболочки без типов.
import {
  cleanupBundles,
  confirmPending,
  discardStalePending,
  downloadBundle,
  findReadyBundle,
  readManifest,
  updatesRoot,
} from '../../../desktop/updater.cjs';
import { buildZip } from './zip-fixture';

/** Локальный HTTP-сервер, отдающий ZIP: /bundle.zip, /redirect → 302. */
function serveBundle(zip: Buffer): Promise<{ server: http.Server; url: string }> {
  return new Promise((resolve) => {
    const server = http.createServer((request, response) => {
      if (request.url === '/redirect') {
        response.writeHead(302, { location: '/bundle.zip' });
        response.end();
        return;
      }
      response.writeHead(200, { 'content-length': zip.length, 'content-type': 'application/zip' });
      response.end(zip);
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({ server, url: `http://127.0.0.1:${port}` });
    });
  });
}

describe('desktop/updater', () => {
  let dir: string;
  let root: string;
  let server: http.Server;
  let baseUrl: string;
  const zip = buildZip([{ name: 'index.html', data: Buffer.from('<html>ota</html>') }]);
  const sha256 = crypto.createHash('sha256').update(zip).digest('hex');

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skyfi-updater-'));
    root = updatesRoot(dir);
    ({ server, url: baseUrl } = await serveBundle(zip));
  });

  afterEach(() => {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('скачивает, сверяет хеш, распаковывает и ставит pending', async () => {
    const progress: number[] = [];
    await downloadBundle({
      root,
      url: `${baseUrl}/redirect`,
      sha256,
      version: '1.1.0',
      onProgress: (percent: number) => progress.push(percent),
    });

    const manifest = readManifest(root);
    expect(manifest).toMatchObject({ version: '1.1.0', status: 'pending' });
    expect(fs.readFileSync(path.join(root, '1.1.0', 'index.html'), 'utf8')).toBe('<html>ota</html>');
    expect(progress.length).toBeGreaterThan(0);
    // tmp-файлов не осталось.
    expect(fs.readdirSync(root).filter((entry: string) => entry.endsWith('.tmp'))).toEqual([]);
  });

  it('расхождение sha256 бросает и чистит tmp', async () => {
    await expect(
      downloadBundle({ root, url: `${baseUrl}/bundle.zip`, sha256: '0'.repeat(64), version: '1.1.0' }),
    ).rejects.toThrow(/хеш/i);
    expect(fs.readdirSync(root).filter((entry: string) => entry.endsWith('.tmp'))).toEqual([]);
    expect(readManifest(root)).toBeNull();
  });

  it('pending не готов, confirm делает готовым; stale pending откатывается', async () => {
    await downloadBundle({ root, url: `${baseUrl}/bundle.zip`, sha256, version: '1.1.0' });
    expect(findReadyBundle(root, '1.0.0')).toBeNull();

    confirmPending(root);
    const ready = findReadyBundle(root, '1.0.0');
    expect(ready).toMatchObject({ version: '1.1.0' });
    expect(fs.existsSync(path.join(ready.dir, 'index.html'))).toBe(true);

    // Свежий pending трогаем, просроченный (метка в прошлом) откатываем.
    await downloadBundle({ root, url: `${baseUrl}/bundle.zip`, sha256, version: '1.1.1' });
    expect(discardStalePending(root)).toBeNull();
    fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({
      version: '1.1.1',
      status: 'pending',
      markedAt: Date.now() - 120000,
    }));
    expect(discardStalePending(root)).toBe('1.1.1');
    expect(fs.existsSync(path.join(root, '1.1.1'))).toBe(false);
    // Слот манифеста один: запись про 1.1.0 перезаписалась pending'ом 1.1.1,
    // с диска каталог пока лежит (boot чистит cleanupBundles), но не предлагается.
    expect(readManifest(root)).toBeNull();
    expect(findReadyBundle(root, '1.0.0')).toBeNull();
  });

  it('не предлагает бандл старше или равный встроенному', async () => {
    await downloadBundle({ root, url: `${baseUrl}/bundle.zip`, sha256, version: '1.1.0' });
    confirmPending(root);
    expect(findReadyBundle(root, '1.1.0')).toBeNull();
    expect(findReadyBundle(root, '1.2.0')).toBeNull();
  });

  it('cleanupBundles оставляет только выбранную версию', async () => {
    await downloadBundle({ root, url: `${baseUrl}/bundle.zip`, sha256, version: '1.1.0' });
    await downloadBundle({ root, url: `${baseUrl}/bundle.zip`, sha256, version: '1.1.1' });
    confirmPending(root);
    cleanupBundles(root, '1.1.1');
    expect(fs.existsSync(path.join(root, '1.1.0'))).toBe(false);
    expect(fs.existsSync(path.join(root, '1.1.1'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'manifest.json'))).toBe(true);
  });
});
