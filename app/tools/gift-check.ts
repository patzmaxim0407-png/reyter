/* ============================================================
   Перевірка подарункового сертифіката
   ------------------------------------------------------------
   Код, номінал, форми замовлень, читання брудних документів,
   тіло листа й розбір відповідей воркера. Без мережі: fetch
   підмінено, у прод нічого не йде.

   node --experimental-strip-types --no-warnings --import ./tools/ts-resolve-register.mjs tools/gift-check.ts
   ============================================================ */

import { existsSync, readFileSync } from 'node:fs';
import * as G from '../lib/gift.ts';
import { giftCheck, giftCreate, giftList, giftSet } from '../lib/gift-api.ts';
import { LANGS, t as ui } from '../lib/i18n.ts';
import { orderPlaced } from '../lib/notify.ts';
import { buildGiftOrder, buildMessage, buildOrder, orderNumber, type Customer, type Order } from '../lib/order.ts';
import { orderPaid, payCreate, payLink, payMap } from '../lib/pay.ts';
import { giftJust, giftSaveCode, giftSaved, giftSavedFor, promoSaveCode, promoSavedCode } from '../lib/promo.ts';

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

/* ---------- Код ---------- */

const CODE = 'RG-4K7PM-9QXTD';
const CODES: [string, unknown, string][] = [
  ['готовий код', CODE, CODE],
  ['нижній регістр', 'rg-4k7pm-9qxtd', CODE],
  ['без тире', 'RG4K7PM9QXTD', CODE],
  ['пробіли й довгі тире', '  RG – 4K7PM — 9QXTD ', CODE],
  ['нерозривний пробіл', 'RG\u00a04K7PM\u00a09QXTD', CODE],
  ['кириличні К, М, Х, Т', 'RG-4К7РМ-9QХТD', CODE],
  ['кирилиця малими', 'rg-4к7рм-9qхтd', CODE],
  ['зайві знаки', '«RG-4K7PM-9QXTD»!', CODE],
  ['S, Z, B замість 5, 2, 8', 'RG-SZB22-33344', 'RG-52822-33344'],
  ['кирилична З — трійка, В — вісімка', 'RG-ЗВ222-33344', 'RG-38222-33344'],
  ['9 знаків', 'RG-4K7PM-9QXT', ''],
  ['11 знаків', 'RG-4K7PM-9QXTDA', ''],
  ['чужий префікс', 'XG-4K7PM-9QXTD', ''],
  ['префікс не спочатку', 'A RG-4K7PM-9QXTD', ''],
  ['без префікса', '4K7PM-9QXTD', ''],
  ['нуль, якого немає в алфавіті', 'RG-0K7PM-9QXTD', ''],
  ['O, I, L, U теж немає', 'RG-OILU2-22222', ''],
  ['чужа літера не зникає мовчки', 'RG-4K7PM-9QXTDЖ', ''],
  ['порожньо', '', ''],
  ['null', null, ''],
  ['undefined', undefined, ''],
  ['обʼєкт', { code: CODE }, ''],
  ['масив', [CODE], '']
];
for (const [name, raw, want] of CODES) same('код: ' + name, G.giftNormalize(raw), want);
ok('алфавіт — 27 різних знаків', new Set(G.GIFT_ALPHABET).size === 27 && G.GIFT_ALPHABET.length === 27);
ok('повторна чистка нічого не міняє', G.giftNormalize(G.giftNormalize('rg szb22 33344')) === 'RG-52822-33344');

ok('недописаний код упізнаємо', G.giftLooksLike('rg-4k7p'));
ok('повний код теж схожий', G.giftLooksLike(CODE));
ok('пʼять знаків — ще ні', !G.giftLooksLike('RG-4K7'));
ok('промокод — не сертифікат', !G.giftLooksLike('XMAS10') && !G.giftLooksLike(null));

/* ---------- Номінал ---------- */

const NOMINALS: [unknown, number, string][] = [
  ['1 000', 1000, ''],
  ['1\u00a0000', 1000, ''],
  ['1000 грн', 1000, ''],
  ['1000грн.', 1000, ''],
  ['₴1000', 1000, ''],
  ['1,000', 1000, ''],
  ['1000,00', 1000, ''],
  [1000, 1000, ''],
  ['549', 549, 'min'],
  ['550', 550, ''],
  [900000, 900000, ''],
  [900001, 900001, 'max'],
  ['0', 0, 'min'],
  ['-1000', 0, 'min'],
  ['5e3', 0, 'empty'],
  ['1000.5', 0, 'empty'],
  ['1000,50', 0, 'empty'],
  ['тисяча', 0, 'empty'],
  ['', 0, 'empty'],
  ['   ', 0, 'empty'],
  [null, 0, 'empty'],
  [NaN, 0, 'empty'],
  [Infinity, 0, 'empty'],
  [{}, 0, 'empty']
];
for (const [raw, value, error] of NOMINALS) {
  same('номінал: ' + (JSON.stringify(raw) ?? 'undefined'), G.giftNominal(raw), { value, error });
}
ok('сотня девʼяток — це «забагато», а не поломка', G.giftNominal('9'.repeat(400)).error === 'max');

/* ---------- Номери ---------- */

const NOW = new Date(2026, 11, 24, 12);
for (const rand of [0, 0.5, 0.999999]) {
  ok('звичайне: вісім цифр, rand ' + rand, /^R-261224-[1-9]\d{7}$/.test(orderNumber(NOW, rand)), orderNumber(NOW, rand));
  ok('купівля: пʼять цифр, rand ' + rand,
     /^G-261224-[1-9]\d{4}$/.test(orderNumber(NOW, rand, { prefix: 'G-', digits: 5 })));
  ok('оплата сертифікатом: пʼять цифр, rand ' + rand,
     /^R-261224-[1-9]\d{4}$/.test(orderNumber(NOW, rand, { digits: 5 })));
}
ok('без випадкового числа теж вісім цифр', /^R-261224-\d{8}$/.test(orderNumber(NOW)));
{
  /* Пʼять цифр у воркера означають сертифікат, тож його правило беремо
     з його ж коду, а не з памʼяті. */
  const worker = readFileSync(new URL('../../worker/worker.js', import.meta.url), 'utf8');
  const rule = (name: string) => new RegExp(worker.match(new RegExp('const ' + name + ' = /(.+)/;'))![1]);
  const plain = orderNumber(NOW), spend = orderNumber(NOW, undefined, { digits: 5 });
  ok('воркер: звичайний номер — не сертифікатний', !rule('SPEND_RE').test(plain) && rule('SPEND_RE').test(spend));
  ok('воркер: форму номера приймає', rule('NUM_RE').test(plain));
  const many = new Set(Array.from({ length: 1000 }, () => orderNumber(NOW)));
  ok('тисяча замовлень за день — тисяча номерів', many.size === 1000, String(many.size));
}

/* ---------- Форми замовлень ---------- */

/** Що перевіряє validNewOrder() у firestore.rules. */
function rulesAccept(o: Order): boolean {
  const int = (n: number) => Number.isInteger(n) && n >= 0;
  return (
    o.num.length > 0 && o.num.length < 40 &&
    int(o.total) && o.total < 1000000 &&
    int(o.subtotal) && o.subtotal < 1000000 &&
    int(o.discount) && int(o.shipping) && o.shipping < 100000 &&
    (o.total === o.subtotal - o.discount || o.total === o.subtotal - o.discount + o.shipping) &&
    o.discount === (o.promoOff ?? 0) + (o.loyaltyOff ?? 0) &&
    (o.discount > 0 || o.promoCode === '') &&
    o.items.length > 0 && o.items.length <= 50
  );
}

const buyer = { name: 'Тарас Шевченко', phone: '+380971112233', email: 'taras@example.com' };
const np = { carrier: 'Нова Пошта', carrierId: 'np', city: 'Київ', branch: 'Відділення №5' };

function purchase(over: {
  nominal?: number; kind?: G.GiftKind; shipping?: number; gift?: Partial<G.GiftBuy>; address?: object; fee?: number;
} = {}): Order {
  const { nominal = 1000, kind = 'print', shipping = 80, address = np } = over;
  const fee = over.fee ?? G.GIFT_FEE[kind];
  return buildGiftOrder({
    num: orderNumber(NOW, 0.5, { prefix: 'G-', digits: 5 }),
    nominal, kind, fee, shipping,
    customer: {
      ...buyer, ...address, comment: '',
      giftBuy: { nominal, fee, kind, toName: 'Олена', who: 'self', ...over.gift }
    },
    now: NOW, lang: 'uk', t
  });
}

const toOther = purchase({ gift: { who: 'other', receiver: { name: 'Олена Пчілка', phone: '+380501112233' } } });
const toSelf = purchase({ shipping: 0 });
const online = purchase({ kind: 'online', shipping: 80, address: {}, gift: { who: 'other', via: 'email', at: 'olena@example.com' } });

same('позиції друкованого', toOther.items, [
  { id: 'GIFT-CARD', name: 'Подарунковий сертифікат', category: '', size: null, qty: 1, price: 1000 },
  { id: 'GIFT-FEE', name: 'Друк сертифіката', category: '', size: null, qty: 1, price: 100 }
]);
ok('друкований із доставкою: 1000 + 100 + 80', toOther.total === 1180 && toOther.subtotal === 1100);
ok('платить при отриманні — доставки в сумі немає', toSelf.total === 1100 && toSelf.shipping === 0);
ok('електронному доставку не рахуємо, хоч би що передали', online.total === 1050 && online.shipping === 0);
same('англійські назви', G.giftItems(550, 'online', 'en').map((i) => i.name), ['Gift card', 'Preparing the digital gift card']);

/* Збір у рахунку банку пише воркер — тими самими словами, що й сайт. */
const billSrc = readFileSync(new URL('../../worker/worker.js', import.meta.url), 'utf8').split('function giftBill(')[1] ?? '';
const feeName = (kind: 'print' | 'online', lang: 'uk' | 'en') => G.giftItems(550, kind, lang)[1].name;
same('збір у рахунку банку названо так само, як на сайті',
  [...billSrc.matchAll(/\(en \? '([^']+)' : '([^']+)'\)/g)].slice(0, 2).map((m) => [m[1], m[2]]),
  (['print', 'online'] as const).map((k) => [feeName(k, 'en'), feeName(k, 'uk')]));

const otherFee = purchase({ fee: 120 });
ok('послуга з воркера — і в позиції, і в сумі',
   otherFee.items[1].price === 120 && otherFee.items.reduce((s, i) => s + i.price * i.qty, 0) === otherFee.subtotal);

for (const nominal of [G.GIFT_MIN, 777, G.GIFT_MAX]) {
  for (const kind of ['print', 'online'] as const) {
    for (const shipping of [0, 80, 5000]) {
      const o = purchase({ nominal, kind, shipping });
      ok(`правила бази приймають: ${kind}, ${nominal}, доставка ${shipping}`, rulesAccept(o), String(o.total));
    }
  }
}

/* Звичайне замовлення, оплачене сертифікатом: total повний. */
const EMPTY = { products: [], stock: {}, categories: [] } as unknown as Parameters<typeof buildOrder>[0]['c'];
const shirt = {
  ...EMPTY,
  products: [{ id: 'TS-1', name: 'Футболка', price: 1000, category: 'tees', sizes: ['M'], images: [] }],
  categories: [{ id: 'tees', title: 'Футболки' }]
} as unknown as typeof EMPTY;

function sale(customer: Partial<Customer> = {}, num?: string): Order {
  return buildOrder({
    c: shirt, lines: [{ id: 'TS-1', size: 'M', qty: 1 }] as never,
    customer: { ...buyer, ...np, ...customer },
    subtotal: 1000, discount: 0, promoCode: '', shipping: 80, now: NOW, num, t
  });
}
const plain = sale();
const paidBy = sale({ gift: { code: CODE, off: 700 } }, 'R-261224-54999');
ok('правила бази приймають оплату сертифікатом', rulesAccept(paidBy) && rulesAccept(plain));
ok('сума замовлення лишається повною', paidBy.total === 1080 && paidBy.discount === 0);
ok('до сплати — без сертифіката', G.dueOf(paidBy) === 380);
ok('готовий номер не перебивається', paidBy.num === 'R-261224-54999');
ok('без номера — звичайний, вісім цифр', /^R-261224-\d{8}$/.test(plain.num));

/* ---------- Читання ---------- */

ok('купівлю впізнаємо', G.isGiftBuy(toOther) && G.isGiftBuy({ num: 'G-261224-48213' }));
ok('…і за самими позиціями', G.isGiftBuy({ items: toOther.items }));
ok('…і за самим покупцем', G.isGiftBuy({ customer: toOther.customer }));
ok('звичайне замовлення — не купівля', !G.isGiftBuy(plain) && !G.isGiftBuy(paidBy));
ok('товар із підкинутим giftBuy лишається товаром',
   !G.isGiftBuy({ num: 'R-1', items: plain.items, customer: toOther.customer }));
ok('службові позиції', G.isGiftItem('GIFT-CARD') && G.isGiftItem('GIFT-FEE') && !G.isGiftItem('TS-1') && !G.isGiftItem(null));

same('купівля читається назад', G.giftBuyOf(toOther), {
  nominal: 1000, fee: 100, kind: 'print', toName: 'Олена', who: 'other',
  receiver: { name: 'Олена Пчілка', phone: '+380501112233' }
});
same('рядки замість чисел', G.giftBuyOf({ customer: { giftBuy: { nominal: '1 000 грн', fee: '50', kind: 'online', toName: 5, via: 'пошта', at: ' a@b.c ' } } }), {
  nominal: 1000, fee: 50, kind: 'online', toName: '5', who: 'self', at: 'a@b.c'
});
same('номінал загубився — беремо з позицій', G.giftBuyOf({ items: toOther.items, customer: { giftBuy: {} } }), {
  nominal: 1000, fee: 100, kind: 'print', toName: '', who: 'self'
});

const JUNK: unknown[] = [null, undefined, 0, 'x', [], {}, { customer: null }, { customer: 'x' }, { customer: [] },
  { items: 'x', customer: { gift: 'x', giftBuy: 'x' } }, { items: [null, 5], customer: { gift: null, giftBuy: [] } },
  { num: {}, total: {}, customer: { gift: { code: {}, off: {} }, giftBuy: { nominal: {}, receiver: 7 } } }];
for (const j of JUNK) {
  let calm = true;
  try {
    calm = !G.isGiftBuy(j as never) && G.giftBuyOf(j as never) === null && G.giftPayOf(j as never) === null && G.dueOf(j as never) === 0;
  } catch { calm = false; }
  ok('брудний документ не валить читання: ' + JSON.stringify(j), calm);
}

const pay = (gift: unknown, total: unknown = 1000) => ({ total, customer: { gift } });
same('код вирівнюється, сума з рядка', G.giftPayOf(pay({ code: 'rg4k7pm9qxtd', off: '700' })), { code: CODE, off: 700 });
for (const off of [0, -5, NaN, Infinity, '', 'x', '-700', null, true]) {
  ok('off ' + String(off) + ' — не оплата', G.giftPayOf(pay({ code: CODE, off })) === null && G.dueOf(pay({ code: CODE, off })) === 1000);
}
ok('кривий код нічого не списує', G.dueOf(pay({ code: 'RG-1', off: 700 })) === 1000);
ok('off більший за суму — нуль, а не мінус', G.dueOf(pay({ code: CODE, off: 5000 })) === 0);
ok('сума рядком', G.dueOf(pay({ code: CODE, off: 700 }, '1 000')) === 300);
ok('суми немає або вона відʼємна', G.dueOf({}) === 0 && G.dueOf(pay(null, -50)) === 0 && G.dueOf(pay(null, NaN)) === 0);

/* ---------- Куди надіслати ---------- */

const line = (b: Partial<G.GiftBuy>, delivery = '') =>
  G.giftSendLine({ nominal: 1000, fee: 50, kind: 'online', toName: 'О', who: 'other', ...b }, delivery, t);
same('поштою', line({ via: 'email', at: 'x@y.z' }), 'на пошту x@y.z');
same('месенджером', line({ via: 'telegram', at: '+380501112233' }), 'у Telegram +380501112233');
same('чим — невідомо', line({ at: 'x@y.z' }), 'x@y.z');
same('друкований собі', line({ kind: 'print' }, 'Київ, №5'), 'Київ, №5');
same('друкований іншій людині', line({ kind: 'print', receiver: { name: 'Олена', phone: '+38050' } }, 'Київ, №5'), 'Київ, №5 · Отримувач: Олена, +38050');

for (const lang of LANGS) {
  for (const key of ['itemCard', 'itemPrint', 'itemOnline', 'kindPrint', 'kindOnline', 'receiver', 'toEmail', 'toMessenger']) {
    ok(`${lang}: gift.${key} перекладено`, ui('gift.' + key, lang) !== 'gift.' + key);
  }
}

/* ---------- Текст замовлення ---------- */

ok('звичайний текст про сертифікат мовчить', !/🎁|До сплати/.test(buildMessage(plain, t)) && plain.message!.startsWith('🛍 Замовлення №'));
ok('рядки сертифіката — одразу після «Разом»',
   paidBy.message!.replace(/[^\S\n]/g, ' ')
     .includes('Разом: 1 080 грн\n🎁 Сертифікат ' + CODE + ': −700 грн\nДо сплати: 380 грн\n'));
const msg = toOther.message!.replace(/[^\S\n]/g, ' ');
for (const part of ['🎁 Новий сертифікат №G-261224-55000', 'Номінал: 1 000 грн', 'На імʼя: Олена',
  'Друкований → Нова Пошта, Київ, Відділення №5 · Отримувач: Олена Пчілка, +380501112233',
  'Доставка: сплачено онлайн, 80 грн', 'Разом: 1 180 грн', '👤 Тарас Шевченко']) {
  ok('у тексті купівлі є «' + part + '»', msg.includes(part));
}
ok('купівля не зветься замовленням', !msg.includes('🛍'));
ok('електронний: куди надіслати', online.message!.includes('Електронний → на пошту olena@example.com') && !online.message!.includes('Доставка'));
ok('платить отримувач', toSelf.message!.includes('Доставка: платить отримувач'));

/* ---------- Запити до воркера ---------- */

let sent = '';
let answer: unknown = {};
globalThis.fetch = (async (_url: string, init: { body: string }) => {
  sent = init.body;
  if (answer === 'offline') throw new Error('offline');
  return { ok: true, status: 200, json: async () => answer };
}) as never;
const URL_ = 'https://worker.test';
const reply = <T,>(a: unknown, run: () => Promise<T>) => { answer = a; return run(); };

const PLAIN_BODY = 
  '{"type":"order","silent":false,"to":"taras@example.com","name":"Тарас Шевченко","phone":"+380971112233","orderNum":"R-261224-550","items":[{"name":"Футболка","category":"Футболки","size":"M","qty":1,"sum":"1 000 грн","parts":[]}],"total":"1 080 грн","subtotal":"1 000 грн","discount":"","shipping":"80 грн","promoCode":"","delivery":"Нова Пошта, Київ, Відділення №5","comment":"","note":"","confirm":"","source":"Сайт","lang":"uk"}';
const fixed = { ...plain, num: 'R-261224-550' };
await reply({}, () => orderPlaced({ workerUrl: URL_ }, fixed, 'uk', t));
same('тіло звичайного замовлення — байт у байт як до сертифікатів', sent.replace(/\u00a0/g, ' '), PLAIN_BODY);

await reply({}, () => orderPlaced({ workerUrl: URL_ }, paidBy, 'uk', t, 0));
const flat = (v: unknown) => JSON.parse(JSON.stringify(v).replace(/\u00a0/g, ' '));
let body = flat(JSON.parse(sent));
same('лист: оплата сертифікатом', body.gift, { code: CODE, off: '700 грн', due: '380 грн', left: '0 грн' });
ok('…а «разом» лишається повним і про купівлю ні слова', body.total === '1 080 грн' && !('giftBuy' in body));
await reply({}, () => orderPlaced({ workerUrl: URL_ }, paidBy, 'uk', t));
ok('залишок невідомий — порожньо, а не нуль', JSON.parse(sent).gift.left === '');
await reply({}, () => orderPlaced({ workerUrl: URL_ }, toOther, 'uk', t));
body = flat(JSON.parse(sent));
same('лист: купівля', body.giftBuy, {
  nominal: '1 000 грн', kind: 'print', toName: 'Олена', who: 'other',
  to: 'Нова Пошта, Київ, Відділення №5 · Отримувач: Олена Пчілка, +380501112233',
  toBuyer: 'Нова Пошта, Київ, Відділення №5 · Отримувач: Олена Пчілка, +380501112233',
  shipNote: 'сплачено онлайн, 80 грн'
});
ok('…без поля gift', !('gift' in body));

const bill = { orderNum: 'R-1', items: [{ id: 'TS-1', qty: 1 }] };
const oldAnswer = await reply({ ok: true, invoiceId: 'i', pageUrl: 'p', amount: 1080 }, () => payCreate(URL_, bill));
ok('без сертифіката запит поля gift не має', !('gift' in JSON.parse(sent)));
ok('старий воркер: ні paid, ні gift, ні giftError',
   oldAnswer.ok && oldAnswer.amount === 1080 && !oldAnswer.paid && !oldAnswer.gift && !oldAnswer.giftError);
const covered = await reply({ ok: true, paid: true, amount: 0, gift: { code: CODE, off: '1000', left: 0 } }, () => payCreate(URL_, { ...bill, gift: CODE }));
ok('код іде в запит', JSON.parse(sent).gift === CODE);
ok('усе закрито сертифікатом', covered.ok && covered.paid && covered.gift?.off === 1000 && covered.gift.left === 0);
const refused = await reply({ ok: false, giftError: true, reason: 'empty', left: 0, error: 'Порожній' }, () => payCreate(URL_, { ...bill, gift: CODE }));
ok('відмова через сертифікат', !refused.ok && refused.giftError === true && refused.reason === 'empty' && refused.error === 'Порожній');
const link = await reply({ ok: true, gift: { code: CODE, off: 700, left: 0 }, email: { ok: true } }, () => payLink(URL_, 'k', { ...bill, email: 'a@b.c', gift: CODE }));
ok('посилання менеджера теж із сертифікатом', JSON.parse(sent).gift === CODE && link.gift?.off === 700 && link.mailed);
ok('null замість відповіді — відмова, а не виняток', (await reply(null, () => payCreate(URL_, bill))).ok === false);

same('стан оплати: сертифікат без коду', await reply({ ok: true, paid: true, amount: 0, gift: { code: CODE, off: 700, left: 300 } }, () => orderPaid(URL_, 'R-1')),
  { ok: true, paid: true, refunded: false, amount: 0, gift: { off: 700, left: 300 }, buy: false });
ok('стан оплати: купівля', (await reply({ ok: true, paid: true, buy: true }, () => orderPaid(URL_, 'G-1'))).buy);

ok('виписка старого воркера: gifts — null', (await reply({ ok: true, map: {} }, () => payMap(URL_, 'k'))).gifts === null);
same('виписка з реєстром', (await reply({ ok: true, map: {}, gifts: {
  certs: { 'G-1': { code: null, nominal: '1000', left: 1000, state: '?', kind: 'online', toName: 'О' }, 'G-2': null },
  spends: { 'R-1': { code: CODE, off: 700, returned: 0, due: 300, state: '?' } } } }, () => payMap(URL_, 'k'))).gifts, {
  certs: { 'G-1': { code: '', nominal: 1000, left: 1000, state: 'waiting', kind: 'online', toName: 'О', note: '' } },
  spends: { 'R-1': { code: CODE, off: 700, returned: 0, due: 300, state: 'held', tail: '' } }
});

const want = { orderNum: 'G-1', nominal: 1000, kind: 'print' as const, toName: 'О', who: 'self' as const, shipping: 0, buyer, delivery: 'Київ' };
const made = await reply({ ok: true, orderNum: 'G-1', invoiceId: 'i', pageUrl: 'p', amount: 1100, nominal: 1000, fee: 100, shipping: 0 }, () => giftCreate(URL_, want));
ok('купівля: рахунок', made.ok && made.amount === 1100 && made.error === '' && JSON.parse(sent).type === 'gift-create');
const busy = await reply({ ok: false, reason: 'num', error: 'Номер зайнято' }, () => giftCreate(URL_, want));
ok('купівля: відмова словами воркера', !busy.ok && busy.reason === 'num' && busy.error === 'Номер зайнято');
ok('«ok» без адреси банку — теж відмова', !(await reply({ ok: true }, () => giftCreate(URL_, want))).ok);
const off = await reply('offline', () => giftCreate(URL_, want));
ok('воркера немає — є що сказати', !off.ok && !!off.error && off.reason === '');

same('код діє', await reply({ ok: true, valid: true, code: CODE, nominal: 1000, left: 300 }, () => giftCheck(URL_, 'rg4k7pm9qxtd')),
  { ok: true, valid: true, code: CODE, nominal: 1000, left: 300, reason: '', error: '' });
const spentCode = await reply({ ok: true, valid: false, reason: 'empty', error: 'Витрачено' }, () => giftCheck(URL_, CODE));
ok('код порожній', spentCode.ok && !spentCode.valid && spentCode.reason === 'empty' && spentCode.error === 'Витрачено');
ok('технічна відмова — не вирок кодові', !(await reply({ ok: true }, () => giftCheck(URL_, CODE))).ok);

const list = await reply({ ok: true, certs: [{ orderNum: 'G-1', code: CODE, nominal: 1000, state: 'active', made: Date.UTC(2026, 11, 24), info: null,
  spends: [{ orderNum: 'R-1', amount: 700, state: 'spent' }, null] }, 'x'], totals: { count: 1 } }, () => giftList(URL_, 'k'));
ok('список: криві рядки випадають, решта ціла',
   list.ok && list.certs.length === 1 && list.certs[0].spends.length === 1 && list.certs[0].info.buyer.name === '' && list.totals.left === 0);
ok('список: час — рядком ISO', list.certs[0].made === '2026-12-24T00:00:00.000Z');
const denied = await reply({ ok: false, error: 'Немає доступу' }, () => giftList(URL_, ''));
ok('список: без ключа — помилка', !denied.ok && denied.error === 'Немає доступу' && denied.certs.length === 0);
const back = await reply({ ok: true, spend: { orderNum: 'R-1', amount: 700, returned: 700, state: 'back' } }, () => giftSet(URL_, 'k', { op: 'back', orderNum: 'R-1', returned: 0 }));
same('дія менеджера', JSON.parse(sent), { op: 'back', orderNum: 'R-1', returned: 0, type: 'gift-set', key: 'k' });
ok('…і відповідь', back.ok && back.spend?.returned === 700 && !back.cert);

/* ---------- Памʼять пристрою ---------- */

const box = new Map<string, string>();
const store = {
  getItem: (k: string) => box.get(k) ?? null,
  setItem: (k: string, v: string) => void box.set(k, v),
  removeItem: (k: string) => void box.delete(k)
};
promoSaveCode('XMAS10', store);
const T0 = 1_800_000_000_000;
const MIN = 60_000;
const put = (uid: string, at = T0) => giftSaveCode('rg 4k7pm 9qxtd', uid, { at, store });
const readFor = (uid: string, now = T0) => {
  const r = giftSavedFor(uid, { now, store });
  return [r.saved?.code ?? '', r.gone, box.has('reyter:gift')];
};
put('uid-a');
ok('код лягає рівним, промокод поруч цілий',
   JSON.stringify(giftSaved(store)) === JSON.stringify({ code: CODE, uid: 'uid-a', at: T0 }) && promoSavedCode(store) === 'XMAS10');
same('код із кабінету — тій самій людині, хай і за місяць', readFor('uid-a', T0 + 30 * 24 * 60 * MIN), [CODE, '', true]);
same('…іншій людині — забуто', readFor('uid-b'), ['', 'left', false]);
put('uid-a');
same('…і гостеві', readFor(''), ['', 'left', false]);
put('');
same('код гостя — гостеві й тому, хто ввійшов', [readFor(''), readFor('uid-b', T0 + 23 * 60 * MIN)], [[CODE, '', true], [CODE, '', true]]);
same('код гостя за 25 годин — забуто', readFor('uid-b', T0 + 25 * 60 * MIN), ['', 'old', false]);
same('у кабінет сам лягає лише до 30 хвилин', [29, 31, -31].map((m) => giftJust(T0, T0 + m * MIN)), [true, false, false]);
for (const bad of ['сміття', CODE, '{}', 'null', '5', JSON.stringify({ code: CODE }), JSON.stringify({ code: CODE, uid: '', at: 'x' }), JSON.stringify({ code: 'RG-1', uid: '', at: T0 })]) {
  box.set('reyter:gift', bad);
  ok('зіпсований запис — нічого: ' + bad.slice(0, 40), giftSaved(store) === null && readFor('')[0] === '');
}
giftSaveCode('', '', { store });
ok('порожній код стирає', !box.has('reyter:gift') && box.has('reyter:promo'));
ok('на сервері тихо', giftSaved(null) === null);

/* ---------- Той самий рушій у воркері ---------- */

const theirs = new URL('../../worker/gifts.js', import.meta.url);
if (!existsSync(theirs)) {
  console.log('– пропущено: worker/gifts.js ще немає');
} else {
  const W = await import(theirs.href);
  for (const [name, raw, expected] of CODES) same('воркер, код: ' + name, W.giftNormalize(raw), expected);
  same('воркер: межі, послуга, алфавіт',
       [W.GIFT_MIN, W.GIFT_MAX, W.GIFT_FEE?.print, W.GIFT_FEE?.online, W.GIFT_ALPHABET],
       [G.GIFT_MIN, G.GIFT_MAX, G.GIFT_FEE.print, G.GIFT_FEE.online, G.GIFT_ALPHABET]);
}

console.log('\n' + (failed ? `розбіжностей: ${failed}` : 'усе зійшлося'));
process.exit(failed ? 1 : 0);
