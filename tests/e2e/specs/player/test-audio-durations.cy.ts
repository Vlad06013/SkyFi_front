/**
 * Эталонные длительности test_audio/*.mp3 по декодеру браузера.
 *
 * Зачем: моки тестов плеера обязаны объявлять duration_ms, совпадающую
 * с реальным файлом потока. Seek за EOF браузер клампит в конец файла —
 * трек эндится посреди теста, и падает уже не тот ассерт (баг ловился
 * в baseline.cy.ts: duration_ms 6500 против реальных 3.239 у 1.mp3).
 * Этот спек — сторож: файл подменили — длительности съехали — падаем
 * сразу, с понятной причиной, а не seek-ассертом в другом тесте.
 *
 * Допуск ±0.5 с — перекодирование в ту же длину не должно их ломать.
 */

const BASE = (Cypress.config('baseUrl') ?? '').replace(/\/$/, '');

/** Длительности на момент создания спека (декодер Chromium). */
const EXPECTED: Record<number, number> = {
  1: 3.239,
  2: 25.025,
  3: 12.826,
};

describe('test_audio: эталонные длительности', () => {
  it('файлы на месте и их длительности совпадают с эталоном', () => {
    cy.visit('/').then((win) => {
      const load = (src: string) =>
        new Promise<number>((resolve) => {
          const el = win.document.createElement('audio');
          el.preload = 'metadata';
          el.addEventListener('loadedmetadata', () => resolve(el.duration));
          el.addEventListener('error', () => resolve(Number.NaN));
          el.src = src;
        });
      return Promise.all([1, 2, 3].map((n) => load(`${BASE}/test_audio/${n}.mp3`))).then((durations) => {
        durations.forEach((d, i) => {
          const n = i + 1;
          expect(Number.isFinite(d), `${n}.mp3 декодируется`).to.eq(true);
          expect(d, `длительность ${n}.mp3`).to.be.closeTo(EXPECTED[n], 0.5);
        });
      });
    });
  });
});
