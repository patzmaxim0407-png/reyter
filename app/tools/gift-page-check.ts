/* ============================================================
   Перевірка сторінки купівлі сертифіката
   ------------------------------------------------------------
   Що обовʼязкове, скільки разом, коли можна платити, що йде у
   воркер і який документ лягає в базу. Без мережі й без запису.

   node --experimental-strip-types --no-warnings --import ./tools/ts-resolve-register.mjs tools/gift-page-check.ts
   ============================================================ */

import { existsSync, readFileSync } from 'node:fs';
import { EMPTY_FORM, type AddressForm } from '../lib/address.ts';
import { giftBuyOf } from '../lib/gift.ts';
import * as F from '../lib/gift-form.ts';
import { LANGS, t as ui, UI } from '../lib/i18n.ts';
import { orderDoc } from '../lib/order-doc.ts';

let failed = 0;
function ok(name: string, cond: boolean, extra = '') {
  if (!cond) failed++;
  console.log(`${cond ? '✓' : '✗'} ${name}${extra ? ' — ' + extra : ''}`);
}
function same(name: string, got: unknown, want: unknown) {
  const a = JSON.stringify(got);
  const b = JSON.stringify(want);
  ok(name, a === b, a === b ? '' : `маємо ${a}, а мало бути ${b}`);
}
const t = (k: string) => ui(k, 'uk');
const plain = (s: string) => s.replace(/\s/g, ' ');

const KYIV: AddressForm = { ...EMPTY_FORM, city: 'Київ', cityRef: 'ref-kyiv', branch: 'Відділення №5', branchRef: 'b5' };
const LVIV: AddressForm = { ...EMPTY_FORM, city: 'Львів', cityRef: 'ref-lviv', branch: 'Поштомат №12', branchRef: 'p12' };
const BASE: F.GiftForm = {
  ...F.EMPTY_GIFT,
  amount: '1 000',
  toName: '  Олена   Коваль ',
  name: 'Тарас Шевченко',
  phone: '+380501112233',
  email: 'taras@example.com'
};
const NONE: F.GiftTariff = { state: 'none' };
const WAIT: F.GiftTariff = { state: 'wait' };
const FAILED: F.GiftTariff = { state: 'failed' };
const T90: F.GiftTariff = { state: 'ok', cost: 90, estimate: false };

const selfLater: F.GiftForm = { ...BASE, mine: KYIV };
const selfNow: F.GiftForm = { ...selfLater, payShip: 'now' };
const other: F.GiftForm = {
  ...BASE,
  who: 'other',
  mine: KYIV,
  theirs: LVIV,
  receiverName: 'Олена Коваль',
  receiverPhone: '+380671112233'
};
const fields = (f: F.GiftForm) => F.giftProblems(f).map((p) => p.field);
const keyOf = (f: F.GiftForm, field: string) => F.giftProblems(f).find((p) => p.field === field)?.key;

/* ---------- Порожня форма ---------- */

same('порожня форма: усе обовʼязкове, у порядку полів', fields(F.EMPTY_GIFT), ['amount', 'toName', 'name', 'phone', 'email', 'city']);
same('порожня форма: суми немає', F.giftSum(F.EMPTY_GIFT, NONE).known, false);

/* ---------- Сума ---------- */

for (const [amount, key] of [
  ['549', 'gift.minAmount'], ['550', undefined], ['900 000', undefined], ['900 001', 'gift.maxAmount'],
  ['', 'gift.needAmount'], ['1000,50', 'gift.needAmount'], ['1.000', undefined]
] as const) same(`сума «${amount}»`, keyOf({ ...selfLater, amount }, 'amount'), key);

const typed = (s: string) => [...s].reduce((v, ch) => F.giftAmountTyped(v, v + ch), '');
same('набір: пробіли тисяч', plain(typed('12500')), '12 500');
same('набір: літери не приймаємо', plain(typed('1а0b00')), '1 000');
same('набір: «1.000» не стає сотнею', plain(F.giftAmountLeft(typed('1.000'))), '1 000');
same('набір: копійки не вгадуємо', F.giftAmountLeft(typed('1000,5')).endsWith(',5'), true);
same('вставка «1000 грн»', plain(F.giftAmountTyped('', '1000 грн')), '1 000');
same('вставка «5e3» лишає попереднє', F.giftAmountTyped('700', '5e3'), '700');
same('стерли все', F.giftAmountTyped('700', ''), '');

/* ---------- Друкований собі ---------- */

same('собі, потім: усе гаразд', F.giftProblems(selfLater), []);
same('собі, потім: доставка не в сумі', F.giftSum(selfLater, T90), { nominal: 1000, fee: 100, shipping: 0, total: 1100, known: true });
for (const [n, x] of [['ще рахуємо', WAIT], ['не дізнались', FAILED], ['немає', NONE]] as const)
  same(`собі, потім: тариф ${n} — платити можна`, F.giftGate(selfLater, x), 'pay');
same('собі, зараз: доставка в сумі', F.giftSum(selfNow, T90).total, 1190);
same('собі, зараз: тариф ще не прийшов', F.giftGate(selfNow, WAIT), 'wait');
same('собі, зараз: недораховану суму не показуємо', F.giftSum(selfNow, WAIT).known, false);
same('собі, зараз: тариф не дізнались', F.giftGate(selfNow, FAILED), 'tariff');
same('собі, зараз: нульовий тариф — не тариф', F.giftGate(selfNow, { state: 'ok', cost: 0, estimate: false }), 'tariff');
same('місто набрали, але не вибрали', keyOf({ ...selfLater, mine: { ...KYIV, cityRef: '' } }, 'city'), 'addr.pickFromList');
same('без відділення', fields({ ...selfLater, mine: { ...KYIV, branch: '' } }), ['branch']);

/* ---------- Друкований іншій людині ---------- */

same('іншому: усе гаразд', F.giftProblems(other), []);
same('іншому: доставка завжди одразу', F.giftSum({ ...other, payShip: 'later' }, T90).total, 1190);
same('іншому: без тарифу платити не можна', [WAIT, FAILED].map((x) => F.giftGate({ ...other, payShip: 'later' }, x)), ['wait', 'tariff']);
same('іншому: своя адреса не підставляється', fields({ ...other, theirs: EMPTY_FORM }), ['city']);
same('іншому: потрібне прізвище', keyOf({ ...other, receiverName: 'Олена' }, 'receiverName'), 'gift.needReceiver');
same('іншому: потрібен телефон', fields({ ...other, receiverPhone: '123' }), ['receiverPhone']);

const askOther = F.giftRequest({ ...other, payShip: 'later' }, 'G-261224-12345', T90, 'uk');
same('іншому: запит', [askOther.shipping, askOther.receiver, askOther.toName, askOther.buyer.name, askOther.via], [
  90, { name: 'Олена Коваль', phone: '+380671112233' }, 'Олена Коваль', 'Тарас Шевченко', undefined
]);
ok('іншому: везти до отримувача, а не до покупця', askOther.delivery.includes('Львів') && !askOther.delivery.includes('Київ'), askOther.delivery);
same('собі: отримувача в запиті немає', F.giftRequest(selfNow, 'G-1', T90, 'uk').receiver, undefined);
same('собі, потім: у запиті доставка 0', F.giftRequest(selfLater, 'G-1', T90, 'uk').shipping, 0);

/* ---------- Електронний, чотири шляхи ---------- */

const online: F.GiftForm = { ...BASE, kind: 'online' };
same('електронний: без адреси й доставки', [F.giftProblems(online), F.giftGate(online, NONE), F.giftSum(online, T90).total], [[], 'pay', 1050]);
for (const via of ['email', 'telegram', 'whatsapp', 'viber'] as const) {
  same(`${via}, собі: контакт із кроку 2`, F.giftAt({ ...online, via }), via === 'email' ? BASE.email : BASE.phone);
  const f: F.GiftForm = { ...online, via, who: 'other' };
  const field = via === 'email' ? 'atEmail' : 'atPhone';
  same(`${via}, іншому: контакт обовʼязковий`, fields(f), [field]);
  const good = { ...f, [field]: via === 'email' ? 'olena@example.com' : '+380671112233' };
  same(`${via}, іншому: заповнено`, F.giftProblems(good), []);
  const r = F.giftRequest(good, 'G-1', T90, 'uk');
  same(`${via}, іншому: запит`, [r.via, r.at, r.shipping, r.delivery, r.receiver], [
    via, via === 'email' ? 'olena@example.com' : '+380671112233', 0, '', undefined
  ]);
}
const login = { ...online, who: 'other' as const, atPhone: '@olena_k' };
same('логін годиться для Telegram', F.giftProblems({ ...login, via: 'telegram' }), []);
same('логін не годиться для Viber', fields({ ...login, via: 'viber' }), ['atPhone']);

/* ---------- Документ ---------- */

const build = (f: F.GiftForm, fee = 100) =>
  F.giftOrder({ f, num: 'G-261224-12345', tariff: T90, fee, invoiceId: 'inv1', now: new Date('2026-12-24T10:00:00Z'), lang: 'uk', t });

const doc = build(other);
same('документ: гроші', [doc.subtotal, doc.shipping, doc.total, doc.discount, doc.promoCode, doc.payInvoiceId], [1100, 90, 1190, 0, '', 'inv1']);
same('документ: покупець лишається покупцем', [doc.customer.name, doc.customer.phone, doc.customer.city], ['Тарас Шевченко', '+380501112233', 'Львів']);
same('документ: сертифікат читається назад', giftBuyOf(doc), {
  nominal: 1000, fee: 100, kind: 'print', toName: 'Олена Коваль', who: 'other', receiver: { name: 'Олена Коваль', phone: '+380671112233' }
});
const el = build({ ...online, via: 'telegram' }, 50);
same('документ: електронний без адреси', [el.customer.city, el.shipping, el.total], [undefined, 0, 1050]);
ok('документ: жодного undefined для бази', !/undefined/.test(JSON.stringify(orderDoc(el), (_, v) => (v === undefined ? 'undefined' : v))));
same('документ: послуга — з рахунку воркера', build(selfLater, 120).total, 1120);

/* ---------- Та сама купівля ---------- */

const stamp = (f: F.GiftForm, num = 'G-1') => F.giftStamp(F.giftRequest(f, num, T90, 'uk'));
same('номер відбитка не міняє', stamp(other), stamp(other, 'G-2'));
ok('інша сума — інша купівля', stamp(other) !== stamp({ ...other, amount: '1 001' }));

/* ---------- Чернетка ---------- */

same('чернетка: туди й назад', F.giftDraft(JSON.stringify(other)), other);
same('чернетка: зіпсована', F.giftDraft('{oops'), F.EMPTY_GIFT);
same('чернетка: чужі типи', F.giftDraft('{"kind":"gold","amount":5,"mine":null,"via":[]}'), F.EMPTY_GIFT);

/* ---------- Тексти й розмітка ---------- */

const read = (p: string) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const used = ['components/GiftForm.tsx', 'components/GiftCheck.tsx', 'components/GiftPreview.tsx', 'components/GiftBanner.tsx', 'views/GiftView.tsx', 'lib/gift-form.ts']
  .flatMap((p) => [...read(p).matchAll(/'((?:gift|addr|cart|dlv|promo)\.[a-zA-Z0-9]+)'/g)].map((m) => m[1]));
for (const lang of LANGS)
  same(`тексти: усі ключі є (${lang})`, [...new Set(used)].filter((k) => !(k in UI[lang])), []);
for (const w of [800, 1200, 1600]) ok(`картинка ${w} на місці`, existsSync(new URL(`../public/img/gift/card-${w}.webp`, import.meta.url)));
ok('картинка для соцмереж на місці', existsSync(new URL('../public/img/gift/og.jpg', import.meta.url)));
ok('обидві мови мають сторінку', ['app/(shop)/gift/page.tsx', 'app/(shop)/en/gift/page.tsx'].every((p) => /revalidate = 300;/.test(read(p))));
ok('карта сайту знає обидві', /\/gift`/.test(read('app/sitemap.ts')) && /\/en\/gift`/.test(read('app/sitemap.ts')));

if (failed) {
  console.log(`\n${failed} перевірок не пройшло`);
  process.exit(1);
}
console.log('\nУсе гаразд');
