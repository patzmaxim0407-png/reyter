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
import { shipLaterLine } from '../lib/gift-checkout.ts';
import * as F from '../lib/gift-form.ts';
import { LANGS, t as ui, UI } from '../lib/i18n.ts';
import { workerBody } from '../lib/notify.ts';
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

/* Клавіша за клавішею там, де стоїть курсор, — як у полі. */
const keys = (s: string) => {
  let v = '';
  let at = 0;
  for (const ch of s) {
    const raw = v.slice(0, at) + ch + v.slice(at);
    const mark = F.giftCaretMark(raw, at + 1);
    v = F.giftAmountTyped(v, raw);
    at = F.giftCaretAt(v, mark);
  }
  return plain(F.giftAmountLeft(v));
};
for (const [s, want] of [['1,000', '1 000'], ['1500,00', '1 500'], ['600.00', '600'], ['12500', '12 500'], ['12,500', '12 500']])
  same(`клавішами «${s}»`, keys(s), want);

/* ---------- Телефон ---------- */

for (const [raw, want] of [
  ['+380671112233', '+380671112233'], ['(067) 111-22-33', '+380671112233'], ['067.111.22.33', '+380671112233'],
  ['\u202d+380 67 111 2233\u202c', '+380671112233'], ['8 067 111 22 33', '+380671112233'], ['0671112233', '+380671112233'],
  ['380 67 111–22–33', '+380671112233'], ['0048600700800', '+48600700800'], ['+48 600 700 800', '+48600700800'],
  ['+376 312 345', '+376312345'], ['00298 123456', '+298123456'], ['376 312 345', ''], ['+376 312 34', ''],
  ['067 111 22', ''], ['+380 67 111 22 3', ''], ['050-111-2', ''], ['06711122334', ''], ['@olena_k', ''], ['тел 0671112233', ''], ['', '']
]) same(`телефон «${raw}»`, F.giftPhone(raw), want);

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

/* Одне правило на три поля, і далі йде вже зведений номер. */
const COPIED = '\u202d(067) 111 2233\u202c';
const copied = F.giftRequest({ ...other, phone: '8 050 111 22 33', receiverPhone: COPIED }, 'G-1', T90, 'uk');
same('у воркер ідуть зведені номери', [copied.buyer.phone, copied.receiver?.phone], ['+380501112233', '+380671112233']);
for (const via of ['telegram', 'whatsapp', 'viber'] as const) {
  same(`${via}: зведений контакт`, F.giftAt({ ...online, via, who: 'other', atPhone: COPIED }), '+380671112233');
  same(`${via}: неповний номер`, fields({ ...online, via, who: 'other', atPhone: '067 111 22' }), ['atPhone']);
}
same('логін лишається логіном', F.giftAt({ ...login, via: 'telegram' }), '@olena_k');
same('неповний телефон покупця — під ним', fields({ ...other, phone: '050-111-2' }), ['phone']);

const mail = (n: number) => 'a'.repeat(n - 12) + '@example.com';
same('пошта 119 знаків', fields({ ...selfLater, email: mail(119) }), []);
same('пошта 120 знаків', keyOf({ ...selfLater, email: mail(120) }, 'email'), 'gift.longEmail');
same('пошта отримувача 120 знаків', keyOf({ ...online, who: 'other', atEmail: mail(120) }, 'atEmail'), 'gift.longEmail');

/* ---------- Відмова воркера: під яким полем ---------- */

same('contact: винен покупець', F.giftRefusedAt({ ...other, phone: '050-111-2' }, 'contact'), 'phone');
same('contact: винен отримувач', F.giftRefusedAt({ ...other, receiverPhone: '1' }, 'contact'), 'receiverPhone');
same('contact: усе гаразд — нікого не винуватимо', F.giftRefusedAt(other, 'contact'), '');
same('решта причин', (['nominal', 'name', 'bank', 'off', ''] as const).map((r) => F.giftRefusedAt(other, r)), ['amount', 'toName', '', '', '']);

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
same('документ: доставку при отриманні видно з ціною', plain(shipLaterLine(build(selfLater), 'uk')), 'Доставку (≈90 грн) оплатите у відділенні при отриманні.');
same('документ: сплачена чи електронна — без неї', [doc.customer.shipLater, el.customer.shipLater], [undefined, undefined]);

/* ---------- Та сама купівля ---------- */

const stamp = (f: F.GiftForm, num = 'G-1') => F.giftStamp(F.giftRequest(f, num, T90, 'uk'));
same('номер відбитка не міняє', stamp(other), stamp(other, 'G-2'));
ok('інша сума — інша купівля', stamp(other) !== stamp({ ...other, amount: '1 001' }));

/* ---------- Чернетка ---------- */

same('чернетка: туди й назад', F.giftDraft(JSON.stringify(other)), other);
same('чернетка: зіпсована', F.giftDraft('{oops'), F.EMPTY_GIFT);
same('чернетка: чужі типи', F.giftDraft('{"kind":"gold","amount":5,"mine":null,"via":[]}'), F.EMPTY_GIFT);

/* ---------- Оплачено: подарунок забуваємо ---------- */

const gone: F.GiftForm = { ...other, comment: 'передзвоніть', atEmail: 'o@example.com', atPhone: '@olena_k' };
same('забули подарунок, покупець лишився', F.giftForget(gone), {
  ...F.EMPTY_GIFT, name: BASE.name, phone: BASE.phone, email: BASE.email, mine: KYIV
});
const typing: F.GiftForm = { ...gone, toName: 'Ігор', receiverName: 'Ігор Коваль', receiverPhone: '0501112233' };
const kept = F.giftForget(typing, gone);
same('поки питали, вписали нового отримувача: він лишається', [kept.who, kept.toName, kept.receiverName, kept.receiverPhone], ['other', 'Ігор', 'Ігор Коваль', '0501112233']);
same('а решта від першого — ні', [kept.amount, kept.comment, kept.theirs, kept.atPhone], ['', '', EMPTY_FORM, '']);
const renamed = F.giftForget({ ...gone, toName: 'Ігор', amount: '2 000' }, gone);
same('змінили лише імʼя й суму: отримувача першого немає', [renamed.toName, renamed.amount, renamed.who, renamed.atPhone], ['Ігор', '2 000', 'self', '']);

/* ---------- Наступний подарунок, початий до оплати першого ---------- */

const memory = new Map<string, string>();
Object.defineProperty(globalThis, 'sessionStorage', {
  configurable: true,
  value: { getItem: (k: string) => memory.get(k) ?? null, setItem: (k: string, v: string) => memory.set(k, v), removeItem: (k: string) => memory.delete(k) }
});
const D = await import('../lib/gift-draft.ts');
const bank = { stamp: 's', num: 'G-1', invoiceId: 'i', pageUrl: 'u', at: 1, form: gone };
const second: F.GiftForm = { ...gone, amount: '2 000', toName: 'Ігор', receiverName: 'Ігор Коваль', receiverPhone: '0501112233', comment: 'запакуйте окремо' };
D.saveLast(bank);
D.saveDraft(second);
D.giftBought('G-1');
same('оплатили перший: вписаний другий лишився', [D.readDraft().amount, D.readDraft().toName, D.readDraft().receiverName, D.readDraft().comment], ['2 000', 'Ігор', 'Ігор Коваль', 'запакуйте окремо']);
D.saveLast(bank);
D.saveDraft(gone);
D.giftBought('G-1');
same('нічого не змінили: подарунок забуто', [D.readDraft().amount, D.readDraft().toName, D.readDraft().who], ['', '', 'self']);
D.saveLast({ ...bank, form: undefined });
D.saveDraft(gone);
D.giftBought('G-1');
same('памʼять без форми (попередня версія сайту): теж забуто', D.readDraft().toName, '');

same('той самий подарунок: доставка подорожчала', [F.giftSame(gone, { ...gone }), F.giftSame(gone, { ...gone, amount: '9 000' }), F.giftSame(gone, { ...gone, receiverName: 'Інша' })], [true, false, false]);

/* ---------- Delete перед пробілом тисяч ---------- */

const del = (prev: string, raw: string, at: number) => F.giftAmountTyped(prev, F.giftAmountDelete(prev, raw, at));
same('1| 500 → 100', plain(del('1 500', '1500', 1)), '100');
same('1| 500,00 → 100,00', plain(del('1 500,00', '1500,00', 1)), '100,00');
same('12| 500 → 1 200', plain(del('12 500', '12500', 2)), '1 200');
same('Delete перед цифрою — як було', plain(del('1 500', '1 00', 2)), '100');

/* ---------- Доставка при отриманні без ціни ---------- */

for (const [name, tariff, want] of [
  ['ціну знаємо', { state: 'ok', cost: 94, estimate: false }, 94], ['ще рахуємо', { state: 'wait' }, true], ['Нова Пошта мовчить', { state: 'failed' }, true]
] as const) {
  const o = F.giftOrder({ f: { ...BASE, kind: 'print', who: 'self', payShip: 'later', mine: KYIV }, num: 'G-1', tariff: tariff as F.GiftTariff, fee: 100, invoiceId: '', now: new Date(0), lang: 'uk', t });
  same(`при отриманні, ${name}`, o.customer.shipLater, want);
  same(`лист, ${name}`, plain(String(workerBody(o, 'uk', t).shipLater)), want === true ? 'за тарифом перевізника' : '≈94 грн');
}

/* ---------- Кабінет після оплати ---------- */

const bought = (who: 'self' | 'other', email: unknown = 'Taras@Example.com') => ({
  num: 'G-261224-10001', items: [{ id: 'GIFT-CARD', price: 1000, qty: 1 }], customer: { email, giftBuy: { nominal: 1000, kind: 'print', toName: 'О', who } }
});
same('собі, увійшовши: уже в кабінеті', F.giftCabinet(bought('self'), 'taras@example.com'), { here: true, mail: 'Taras@Example.com' });
same('собі, гість: увійти з цією поштою', F.giftCabinet(bought('self'), ''), { here: false, mail: 'Taras@Example.com' });
same('собі, але зайшли іншою поштою', F.giftCabinet(bought('self'), 'olena@example.com')?.here, false);
same('іншому — про кабінет ні слова', F.giftCabinet(bought('other'), 'taras@example.com'), null);
same('купівлі браузер не памʼятає', F.giftCabinet(null, 'taras@example.com'), null);
same('купівля без пошти', F.giftCabinet(bought('self', ''), ''), null);

/* ---------- Тексти й розмітка ---------- */

const read = (p: string) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const used = ['components/GiftForm.tsx', 'components/GiftCheck.tsx', 'components/GiftPreview.tsx', 'components/GiftBanner.tsx', 'components/GiftThanks.tsx', 'components/Wallet.tsx', 'components/WalletPaper.tsx', 'components/GiftOffer.tsx', 'components/PromosTab.tsx', 'views/GiftView.tsx', 'lib/gift-form.ts']
  .flatMap((p) => [...read(p).matchAll(/'((?:gift|addr|cart|dlv|promo|wallet|giftpay|acc)\.[a-zA-Z0-9]+)'/g)].map((m) => m[1]));
for (const lang of LANGS)
  same(`тексти: усі ключі є (${lang})`, [...new Set(used)].filter((k) => !(k in UI[lang])), []);
for (const w of [800, 1200, 1600]) ok(`картинка ${w} на місці`, existsSync(new URL(`../public/img/gift/card-${w}.webp`, import.meta.url)));
ok('картинка для соцмереж на місці', existsSync(new URL('../public/img/gift/og.jpg', import.meta.url)));
ok('обидві мови мають сторінку', ['app/(shop)/gift/page.tsx', 'app/(shop)/en/gift/page.tsx'].every((p) => /revalidate = 300;/.test(read(p))));
ok('карта сайту знає обидві', /\/gift`/.test(read('app/sitemap.ts')) && /\/en\/gift`/.test(read('app/sitemap.ts')));

const form = read('components/GiftForm.tsx');
for (const what of ['name', 'tel', 'email'])
  ok(`автозаповнення: ${what} отримувача — окремо від покупця`, form.includes(`autoComplete="section-receiver ${what}"`));

/* Chromium 94–104 не знає cqw: кожному розміру тексту — запасний. Коду на
   картці його не треба: успадкований вміщається й на 320 px. */
for (const css of ['styles/gift.css', 'styles/wallet.css']) {
  const all = read(css);
  const spare = all.split('@supports not (width: 1cqw)').slice(1).map((x) => x.split('\n}\n')[0]).join();
  const names = [...all.matchAll(/([^{}]+)\{[^{}]*font-size:[^;]*cqw[^{}]*\}/g)].map((m) => m[1].replace(/\/\*[^]*?\*\//g, '').trim());
  same(`${css}: без cqw текст теж має розмір`, names.filter((n) => n !== '.wallet-card__code span' && !spare.includes(n + ' {')), []);
}

if (failed) {
  console.log(`\n${failed} перевірок не пройшло`);
  process.exit(1);
}
console.log('\nУсе гаразд');
