'use strict';

/** Сравнение semver X.Y.Z для выбора OTA-бандла (desktop updater). */

function parseSemver(version) {
  const parts = String(version ?? '')
    .split('.')
    .map((part) => parseInt(part, 10));
  if (parts.length === 0 || parts.some((part) => Number.isNaN(part))) return [0, 0, 0];
  while (parts.length < 3) parts.push(0);
  return parts.slice(0, 3);
}

/** -1 — a < b, 0 — равны, 1 — a > b. Нестрогий парс: мусор считается 0.0.0. */
function compareVersions(a, b) {
  const left = parseSemver(a);
  const right = parseSemver(b);
  for (let i = 0; i < 3; i++) {
    if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1;
  }
  return 0;
}

/** Есть ли версия candidate свежее current. */
function isNewer(candidate, current) {
  return compareVersions(candidate, current) > 0;
}

module.exports = { parseSemver, compareVersions, isNewer };
