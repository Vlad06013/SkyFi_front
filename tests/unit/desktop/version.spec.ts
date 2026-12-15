import { describe, expect, it } from 'vitest';
// @ts-expect-error CJS-модуль десктопной оболочки без типов.
import { compareVersions, isNewer, parseSemver } from '../../../desktop/version.cjs';

describe('desktop/version', () => {
  it('сравнивает semver', () => {
    expect(compareVersions('1.0.0', '1.0.0')).toBe(0);
    expect(compareVersions('1.0.1', '1.0.0')).toBe(1);
    expect(compareVersions('1.1.0', '1.0.9')).toBe(1);
    expect(compareVersions('2.0.0', '1.9.9')).toBe(1);
    expect(compareVersions('1.0.0', '1.0.1')).toBe(-1);
    expect(compareVersions('1.0.9', '1.1.0')).toBe(-1);
  });

  it('дополняет неполные версии нулями', () => {
    expect(compareVersions('1.1', '1.1.0')).toBe(0);
    expect(compareVersions('1', '1.0.0')).toBe(0);
    expect(compareVersions('1.0.10', '1.0.9')).toBe(1);
  });

  it('мусор — 0.0.0, новее не считается', () => {
    expect(parseSemver('весна')).toEqual([0, 0, 0]);
    expect(parseSemver(null)).toEqual([0, 0, 0]);
    expect(isNewer('0.0.0', '1.0.0')).toBe(false);
    expect(isNewer('1.0.1', '1.0.0')).toBe(true);
  });
});
