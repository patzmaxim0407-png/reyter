/* ============================================================
   Перевірка оплати сертифікатом
   ------------------------------------------------------------
   Розрахунок, розбір єдиного поля, номери, відповіді воркера, що
   лягає в замовлення і що шле повторна оплата. Без мережі: воркер
   тут — модель реєстру з розділу 5 специфікації.

   node --experimental-strip-types --no-warnings --import ./tools/ts-resolve-register.mjs tools/gift-pay-check.ts
   ============================================================ */

import { readFileSync } from 'node:fs';

import { onlineStatus, trackerHint, trackerSteps } from '../lib/account.ts';
import { getOrders, setStorage } from '../lib/cart.ts';
import { uah } from '../lib/catalog.ts';
import * as C from '../lib/gift-checkout.ts';
import { giftItems } from '../lib/gift.ts';
import { giftCheck, giftTake } from '../lib/gift-api.ts';
import { LANGS, t as ui } from '../lib/i18n.ts';
import { loyaltyTerms } from '../lib/loyalty-terms.ts';
import { workerBody } from '../lib/notify.ts';
import { orderDoc, orderDocId, writeKeyedDoc } from '../lib/order-doc.ts';
import { orderNumber, withoutShipping, type Order } from '../lib/order.ts';
import { payCreate, type PayInvoice } from '../lib/pay.ts';

let failed = 0;
function ok(name: string, cond: boolean, extra = '') {
  if (!cond) failed++;
  console.log(`${cond ? '✓' : '✗'} ${name}${extra ? ' — ' + extra : ''}`);
}
function same(name: string, got: unknown, want: unknown) {
  // нерозривний пробіл у сумах — вигляд, а не зміст
  const a = JSON.stringify(got)?.replace(/\u00a0/g, ' ');
  const b = JSON.stringify(want)?.replace(/\u00a0/g, ' ');
  ok(name, a === b, a === b ? '' : `маємо ${a}, а мало бути ${b}`);
}
const t = (k: string) => ui(k, 'uk');
const A = 'RG-4K7PM-9QXTD';
const B = 'RG-22222-33333';

/* ---------- Єдине поле ---------- */

same('поле: сертифікат', C.readCode(' rg 4k7pm 9qxtd '), { kind: 'gift', code: A });
same('поле: недописаний сертифікат не йде в промокоди', C.readCode('RG-4K7PM'), { kind: 'gift', code: '' });
same('поле: промокод', C.readCode(' xmas 10 '), { kind: 'promo', code: 'XMAS10' });
same('поле: коротке RG — ще промокод', C.readCode('RG10'), { kind: 'promo', code: 'RG10' });
same('поле: порожнє', C.readCode('   '), null);
for (const text of [`Код: ${A}`, `${A} на 1000 грн`, `${A} ${A}`, A + A, 'РГ-4K7PM-9QXTD', 'рг 4к7рм 9qхтd', `Ваш сертифікат:\n«${A}».`, 'RG 10 знижка, RG-4K7PM-9QXTD']) {
  same(`поле, вставлене: ${JSON.stringify(text)}`, C.readCode(text), { kind: 'gift', code: A });
}
same('поле: недописаний із підписом', C.readCode('Код: RG-4K7PM-9QX'), { kind: 'gift', code: '' });
same('поле: зайвий знак — не вгадуємо', C.readCode(A + 'A'), { kind: 'gift', code: '' });
same('поле: без RG — спершу промокод', C.readCode('4k7pm-9qxtd'), { kind: 'promo', code: '4K7PM-9QXTD', maybe: A });
same('поле: звичайний промокод сертифікатом не вважаємо', [C.readCode('WELCOME10'), C.readCode('BERG-2026')], [{ kind: 'promo', code: 'WELCOME10' }, { kind: 'promo', code: 'BERG-2026' }]);
same('незнайома причина — технічна, а не «немає такого»', C.giftReasonKey('teapot'), 'giftpay.offline');
for (const r of ['shape', 'missing', 'blocked', 'empty', 'offline', 'retry', 'old', 'changed', 'prices', 'theirs', 'unsent', 'notTaken', 'typed', 'typedSkip', 'atBranch', 'checking']) {
  for (const lang of LANGS) {
    const text = ui('giftpay.' + r, lang);
    ok(`текст ${r} (${lang})`, text !== 'giftpay.' + r && text.length > 15);
  }
}

/* ---------- Розрахунок ---------- */

same('частково', C.giftSplit(1000, 0, { left: 700 }), { off: 700, due: 300, after: 0 });
same('повністю, решта лишається', C.giftSplit(1000, 0, { left: 1500 }), { off: 1000, due: 0, after: 500 });
same('рівно', C.giftSplit(1000, 0, { left: 1000 }), { off: 1000, due: 0, after: 0 });
same('доставку сертифікат не покриває', C.giftSplit(1000, 80, { left: 5000 }), { off: 1000, due: 80, after: 4000 });
same('товар за нуль — списувати нічого', C.giftSplit(0, 80, { left: 500 }), { off: 0, due: 80, after: 500 });
same('частину тримає чуже замовлення', C.giftSplit(1000, 0, { left: 700, can: 200 }), { off: 200, due: 800, after: 500 });
same('товарів менше, ніж вільно', C.giftSplit(150, 0, { left: 700, can: 200 }), { off: 150, due: 0, after: 550 });

/* ---------- Відповідь воркера ---------- */

const bill = (x: Partial<PayInvoice>): PayInvoice => ({
  ok: true, invoiceId: 'inv', pageUrl: 'https://bank/inv', amount: 0, error: '', paid: false, ...x
});
const gift = { code: A, left: 700 };
const seen = { subtotal: 1000, discount: 0, shipping: 0, gift };
const verdict = (x: Partial<PayInvoice>, s = seen) => C.giftVerdict(bill(x), s);
const paid = (off: number, left: number) => ({ paid: true, invoiceId: '', pageUrl: '', gift: { code: A, off, left } });
const covered = (off: number, left: number) => ({ ...paid(off, left), paid: false, covered: true });

same('збіглось — пишемо', verdict({ amount: 300, gift: { code: A, off: 700, left: 0 } }), { do: 'write', off: 700 });
same('списалось менше — питаємо', verdict({ amount: 600, gift: { code: A, off: 400, left: 0 } }),
  { do: 'ask', gift: { code: A, left: 400 } });
same('решту тримає чуже замовлення — питаємо, і друге натискання проходить', (() => {
  const x = { amount: 800, gift: { code: A, off: 200, left: 500 } };
  const v = verdict(x);
  return [v, v.do === 'ask' && verdict(x, { ...seen, gift: v.gift }).do];
})(), [{ do: 'ask', gift: { code: A, left: 700, can: 200 } }, 'write']);
same('рахунок не з наших чисел — перечитати ціни', verdict({ amount: 370, gift: { code: A, off: 700, left: 0 } }), { do: 'stale', gift: { code: A, left: 700 } });
const sums = (goods: number, discount: number, shipping: number) => ({ amount: goods - discount + shipping - 700, sums: { goods, discount, promoOff: discount, loyalty: 0, shipping }, gift: { code: A, off: 700, left: 0 } });
same('товари, знижка, доставка в рахунку ті самі', verdict(sums(1000, 0, 0)).do, 'write');
for (const [name, x] of [['ціна', sums(1100, 0, 0)], ['знижка', sums(1100, 100, 0)], ['доставка', sums(920, 0, 80)]] as const) {
  same(`у рахунку інша ${name} — не пишемо, навіть якщо сума та сама`, verdict(x).do, 'stale');
}
same('старий воркер: рахунок на повну суму', verdict({ amount: 1000 }), { do: 'old' });
same('відповідь про чужий код', verdict({ amount: 300, gift: { code: B, off: 700, left: 0 } }), { do: 'old' });
same('немає звʼязку', verdict({ ok: false }), { do: 'fail' });
same('ok без сторінки банку', verdict({ pageUrl: '', amount: 300, gift: { code: A, off: 700, left: 0 } }), { do: 'fail' });
same('сертифікат відмовив', verdict({ ok: false, giftError: true, reason: 'empty' }), { do: 'drop' });
same('збій реєстру чи банку сертифіката не знімає', verdict({ ok: false, giftError: true, reason: 'off' }), { do: 'off' });
same('промокод закрив усе — off нуль, але це успіх', verdict(covered(0, 700), { ...seen, discount: 1000 }), { do: 'write', off: 0 });
same('причина — словами воркера', C.giftRefusal({ reason: 'empty', error: 'Саме оплачують' }, 'uk'), 'Саме оплачують');
same('англійською — своя', C.giftRefusal({ reason: 'empty', error: 'Саме оплачують' }, 'en'), ui('giftpay.empty', 'en'));
same('номер зайнятий', verdict({ ok: false, giftError: true, reason: 'num' }), { do: 'num' });
same('номер уже оплачено — він чужий', verdict({ ok: false, paidAlready: true }), { do: 'num' });
const full = { ...seen, gift: { code: A, left: 5000 } };
same('закрито повністю: відкладено', verdict(covered(1000, 4000), full), { do: 'write', off: 1000 });
same('закрито повністю: уже списано', verdict(paid(1000, 4000), full), { do: 'write', off: 1000 });
same('подешевшало — у базу не пишемо', verdict({ ...covered(800, 4200), sums: { goods: 800, discount: 0, promoOff: 0, loyalty: 0, shipping: 0 } }, full).do, 'stale');
same('списане за інше — номер не наш', verdict(paid(600, 4400), full), { do: 'num' });

{
  // ціни не зійшлись і після перечитування: друге натискання — згода на числа воркера
  const x = { ...covered(738, 4262), sums: { goods: 820, discount: 82, promoOff: 82, loyalty: 0, shipping: 0 } };
  const v = verdict(x, full);
  same('згода на числа воркера', v.do === 'stale' && v.sums && verdict(x, { subtotal: v.sums.goods, discount: v.sums.discount, shipping: 0, gift: v.gift }).do, 'write');
}

/* ---------- Номер і повтори ---------- */

const LOST = bill({ ok: false, invoiceId: '', pageUrl: '' });
const LOST_BILL = { ...LOST, lost: true };
let seq = 0;
const newNum = () => 'R-261224-' + (10000 + ++seq);
function box(init: Record<string, string> = {}) {
  const m = new Map(Object.entries(init));
  return { m, getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
}
const cart = { code: A, promo: '', loyalty: false, shipping: 0, items: [{ id: 'A1', size: 'M', qty: 1 }], phone: '+380 50 111 22 33', email: 'a@b.co', address: 'Львів, №1', name: 'Олена', comment: '', confirm: { method: 'messenger', messenger: 'telegram', phoneMode: 'main', altPhone: '' } };
{
  const store = box();
  const day = 24 * 3600_000;
  const asked: { num: string; previous: string[] }[] = [];
  const go = async (over: object = {}, answer = bill({ ...covered(1000, 4000) }), now = 1e12, more: object = {}) => {
    await C.giftBill({
      ...full, ...more, store, now, newNum, print: C.giftPrint({ ...cart, ...over }),
      create: async (num, previous) => (asked.push({ num, previous }), answer)
    });
    return asked.at(-1)!.num;
  };
  const first = await go({}, LOST);
  same('відповідь загубилась — номер той самий, хай і в новій вкладці', await go(), first);
  same('телефон записано інакше — людина та сама', await go({ phone: '0501112233' }), first);
  for (const [name, over] of [
    ['кількість', { items: [{ id: 'A1', size: 'M', qty: 2 }] }], ['розмір', { items: [{ id: 'A1', size: 'L', qty: 1 }] }],
    ['телефон', { phone: '+380671112233' }], ['адреса', { address: 'Київ, №2' }], ['доставка в сумі', { shipping: 80 }],
    ['імʼя', { name: 'Ольга' }], ['коментар', { comment: 'Передзвоніть' }], ['месенджер', { confirm: { ...cart.confirm, messenger: 'viber' } }],
    ['інший телефон', { confirm: { ...cart.confirm, phoneMode: 'other', altPhone: '+380501112244' } }], ['логін', { confirm: { ...cart.confirm, telegram: 'olena' } }]
  ] as const) {
    const was = await go();
    ok(`інше замовлення (${name}) — інший номер`, (await go(over)) !== was);
  }
  const was = await go();
  same('за добу ще той самий', await go({}, undefined, 1e12 + day - 1), was);
  ok('через добу вже новий', (await go({}, undefined, 1e12 + day + 1)) !== was);

  C.giftTryDone(store);
  const one = await go({}, bill({ invoiceId: 'x', amount: 300, gift: { code: A, off: 700, left: 0 } }), 1e12, { gift });
  same('рахунок є, а замовлення ще не писали — номер той самий, попередній рахунок гасимо',
    [await go({}, LOST, 1e12, { gift }), asked.at(-1)!.previous], [one, ['x']]);
  C.giftTryDone(store);
  const w = await go();
  ok('уже пробували записати з іншими сумами — номер новий', (await go({}, undefined, 1e12, { subtotal: 1200 })) !== w);
  C.giftTryDone(store);
  C.giftTryTold('чужий', store);
  ok('магазину вже сказали — лише про цей номер', !C.giftTryRead(store).told);
  const told = await go();
  C.giftTryTold(told, store);
  ok('магазину вже сказали', C.giftTryRead(store).told === true);
  await go({ address: 'Київ' });
  ok('про нове замовлення ще ні', !C.giftTryRead(store).told);
  C.giftTryDone(store);
  same('записане — забуто', C.giftTryRead(store), { num: '', print: '', at: 0, previous: [] });
}
same('криве сховище не валить форму', C.giftTryRead(box({ 'reyter:gift-try': '{"num":5,"previous":"a"}' })), { num: '', print: '', at: 0, previous: [] });
{
  const nums = ['R-261224-55555', 'R-261224-66666'];
  const r = await C.giftBill({
    ...full, print: 'x', store: box(), newNum: () => nums.shift()!,
    create: async (num) => num.endsWith('55555') ? bill({ ok: false, giftError: true, reason: 'num' }) : bill(covered(1000, 4000))
  });
  same('зайнятий номер міняємо самі', [r.num, r.verdict.do], ['R-261224-66666', 'write']);
  let calls = 0;
  const no = await C.giftBill({ ...full, print: 'x', store: box(), newNum, create: async () => (calls++, bill({ ok: false, giftError: true, reason: 'num' })) });
  same('і не без кінця', [calls, no.verdict.do], [2, 'fail']);
}

/* ---------- Покинута спроба ---------- */
{
  const day = 24 * 3600_000;
  type Old = { orderNum: string; code?: string };
  type Ask = { num: string; replaces: Old[] };
  const lab = () => {
    const store = box();
    const asked: Ask[] = [];
    const put = (answer: PayInvoice | ((a: Ask) => PayInvoice)) => async (num: string, _p: string[], replaces: Old[]) => {
      asked.push({ num, replaces });
      return typeof answer === 'function' ? answer(asked.at(-1)!) : answer;
    };
    const pay = (over: object = {}, answer: PayInvoice | ((a: Ask) => PayInvoice) = bill(covered(1000, 4000)), more: object = {}) =>
      C.giftBill({ ...full, store, now: 1e12, newNum, print: C.giftPrint({ ...cart, ...over }), create: put(answer), ...more });
    const card = (num: string, answer: PayInvoice = bill({ amount: 1000 })) => C.cardBill({ num, store, create: put(answer) });
    return { store, asked, pay, card, last: () => asked.at(-1)! };
  };
  const by = (orderNum: string, code = A) => ({ orderNum, code });
  const before = (orderNum: string, paidNow: boolean) => bill({ ok: false, pageUrl: '', reason: 'before', before: { orderNum, paid: paidNow } });

  let x = lab();
  const a = (await x.pay()).num;
  same('перша спроба нічого не замінює', x.last().replaces, []);
  await x.pay();
  same('повтор того самого себе не називає', x.last(), { num: a, replaces: [] });
  const b = (await x.pay({ name: 'Ольга' })).num;
  same('змінили — новий замінює старий', [b !== a, x.last().replaces], [true, [by(a)]]);
  await x.pay({ name: 'Ольга' });
  same('повтор називає те саме', x.last(), { num: b, replaces: [by(a)] });
  await x.pay({ name: 'Ольга' }, undefined, { now: 1e12 + day + 1 });
  same('минула доба — заміна, і названо всіх', x.last().replaces, [by(b), by(a)]);
  same('усіх пробували записати — магазин має знати', C.giftTryWritten(x.store), [b, a]);
  await x.pay({ code: B }, bill({ ...covered(1000, 4000), gift: { code: B, off: 1000, left: 4000 } }), { gift: { code: B, left: 5000 } });
  same('інший сертифікат: доводимо кодом, яким платили тоді', x.last().replaces[0].code, A);
  for (let i = 0; i < 12; i++) await x.pay({ comment: 'c' + i });
  same('більше десяти воркер не бере', x.last().replaces.length, 10);

  x = lab();
  const one = (await x.pay()).num;
  const two = (await x.pay({ comment: 'x' }, LOST_BILL)).num;
  const three = await x.pay({ comment: 'y' });
  same('відповідь на заміну загубилась — третя називає обидві', x.last(), { num: three.num, replaces: [by(two), by(one)] });
  same('невідправлене до бази магазинові не називаємо', C.giftTryWritten(x.store), [one]);

  x = lab();
  const held = (await x.pay()).num;
  let r = await x.card('R-1', LOST_BILL);
  same('карткою, відповіді немає — далі не йдемо', [r.stop, x.last().replaces], ['off', [by(held)]]);
  r = await x.card('R-2', bill({ ok: false, reason: 'off' }));
  same('спроба карткою — теж спроба, без коду', [r.stop, x.last().replaces], ['off', [{ orderNum: 'R-1' }, by(held)]]);
  const back = await x.pay();
  same('повернулись до сертифіката — номер новий', [back.num !== held, x.last().replaces.map((o) => o.orderNum)], [true, ['R-2', 'R-1', held]]);
  r = await x.card('R-3');
  same('карткою — старе замінено, записане названо', [r.stop, C.giftTryWritten(x.store)], ['', [back.num, held]]);
  r = await x.card('R-4', before(held, false));
  same('за старе саме платять — чекаємо, спроби памʼятаємо', [r.stop, C.giftTryRead(x.store).olds?.length], ['before', 6]);
  r = await x.card('R-5', before(held, true));
  same('старе сплачено — сказали й забули', [r.stop, C.giftTryRead(x.store).olds], ['before', undefined]);
  r = await x.card('R-6');
  same('наступне — нова покупка', [r.stop, x.last()], ['', { num: 'R-6', replaces: [] }]);
  r = await x.card('R-7', LOST_BILL);
  same('звичайне замовлення, відповіді немає — як досі', [r.stop, x.last(), x.store.m.size], ['', { num: 'R-7', replaces: [] }, 0]);

  x = lab();
  const spent = (await x.pay()).num;
  const v = await x.pay({ name: 'Ольга' }, before(spent, true));
  same('сплачене старе: другого мовчки не оформлюємо', v.verdict, { do: 'before', num: spent, paid: true });
  await x.pay({ name: 'Ольга' });
  same('друге натискання — нова покупка', x.last().replaces, []);

  const DEAD = bill({ ok: false, giftError: true, reason: 'num', gone: true });
  for (const how of ['сертифікатом', 'карткою']) {
    x = lab();
    const dead = (await x.pay()).num;
    const said = how === 'карткою' ? (await x.card('R-8', DEAD)).stop : (await x.pay({}, DEAD)).verdict.do;
    same(`чинне вже інше (${how}): кажемо, нового номера самі не беремо`, [said, x.asked.length], ['gone', 2]);
    await x.pay();
    same(`і наступне натискання чисте (${how})`, [x.last().num !== dead, x.last().replaces], [true, []]);
  }

  x = lab();
  const no = (await x.pay()).num;
  C.giftTryRefused(no, x.store);
  same('база відхилила числа — номер той самий', (await x.pay({ promo: '' , loyalty: true }, undefined, { subtotal: 1000 })).num, no);
  C.giftTryPaid('чужий', x.store);
  same('сплатили інше — спробу памʼятаємо', C.giftTryRead(x.store).num, no);
  C.giftTryPaid(no, x.store);
  same('сплатили з кабінету — забули', C.giftTryRead(x.store).num, '');

  let sent: Record<string, unknown> = {};
  const real = globalThis.fetch;
  globalThis.fetch = (async (_u: unknown, i: { body: string }) => {
    sent = JSON.parse(i.body);
    return Response.json({ ok: false, reason: 'before', before: { orderNum: 'R-9', paid: true }, gone: true });
  }) as never;
  const said = await payCreate('https://w', { orderNum: 'R-8', items: [], replaces: [by('R-9')] });
  same('replaces у запиті, before і gone у відповіді', [sent.replaces, said.before, said.gone], [[by('R-9')], { orderNum: 'R-9', paid: true }, true]);
  await payCreate('https://w', { orderNum: 'R-8', items: [], replaces: [] });
  ok('звичайний запит без replaces', !('replaces' in sent));
  same('списання за заміненим', (await giftTake('https://w', { orderNum: 'R-9', code: A })).gone, true);
  globalThis.fetch = real;
}
same('повтор за заміненим', C.payAgainVerdict(bill({ ok: false, reason: 'num', gone: true }), 0, true), 'gone');

const no = (error: string, more: object = {}) => ({ ok: false, reason: '', error, ...more });
/* Причину цих відмов воркер каже лише словами. Переписали їх там —
   має впасти тут, а не мовчки зіпсуватись англійський текст. */
const spoken = ['worker.js', 'gifts.js'].map((f) => readFileSync(new URL('../../worker/' + f, import.meta.url), 'utf8')).join('\n');
const inEnglish = (error: string, reason = '') => C.giftRefusal({ error, reason }, 'en');
for (const [phrase, key, reason] of [
  ['Для цього замовлення вже виставляли кілька рахунків. Зачекайте десять хвилин або напишіть нам.', 'often'],
  ['У замовленні немає жодного товару з каталогу', 'noGoods'],
  ['Гроші цього сертифіката тримає інше замовлення, яке саме оплачують. Спробуйте за кілька хвилин', 'held', 'empty'],
  ['Забагато запитів на оплату. Спробуйте за хвилину.', 'minute'],
  ['Попередні запити на оплату ще виконуються. Спробуйте за хвилину.', 'minute'],
  ['Забагато спроб. Зачекайте хвилину.', 'minute', 'often'],
  ['Сертифікати зараз недоступні. Спробуйте за кілька хвилин', 'minute', 'off'],
  ['Спробуйте за кілька хвилин', 'minute', 'off'],
  ['Замовлення щойно змінилось. Спробуйте ще раз', 'minute', 'off'],
  ['Сертифікати тимчасово недоступні. Спробуйте трохи згодом', 'minute', 'off'],
  ['Банк не відповів, що з попереднім рахунком. Спробуйте за хвилину', 'minute', 'off'],
  ['Банк не відповів, тож рахунку поки немає. Спробуйте за хвилину', 'minute', 'off']
]) {
  ok(`воркер так і каже: ${phrase}`, spoken.includes(`'${phrase}'`));
  same(`і англійською це ${key}`, inEnglish(phrase, reason), ui('giftpay.' + key, 'en'));
}
{
  const wait = [...spoken.matchAll(/'([^'\n]*(?:Спробуйте за|Зачекайте) [^'\n]*хвилин[^'\n]*)'/g)].map((m) => m[1]);
  const lost = wait.filter((x) => ![ui('giftpay.minute', 'en'), ui('giftpay.often', 'en'), ui('giftpay.held', 'en')].includes(inEnglish(x)));
  ok('кожне «зачекайте» воркера сайт упізнає', wait.length >= 10 && !lost.length, `${wait.length}; ${lost.join(' | ')}`);
}
const held = no('Гроші цього сертифіката тримає інше замовлення, яке саме оплачують. Спробуйте за кілька хвилин', { reason: 'empty' });
same('гроші тримає інше замовлення — сертифікат не знімаємо', verdict({ ...held, giftError: true }), { do: 'busy' });
for (const [name, x, key] of [
  ['немає відповіді', no('Немає звʼязку', { lost: true }), 'retry'], ['забагато рахунків', no('Для цього замовлення вже виставляли кілька рахунків. Зачекайте десять хвилин або напишіть нам.'), 'often'],
  ['товар зняли', no('У замовленні немає жодного товару з каталогу'), 'noGoods'], ['гроші тримає інше', held, 'held'], ['решта', no('Щось інше'), 'refused']
] as const) same(`англійською: ${name}`, C.giftRefusal(x, 'en'), ui('giftpay.' + key, 'en'));
same('ті самі товари', [C.sameGoods([{ id: 'a', size: 'M', qty: 1 }, { id: 'b', qty: 2 }], [{ id: 'b', size: '', qty: 2 }, { id: 'a', size: 'M', qty: 1 }]), C.sameGoods([{ id: 'a', qty: 1 }], [{ id: 'a', qty: 2 }]), C.sameGoods(undefined, [{ id: 'a' }])], [true, false, false]);

ok('номер із сертифікатом — пʼять цифр', /^R-\d{6}-\d{5}$/.test(orderNumber(new Date(), undefined, { digits: 5 })));
ok('звичайний — вісім', /^R-\d{6}-\d{8}$/.test(orderNumber(new Date())));

/* ---------- Один документ на замовлення ---------- */
{
  const KEY = '0123456789abcdef0123';
  same('id: сертифікат, купівля, звичайне', [
    orderDocId({ num: 'R-1', customer: { gift: { code: A, off: 5 } } }, KEY), orderDocId({ num: 'G-261224-10001' }, KEY),
    orderDocId({ num: 'R-1', customer: {} }, KEY), orderDocId({ num: 'G-261224-10001' }, '')
  ], ['R-1-0123456789ab', 'G-261224-10001-0123456789ab', '', '']);

  const denied = Object.assign(new Error('ні'), { code: 'permission-denied' });
  /** База: новий документ приймає, наявний переписати не дає. */
  const base = (good = (_: object) => true) => {
    const docs = new Map<string, object>();
    return { docs, set: async (x: Record<string, unknown>) => { if (docs.has('k') || !good(x)) throw denied; docs.set('k', x); } };
  };
  const D = { num: 'R-1', promoOff: 1 };
  const code = (p: Promise<unknown>) => p.then((x) => x, (e) => e.code ?? 'інше');
  {
    const b = base(); const store = box();
    void writeKeyedDoc(async (x) => { await b.set(x); return new Promise(() => {}); }, D, 'k', store);
    await new Promise((r) => setTimeout(r));
    same('записано, а відповідь не прийшла: повтор — успіх, документ один', [await code(writeKeyedDoc(b.set, D, 'k', store)), b.docs.size], ['k', 1]);
  }
  {
    const b = base(() => false); const store = box();
    same('перша в житті спроба й відмова — справжня', await code(writeKeyedDoc(b.set, D, 'k', store)), 'permission-denied');
    same('і вдруге теж: позначку прибрано', await code(writeKeyedDoc(b.set, D, 'k', store)), 'permission-denied');
  }
  {
    const b = base((x) => !('promoOff' in x)); const store = box();
    same('старі правила: повтор без розкладеної знижки', [await code(writeKeyedDoc(b.set, D, 'k', store)), b.docs.get('k')], ['k', { num: 'R-1' }]);
  }
  {
    // перша стояла в черзі без звʼязку, і база відхилила її аж тепер
    const b = base(() => false); const store = box();
    let wake = () => {};
    const slow = writeKeyedDoc(async (x) => { await new Promise<void>((r) => (wake = r)); await b.set(x); }, { num: 'R-1' }, 'k', store).catch(() => {});
    await new Promise((r) => setTimeout(r));
    const second = writeKeyedDoc(async (x) => { wake(); await new Promise((r) => setTimeout(r, 5)); wake(); await new Promise((r) => setTimeout(r, 5)); await b.set(x); }, D, 'k', store);
    same('запізніла відмова не видає себе за запис', [await code(second), await slow], ['permission-denied', undefined]);
  }
  same('криве сховище не заважає записати', await code(writeKeyedDoc(base().set, D, 'k', box({ 'reyter:order-sent': '{"a":1}' }))), 'k');
}

/* ---------- Списання й межі часу ---------- */
{
  const real = globalThis.fetch;
  const run = async <T,>(answers: (object | 'lost')[], fn: () => Promise<T>) => {
    let n = 0;
    globalThis.fetch = (async () => {
      const x = answers[Math.min(n++, answers.length - 1)];
      if (x === 'lost') throw new TypeError('немає');
      return new Response(JSON.stringify(x));
    }) as typeof fetch;
    const out = await fn();
    globalThis.fetch = real;
    return { out, n };
  };
  const take = () => giftTake('https://w.test', { orderNum: 'R-1', code: A });
  const yes = { ok: true, gift: { off: 1000, left: 500 } };
  const a = await run(['lost', { ok: false, reason: 'off' }, yes], take);
  same('списання: до трьох спроб', [a.n, a.out.ok, a.out.off, a.out.left], [3, true, 1000, 500]);
  const b = await run(['lost'], take);
  same('списання: мовчить — не вигадуємо причини', [b.n, b.out.ok, b.out.reason], [3, false, 'off']);
  const c = await run([{ ok: false, reason: 'empty', left: 1000, error: 'Порожньо' }], take);
  same('списання: відмову не повторюємо, left її не скасовує', [c.n, c.out.ok, c.out.reason], [1, false, 'empty']);
  same('списання: чому — словами', [C.giftTakeRefusal(c.out, 'uk'), C.giftTakeRefusal(c.out, 'en'), C.giftTakeRefusal({ reason: 'back', error: 'x' }, 'en')],
    ['Порожньо', ui('giftpay.empty', 'en'), ui('giftpay.notNow', 'en')]);

  const waits: (number | undefined)[] = [];
  const timer = globalThis.setTimeout;
  const spy = async (fn: () => Promise<unknown>) => {
    globalThis.setTimeout = ((f: () => void, ms?: number) => (waits.push(ms), timer(f, ms))) as never;
    await run([yes], fn);
    globalThis.setTimeout = timer;
  };
  await spy(() => giftCheck('https://w.test', A));
  await spy(() => payCreate('https://w.test', { orderNum: 'R-1', items: [], gift: A }));
  await spy(take);
  const n = waits.length;
  await spy(() => payCreate('https://w.test', { orderNum: 'R-1', items: [] }));
  same('межі часу: перевірка, рахунок, списання; звичайний рахунок — без межі', [waits.slice(0, n), waits.length - n], [[15000, 40000, 10000], 0]);
  same('не дочекались — undefined', await C.within(new Promise(() => {}), 5), undefined);
}

/* ---------- Що лягає в замовлення ---------- */

const item = { id: 'A1', name: 'Боксери', category: 'Боксери', size: 'M', qty: 2, price: 500 };
const plain: Order = {
  num: 'R-261224-111', date: '2026-12-24T10:00:00.000Z', items: [item], subtotal: 1000, discount: 100,
  promoCode: 'XMAS10', promoOff: 100, loyaltyOff: 0, loyaltyLevel: 0, shipping: 80, total: 980,
  customer: { name: 'Олена', phone: '+380501112233', email: 'a@b.co' } as Order['customer']
};
const mine = C.withGift(plain, 'R-261224-12345', { code: A, off: 700 }, t);
{
  const w = C.withSums(plain, { goods: 1200, discount: 150, promoOff: 120, loyalty: 30, shipping: 80 });
  same('замовлення за числами воркера', [w.subtotal, w.discount, w.promoOff, w.loyaltyOff, w.total], [1200, 150, 120, 30, 1130]);
}
same('у customer.gift — код і off воркера', mine.customer.gift, { code: A, off: 700 });
same('сума замовлення повна', [mine.total, mine.discount], [980, 100]);
ok('текст знає новий номер і доплату', !!mine.message?.includes('R-261224-12345') &&
  mine.message.includes(A) && /До сплати: 280 грн/.test(mine.message));
ok('початкове замовлення не зачеплено', !plain.customer.gift && plain.num === 'R-261224-111');
{
  const again = withoutShipping(mine, '', t);
  same('повтор без доставки береже сертифікат', again.customer.gift, { code: A, off: 700 });
  const doc = orderDoc(again as never);
  same('і в документі теж', (doc.customer as Order['customer']).gift, { code: A, off: 700 });
  ok('нового поля верхнього рівня немає', !('gift' in doc));
}
ok('нульового списання в замовленні немає', !C.withGift(plain, 'R-1', { code: A, off: 0 }, t).customer.gift);

/* ---------- Повторна оплата ---------- */

const ctx = { lang: 'uk' as const, idToken: 'tok', previous: ['old'] };
async function sentBy(input: Parameters<typeof payCreate>[1]) {
  let body: Record<string, unknown> = {};
  const real = globalThis.fetch;
  globalThis.fetch = (async (_u: string, init: RequestInit) => {
    body = JSON.parse(String(init.body));
    return new Response('{"ok":false}');
  }) as typeof fetch;
  await payCreate('https://worker.test', input);
  globalThis.fetch = real;
  return body;
}
{
  const o = C.payAgainOrder({ ...plain, loyaltyOff: 40 });
  const body = await sentBy(C.payAgainInput(o, ctx));
  ok('телефон шлемо', body.phone === '+380501112233');
  same('звичайне: усе для тієї самої суми',
    [body.promo, body.shipping, body.idToken, body.loyalty, body.previousInvoiceIds, body.items],
    ['XMAS10', 80, 'tok', true, ['old'], [{ id: 'A1', size: 'M', qty: 2 }]]);
  ok('звичайне: про сертифікат ані слова', !('gift' in body));
  same('відмовлену знижку рівня не нав’язуємо', (await sentBy(C.payAgainInput(C.payAgainOrder({ ...plain }), ctx))).loyalty, false);
}
{
  const o = C.payAgainOrder({ ...mine });
  same('із сертифікатом: видно, скільки доплатити', [o.total, o.due], [980, 280]);
  same('із сертифікатом: код іде у запит', (await sentBy(C.payAgainInput(o, ctx))).gift, A);
  ok('без сертифіката — на вибір', !('gift' in (await sentBy(C.payAgainInput(o, { ...ctx, skipGift: true })))));
}
{
  const o = C.payAgainOrder({
    num: 'G-261224-48213', items: giftItems(1000, 'print'), total: 1180, shipping: 80, promoCode: 'X',
    customer: { email: 'a@b.co', giftBuy: { nominal: 1000, kind: 'print', toName: 'Олена' } }
  });
  const body = await sentBy(C.payAgainInput(o, ctx));
  same('купівля: лише номер', [body.orderNum, body.items, body.promo, body.shipping, body.idToken, 'gift' in body],
    ['G-261224-48213', [], '', 0, '', false]);
}
same('брудний документ не валить кабінет', C.payAgainOrder({ items: 'x', customer: null }).items, []);

const again = (x: Partial<PayInvoice>, sum = 300, card = true) => C.payAgainVerdict(bill(x), sum, card);
same('повтор: та сама сума — у банк', again({ amount: 300, gift: { code: A, off: 700, left: 0 } }), 'go');
same('повтор: інша сума — спершу спитати', again({ amount: 500, gift: { code: A, off: 500, left: 0 } }), 'ask');
same('повтор: старий воркер', again({ amount: 1000 }), 'old');
same('повтор: сертифікат відмовив', again({ ok: false, giftError: true, reason: 'empty' }), 'nogift');
same('повтор: технічний збій — ще раз, а не повна сума', again({ ok: false, giftError: true, reason: 'off' }), 'fail');
same('повтор: уже оплачено', again({ ok: false, paidAlready: true }), 'paid');
same('повтор: сертифікат закриває — лишилось списати', again({ covered: true, pageUrl: '', gift: { code: A, off: 1000, left: 0 } }, 0), 'take');
same('повтор: усе закрив сертифікат', again({ paid: true, pageUrl: '', gift: { code: A, off: 1000, left: 0 } }, 0), 'paid');
same('повтор: списав менеджер — суму спершу показуємо', again({ amount: 300, gift: { code: '', off: 700, left: 0 } }, 1000, false), 'ask');
same('повтор: немає звʼязку', again({ ok: false, pageUrl: '' }), 'fail');
same('повтор без сертифіката на повну суму', again({ amount: 1000 }, 1000, false), 'go');

/* ---------- Код у кабінеті й на /gift ---------- */
{
  const long = 'Вітаю зі святом! '.repeat(30);
  same('код далеко в повідомленні', C.findCode(`${long}Код: ${A}, гарних покупок`), A);
  same('код на межі шматків', [185, 195, 199, 200, 201, 299].map((n) => C.findCode('я '.repeat(n).slice(0, n) + ' ' + A)), Array(6).fill(A));
  same('без «RG-»', C.findCode(A.slice(3)), A);
  same('коду немає', ['', 'SALE10', 'RG-7K2', long].map(C.findCode), ['', '', '', '']);
  same('чому не код', ['  ', 'RG-7K2', 'RG-7K2M0-Q94TD', 'RG-7K2MX-Q94TО', 'OLENA10', 'ЗНИЖКА', '7K2MX-Q9IT0', '123', 'два слова'].map(C.whyNot),
    ['need', 'shape', 'chars', 'chars', 'promo', 'promo', 'chars', 'shape', 'shape']);
}

/* ---------- Суми й коди не рвуться між рядками ---------- */
ok('сума: пробіл перед валютою нерозривний', uah(820, 'uk') === '820\u00a0грн' && uah(820, 'en') === 'UAH\u00a0820');
ok('сума: звичайних пробілів немає й у тисячах', !/ /.test(uah(12500, 'uk') + uah(12500, 'en')), JSON.stringify(uah(12500, 'uk')));
for (const l of ['uk', 'en'] as const)
  ok(`giftpay.shape, ${l}: зразок коду не рветься після дефіса`, ui('giftpay.shape', l).includes('RG-\u2060XXXXX-\u2060XXXXX'));

/* ---------- Доставка у відділенні ---------- */
{
  const later = (shipLater: unknown, more: object = {}) => ({ ...mine, shipping: 0, ...more, customer: { ...mine.customer, shipLater } }) as Order;
  same('доставка у відділенні: рядок', [C.shipLaterLine(later(94), 'uk'), C.shipLaterLine(later(94), 'en')],
    ['Доставку (≈94 грн) оплатите у відділенні при отриманні.', 'You will pay for delivery (≈UAH 94) at the branch on pickup.']);
  same('суми не знали — без неї', C.shipLaterLine(later(true), 'uk'), t('giftpay.atBranchPlain'));
  same('безкоштовна, сплачена, звичайне замовлення, порожньо — мовчимо', [later(undefined), later(94, { shipping: 94 }), { ...plain, shipping: 0 }, null].map((o) => C.shipLaterLine(o, 'uk')), ['', '', '', '']);
  const body = (o: Order) => workerBody(o, 'uk', t) as Record<string, unknown>;
  same('у лист: з ціною, без ціни, звичайне', [body(later(94)).shipLater, body(later(true)).shipLater, 'shipLater' in body({ ...plain, shipping: 0 })], ['≈94 грн', 'за тарифом перевізника', false]);
  const buy = (kind: 'print' | 'online', who: 'self' | 'other') => ({ num: 'G-261224-1', shipping: 0, items: giftItems(1000, kind), customer: { giftBuy: { nominal: 1000, kind, who, toName: 'О', ...(kind === 'online' ? { via: 'telegram', at: '@olena' } : { receiver: { name: 'Olena', phone: '1' } }) } } });
  same('друкований собі — так, електронний і чужому — ні', [buy('print', 'self'), buy('online', 'self'), buy('print', 'other')].map((o) => !!C.shipLaterLine(o, 'uk')), [true, false, false]);
  const en = (workerBody({ ...plain, ...buy('online', 'other') } as never, 'en', (k) => ui(k, 'en')) as { giftBuy: { to: string; toBuyer: string } }).giftBuy;
  same('куди надіслати: магазину — українською, покупцеві — його мовою', [en.to, en.toBuyer], [t('gift.toMessenger').replace('{via}', 'Telegram') + ' @olena', ui('gift.toMessenger', 'en').replace('{via}', 'Telegram') + ' @olena']);
}

/* ---------- Кабінет і умови ---------- */

for (const bad of ['{"a":1}', '"x"', '5', '[null,3,"a",{"num":"R-1"}]']) {
  setStorage(box({ 'reyter:orders': bad }));
  same(`зіпсована історія ${bad}`, getOrders().map((o) => o.num), bad.startsWith('[') ? ['R-1'] : []);
}
setStorage(null);
ok('купівля: підказка не бреше сплаченому', !/щойно надійде|once it is paid/.test(ui('giftpay.stNew', 'uk') + ui('giftpay.stNew', 'en')));

same('електронний: три кроки', trackerSteps('confirmed', t, true).map((s) => s.id), ['new', 'confirmed', 'done']);
same('електронний: «Відправлено» — ще не крок назад', [onlineStatus('shipped'), trackerSteps('shipped', t, true)[1].current], ['confirmed', true]);
ok('електронний: жодної посилки', ['new', 'confirmed', 'packing', 'shipped', 'done'].every((s) => !/посилк|накладн/i.test(trackerHint(s, t, true))));
same('звичайний крокомір той самий', [trackerSteps('shipped', t).length, trackerHint('shipped', t)], [5, t('st.shippedHint')]);
for (const lang of LANGS) {
  ok(`умови лояльності кажуть про сертифікат (${lang})`,
    loyaltyTerms(lang).some((x) => /сертифікат|gift card/i.test(x.title) && x.body.length === 2));
}

console.log(failed ? `\n${failed} ✗` : '\nусе гаразд');
process.exit(failed ? 1 : 0);
