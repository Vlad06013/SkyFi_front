import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// @ts-expect-error CJS-модуль десктопной оболочки без типов.
import { extractZip, sanitizeEntryName } from '../../../desktop/zip.cjs';
import { buildZip } from './zip-fixture';

describe('desktop/zip', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skyfi-zip-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('распаковывает store и deflate, создаёт вложенные каталоги', () => {
    const zip = buildZip([
      { name: 'index.html', data: Buffer.from('<html></html>') },
      { name: 'assets/app.js', data: Buffer.from('console.log(1)'), method: 'store' },
      { name: 'assets/img/logo.png', data: Buffer.from('PNG-DATA-БАЙТЫ') },
    ]);
    const zipFile = path.join(dir, 'bundle.zip');
    fs.writeFileSync(zipFile, zip);

    const dest = path.join(dir, 'out');
    const count = extractZip(zipFile, dest);

    expect(count).toBe(3);
    expect(fs.readFileSync(path.join(dest, 'index.html'), 'utf8')).toBe('<html></html>');
    expect(fs.readFileSync(path.join(dest, 'assets/app.js'), 'utf8')).toBe('console.log(1)');
    expect(fs.readFileSync(path.join(dest, 'assets/img/logo.png'), 'utf8')).toBe('PNG-DATA-БАЙТЫ');
  });

  it('записи с обходом корня пропускаются, наружу ничего не пишется', () => {
    const zip = buildZip([
      { name: '../evil.txt', data: Buffer.from('escape') },
      { name: '/abs.txt', data: Buffer.from('abs') },
      { name: 'C:\\win.txt', data: Buffer.from('drive') },
      { name: 'ok.txt', data: Buffer.from('fine') },
    ]);
    const zipFile = path.join(dir, 'bundle.zip');
    fs.writeFileSync(zipFile, zip);

    const dest = path.join(dir, 'out');
    const count = extractZip(zipFile, dest);

    expect(count).toBe(1);
    expect(fs.readFileSync(path.join(dest, 'ok.txt'), 'utf8')).toBe('fine');
    expect(fs.existsSync(path.join(dir, 'evil.txt'))).toBe(false);
    expect(fs.existsSync('/abs.txt')).toBe(false);
    expect(fs.existsSync(path.join(dest, 'win.txt'))).toBe(false);
  });

  it('неподдержанный метод сжатия — ошибка', () => {
    const zip = buildZip([{ name: 'a.txt', data: Buffer.from('a'), methodRaw: 12 }]);
    const zipFile = path.join(dir, 'bundle.zip');
    fs.writeFileSync(zipFile, zip);
    expect(() => extractZip(zipFile, path.join(dir, 'out'))).toThrow(/метод сжатия/i);
  });

  it('мусор вместо ZIP — ошибка, а не падение странным образом', () => {
    const zipFile = path.join(dir, 'bundle.zip');
    fs.writeFileSync(zipFile, Buffer.from('not a zip at all'));
    expect(() => extractZip(zipFile, path.join(dir, 'out'))).toThrow();
  });

  it('sanitizeEntryName отсекает небезопасные пути', () => {
    expect(sanitizeEntryName('a/b/c.txt')).toBe('a/b/c.txt');
    expect(sanitizeEntryName('a\\b\\c.txt')).toBe('a/b/c.txt');
    expect(sanitizeEntryName('../up.txt')).toBeNull();
    expect(sanitizeEntryName('a/../../up.txt')).toBeNull();
    expect(sanitizeEntryName('/etc/passwd')).toBeNull();
    expect(sanitizeEntryName('C:\\x')).toBeNull();
    expect(sanitizeEntryName('')).toBeNull();
  });
});
