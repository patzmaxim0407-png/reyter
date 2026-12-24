/* ============================================================
   Перевірка різдвяного вікна: коли показувати й де
   ------------------------------------------------------------
   Сезонне — видалити разом із lib/xmas-popup.ts.

   node --experimental-strip-types --import ./tools/ts-resolve-register.mjs tools/xmas-popup-check.ts
   ============================================================ */

import { nextXmasVisit, xmasPopupLive, xmasPopupPath, XMAS_POPUP_END } from '../lib/xmas-popup.ts';

let failed = 0;
const ok = (cond: boolean, title: string, mode?: string) => {
  if (!cond) failed += 1;
  console.log((cond ? '✓' : '✗') + ' ' + title + (mode ? ' — ' + mode : ''));
};

/* ---------- Через раз ---------- */

let stored: string | null = null;
const shown: boolean[] = [];
for (let i = 0; i < 6; i++) {
  const v = nextXmasVisit(stored);
  shown.push(v.show);
  stored = String(v.visits);
}
ok(shown.join() === 'true,false,true,false,true,false', 'візити 1, 3, 5 — так; 2, 4, 6 — ні', shown.join());
ok(nextXmasVisit(null).show && nextXmasVisit(null).visits === 1, 'порожній лічильник — перший візит');
ok(nextXmasVisit('сміття').visits === 1, 'зіпсований лічильник — як нуль');
ok(nextXmasVisit('-3').visits === 1, 'відʼємний — як нуль');
ok(nextXmasVisit('2').show && nextXmasVisit('2').visits === 3, 'після двох візитів третій показує');

/* ---------- До кінця 26 грудня за Києвом ---------- */

const kyiv = (iso: string) => Date.parse(iso + '+02:00');
ok(xmasPopupLive(kyiv('2026-12-18T12:00:00')), '18 грудня — показуємо');
ok(xmasPopupLive(kyiv('2026-12-26T23:59:59')), '26 грудня 23:59 за Києвом — ще показуємо');
ok(!xmasPopupLive(kyiv('2026-12-27T00:00:00')), '27 грудня 00:00 за Києвом — уже ні');
ok(!xmasPopupLive(Date.parse('2026-12-26T22:30:00Z')), '22:30 UTC 26-го = 00:30 у Києві — ні');
ok(new Date(XMAS_POPUP_END).toISOString() === '2026-12-26T22:00:00.000Z', 'межа = 22:00 UTC 26 грудня');

/* ---------- Де показуємо ---------- */

for (const p of ['/', '/en', '/p/briefs-white', '/en/p/briefs-white', '/account'])
  ok(xmasPopupPath(p), 'показуємо на ' + p);
for (const p of ['/checkout', '/en/checkout', '/gift', '/en/gift', '/thanks', '/thanks/123', '/track', '/en/track/abc', '/preview'])
  ok(!xmasPopupPath(p), 'не заважаємо на ' + p);
ok(xmasPopupPath('/trackers'), 'схожа назва не плутається з /track');

if (failed) {
  console.log(`\n${failed} перевірок не пройшло`);
  process.exit(1);
}
console.log('\nУсе гаразд');
