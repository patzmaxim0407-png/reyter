/* ============================================================
   Перевірка: код не живе на сайті довше, ніж у базі
   ------------------------------------------------------------
   Правила бази рахують дні за UTC, а сайт — за годинником покупця.
   Увімкнути код раніше за базу означає втратити замовлення: вона
   відхиляє його цілком. Тож початок — пізніша з двох меж, а кінець —
   раніша.

   node --experimental-strip-types --import ./tools/ts-resolve-register.mjs tools/promo-dates-check.ts
   ============================================================ */

import { promoCheck, promoMessage, type Promo } from '../lib/promo.ts';
import { promoCard } from '../lib/account.ts';
import { t as translate } from '../lib/i18n.ts';

const t = (k: string) => translate(k, 'uk');

let failed = 0;
function ok(name: string, cond: boolean, extra = '') {
  if (!cond) failed++;
  console.log((cond ? '✓ ' : '✗ ') + name + (extra ? ' — ' + extra : ''));
}

const cart = [{ id: 'A', category: 'briefs', price: 1000, qty: 1 }];
const xmas: Promo = { code: 'XMAS10', type: 'percent', value: 10, scope: 'all', active: true, startsAt: '2026-12-25', endsAt: '2026-12-26' };
const july: Promo = { ...xmas, code: 'JULY', startsAt: '2026-07-10', endsAt: '2026-07-11' };
const reason = (p: Promo, at: string) => promoCheck(p, cart, new Date(at)).reason;

process.env.TZ = 'Europe/Kyiv';

console.log('\nКИЇВ, ЗИМА (+02:00)');
ok('пояс справді київський', new Date('2026-12-25T00:00:00').toISOString() === '2026-12-24T22:00:00.000Z');
for (const [at, want] of [
  ['2026-12-25T00:30', 'not_started'],
  ['2026-12-25T01:59', 'not_started'],
  ['2026-12-25T02:00', 'ok'],
  ['2026-12-25T02:01', 'ok'],
  ['2026-12-26T23:59', 'ok'],
  ['2026-12-27T00:00', 'expired']
]) ok(at, reason(xmas, at + ':00+02:00') === want, reason(xmas, at + ':00+02:00'));

console.log('\nКИЇВ, ЛІТО (+03:00) — база вмикає на годину пізніше');
for (const [at, want] of [
  ['2026-07-10T00:30', 'not_started'],
  ['2026-07-10T02:01', 'not_started'],
  ['2026-07-10T02:59', 'not_started'],
  ['2026-07-10T03:00', 'ok'],
  ['2026-07-11T23:59', 'ok'],
  ['2026-07-12T00:00', 'expired']
]) ok(at, reason(july, at + ':00+03:00') === want, reason(july, at + ':00+03:00'));

console.log('\nТЕКСТИ Й КАБІНЕТ');
{
  const early = new Date('2026-12-25T00:30:00+02:00');
  const text = promoMessage(promoCheck(xmas, cart, early), xmas, { t });
  ok('о 00:30 називаємо день і годину', /25 грудня 2026.* о 02:00$/.test(text), text);
  const tEn = (k: string) => translate(k, 'en');
  const en = promoMessage(promoCheck(xmas, cart, early), xmas, { t: tEn, lang: 'en' });
  ok('англійською так само', en.endsWith('25 December 2026 at 02:00'), en);
  const hot = promoMessage(promoCheck(july, cart, new Date('2026-07-10T00:30:00+03:00')), july, { t });
  ok('улітку — о 03:00', hot.endsWith(' о 03:00'), hot);
  process.env.TZ = 'America/New_York';
  const far = promoMessage(promoCheck(xmas, cart, new Date('2026-12-24T12:00:00Z')), xmas, { t });
  ok('де код вмикається о місцевій півночі, години немає', !/\d:\d/.test(far), far);
  process.env.TZ = 'Europe/Kyiv';

  let apart = '';
  for (const p of [xmas, july]) {
    const zero = Date.parse(p.startsAt + 'T00:00:00Z');
    for (let m = -300; m <= 300; m += 10) {
      const now = new Date(zero + m * 60_000);
      if (promoCard(p, { t, now }).ok !== promoCheck(p, cart, now).ok) apart ||= now.toISOString();
    }
  }
  ok('підпис у кабінеті перемикається тієї ж хвилини, що й код', !apart, apart);
}

console.log('\nБУДЬ-ЯКИЙ ПОЯС: сайт не вмикає код раніше за базу');
for (const zone of ['Europe/Kyiv', 'Europe/Warsaw', 'UTC', 'America/New_York', 'Asia/Tokyo', 'Pacific/Kiritimati']) {
  process.env.TZ = zone;
  let early = '';
  for (const p of [xmas, july]) {
    const zero = Date.parse(p.startsAt + 'T00:00:00Z'); // та сама межа, що в promoInDateRange()
    for (let m = -24 * 60; m < 0; m += 10) {
      const now = new Date(zero + m * 60_000);
      if (promoCheck(p, cart, now).ok) early ||= now.toISOString();
    }
  }
  ok(zone, !early, early);
}
process.env.TZ = 'America/New_York';
ok('на захід від Гринвіча початок лишається місцевою північчю',
   reason(xmas, '2026-12-24T23:59:00-05:00') === 'not_started' && reason(xmas, '2026-12-25T00:00:00-05:00') === 'ok');

console.log('\nКІНЕЦЬ: раніша з двох меж');
ok('Нью-Йорк, 26.12 18:59 — ще діє', reason(xmas, '2026-12-26T18:59:00-05:00') === 'ok');
ok('Нью-Йорк, 26.12 19:30 — у бази вже 27-ме', reason(xmas, '2026-12-26T19:30:00-05:00') === 'expired');
for (const zone of ['Europe/Kyiv', 'Europe/London', 'UTC', 'America/New_York', 'America/Los_Angeles', 'Asia/Tokyo']) {
  process.env.TZ = zone;
  let late = '';
  for (const p of [xmas, july]) {
    const end = Date.parse(p.endsAt + 'T23:59:59Z'); // та сама межа, що в promoInDateRange() і воркері
    for (let m = 1; m < 24 * 60; m += 10) {
      const now = new Date(end + m * 60_000);
      if (promoCheck(p, cart, now).ok) late ||= now.toISOString();
    }
  }
  ok(zone + ': після бази код не живе', !late, late);
}

if (failed) {
  console.log(`\nрозбіжностей: ${failed}`);
  process.exit(1);
}
console.log('\nусе гаразд');
