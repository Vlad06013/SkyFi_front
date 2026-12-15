'use strict';

/**
 * Минимальный распаковщик ZIP для OTA-бандлов десктопа. Зависимостей нет
 * (node:zlib): читаем End of Central Directory с хвоста файла, идём по
 * central directory, данные каждого метода 0 (store) / 8 (deflate) читаем
 * по смещению из local header. Целостность архива снаружи уже закрыта
 * сверкой sha256 всего файла с релизом бэка — CRC32 записей не проверяем.
 * Пути дезинфицируем: обход корня ('..', абсолютные, диски) — пропуск
 * записи, а не падение.
 */

const EOCD_SIG = 0x06054b50;
const CDIR_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;
const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;
const MAX_COMMENT = 0xffff;

/** Нормализует имя записи в безопасный относительный путь или null. */
function sanitizeEntryName(raw) {
  const name = String(raw).replace(/\\/g, '/');
  if (!name || name.startsWith('/') || /^[a-zA-Z]:/.test(name)) return null;
  const segments = name.split('/');
  if (segments.some((segment) => segment === '..')) return null;
  return segments.filter((segment) => segment !== '' && segment !== '.').join('/');
}

/**
 * Распаковать zipFile в destDir. Возвращает число распакованных файлов.
 * Бросает Error при битой структуре архива или неподдержанном методе.
 */
function extractZip(zipFile, destDir) {
  const fs = require('node:fs');
  const zlib = require('node:zlib');
  const path = require('node:path');

  const buffer = fs.readFileSync(zipFile);
  if (buffer.length < 22) throw new Error('Слишком маленький ZIP');

  // EOCD ищется с хвоста: подпись 4 байта + 18 байт полей + комментарий.
  let eocd = -1;
  const scanFrom = Math.max(0, buffer.length - (22 + MAX_COMMENT));
  for (let i = buffer.length - 22; i >= scanFrom; i--) {
    if (buffer.readUInt32LE(i) === EOCD_SIG) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('Центральный каталог ZIP не найден');

  const entryCount = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);

  fs.mkdirSync(destDir, { recursive: true });
  let extracted = 0;

  for (let i = 0; i < entryCount; i++) {
    if (buffer.readUInt32LE(offset) !== CDIR_SIG) {
      throw new Error(`Битая запись каталога ZIP #${i}`);
    }
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const rawName = buffer.toString('utf8', offset + 46, offset + 46 + nameLength);
    offset += 46 + nameLength + extraLength + commentLength;

    const name = sanitizeEntryName(rawName);
    if (!name) continue; // небезопасный путь — пропускаем
    if (rawName.endsWith('/') || rawName.endsWith('\\')) {
      fs.mkdirSync(path.join(destDir, name), { recursive: true });
      continue;
    }
    if (method !== METHOD_STORE && method !== METHOD_DEFLATE) {
      throw new Error(`Метод сжатия ZIP ${method} не поддерживается`);
    }
    if (buffer.readUInt32LE(localOffset) !== LOCAL_SIG) {
      throw new Error(`Битый локальный заголовок ZIP: ${rawName}`);
    }
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const raw = buffer.subarray(dataStart, dataStart + compressedSize);
    const data = method === METHOD_DEFLATE ? zlib.inflateRawSync(raw) : raw;

    const target = path.join(destDir, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data);
    extracted++;
  }
  return extracted;
}

module.exports = { extractZip, sanitizeEntryName };
