/* ============================================================
   Перевірка: «Оплатити» ще раз просить суму замовлення
   ------------------------------------------------------------
   Рахунок банку живе пів години, тож другий рахунок — звичайна
   річ. Проганяємо весь шлях справжнім кодом: buildOrder → документ
   бази → payAgainOrder → payCreate → priceOrder воркера, — і
   вимагаємо того самого числа, що стоїть у замовленні.

   Мережі немає: відповіді бази й воркера підмінені.

   node --experimental-strip-types --import ./tools/ts-resolve-register.mjs tools/pay-again-check.ts
   ============================================================ */

import { readFileSync } from 'node:fs';
import { buildOrder } from '../lib/order.ts';
import { orderDoc } from '../lib/order-doc.ts';
import { payAgainInput, payAgainOrder } from '../lib/gift-checkout.ts';
import { payCreate, payLink } from '../lib/pay.ts';
import { promoCheck, type Promo } from '../lib/promo.ts';
import { discountFor, DEFAULT_RULES, type LevelNo } from '../lib/loyalty.ts';
import { t } from '../lib/i18n.ts';

let failed = 0;
function ok(name: string, cond: boolean, extra = '') {
  if (!cond) failed++;
  console.log((cond ? '✓ ' : '✗ ') + name + (extra ? ' — ' + extra : ''));
}

const src = readFileSync(new URL('../../worker/worker.js', import.meta.url), 'utf8');
const { priceOrder } = (
  await import('data:text/javascript;base64,' + Buffer.from(src + '\nexport const __t = { priceOrder };').toString('base64'))
).__t as { priceOrder: (d: unknown, idToken: string) => Promise<{ total: number }> };

const mail = 'me@x.ua';
const token = ['', Buffer.from(JSON.stringify({ email: mail })).toString('base64url'), ''].join('.');
const products = [
  { id: 'A', name: 'A', category: 'c', price: 550, sale: true },
  { id: 'B', name: 'B', category: 'c', price: 1390 }
];
const codes: Record<string, Promo> = {
  XMAS: { type: 'percent', value: 10, scope: 'all', excludeSale: true },
  MINE: { type: 'percent', value: 10, scope: 'all', email: mail }
};

const wrap = (v: unknown): object =>
  typeof v === 'string' ? { stringValue: v }
  : typeof v === 'boolean' ? { booleanValue: v }
  : typeof v === 'number' ? { integerValue: String(v) }
  : Array.isArray(v) ? { arrayValue: { values: v.map(wrap) } }
  : { mapValue: { fields: Object.fromEntries(Object.entries(v as object).map(([k, x]) => [k, wrap(x)])) } };

let level = 0;
let sent: Record<string, unknown> = {};
globalThis.fetch = (async (url: string, init?: { body?: string; headers?: Record<string, string> }) => {
  const path = decodeURIComponent(String(url).split('/documents/')[1] || '');
  if (!path) {
    // запит сайту до воркера — ловимо тіло
    sent = JSON.parse(init?.body || '{}');
    return new Response('{"ok":true}');
  }
  const mine = init?.headers?.Authorization === 'Bearer ' + token;
  const code = codes[path.replace('promos/', '')];
  const found =
    path === 'published/catalog' ? { products }
    : path === 'settings/public' ? { loyalty: { cap: DEFAULT_RULES.cap } }
    : path === 'loyalty/' + mail && mine ? { level }
    : code && (!code.email || mine) ? code
    : null;
  return found
    ? new Response(JSON.stringify((wrap(found) as { mapValue: object }).mapValue))
    : new Response('{}', { status: 404 });
}) as typeof fetch;

/** Документ замовлення — тим самим кодом, що й на оформленні. */
function made(o: { level?: number; code?: string; shipping?: number; loyaltyOn?: boolean }) {
  const lines = products.map((p) => ({ id: p.id, size: 'M', qty: 1 }));
  const lvl = o.level ?? 0;
  const res = o.code
    ? promoCheck(codes[o.code], products.map((p) => ({ ...p, qty: 1 })), null, lvl ? mail : '', { level: lvl })
    : null;
  const money = discountFor(
    (lvl || 1) as LevelNo,
    products.map((p) => ({ sum: p.price, category: p.category, sale: !!p.sale })),
    res?.discount ?? 0,
    DEFAULT_RULES,
    (o.loyaltyOn ?? true) && lvl > 0
  );
  return orderDoc(
    buildOrder({
      c: { products, categories: [] } as never,
      lines: lines as never,
      customer: { name: 'Т', phone: '+380670000000', email: mail } as never,
      subtotal: 1940,
      discount: money.total,
      promoCode: o.code ?? '',
      promoOff: money.promo,
      loyaltyOff: money.loyalty,
      loyaltyLevel: lvl,
      shipping: o.shipping ?? 0,
      now: new Date(),
      t
    })
  );
}

console.log('\nПОВТОРНИЙ РАХУНОК = ЗАМОВЛЕННЯ');
const cases: [string, Parameters<typeof made>[0], number][] = [
  ['гість без знижки', {}, 1940],
  ['гість, XMAS −10% без SALE', { code: 'XMAS' }, 1801],
  ['XMAS і доставка 90 у сумі', { code: 'XMAS', shipping: 90 }, 1891],
  ['рівень 2', { level: 2 }, 1862],
  ['рівень 3', { level: 3 }, 1785],
  ['рівень 4', { level: 4 }, 1649],
  ['XMAS + рівень 3', { code: 'XMAS', level: 3 }, 1646],
  ['персональний код + рівень 1', { code: 'MINE', level: 1 }, 1746],
  ['рівень 3, від знижки відмовився', { level: 3, loyaltyOn: false }, 1940]
];
for (const [name, o, want] of cases) {
  level = o.level ?? 0;
  const doc = made(o);
  const ctx = { lang: 'uk' as const, idToken: level ? token : '', previous: ['old'] };
  await payCreate('https://w.test', payAgainInput(payAgainOrder(doc), ctx));
  const bill = await priceOrder(sent, String(sent.idToken || ''));
  ok(name, doc.total === want && bill.total === want, `замовлення ${doc.total}, рахунок ${bill.total}, треба ${want}`);
}

console.log('\nЗАПИТ');
await payCreate('https://w.test', payAgainInput(payAgainOrder(made({ code: 'XMAS' })), { lang: 'uk', idToken: '', previous: ['old'] }));
ok('старий рахунок гасимо, пошту передаємо',
   JSON.stringify(sent.previousInvoiceIds) === '["old"]' && sent.to === mail && sent.type === 'pay-create');
const bare = payAgainOrder({ num: 'R-1', items: [{ id: 'A' }, null] });
ok('давнє замовлення без нових полів не ламається',
   bare.items.length === 1 && bare.items[0].qty === 1 && bare.promo === '' && bare.shipping === 0 && !bare.loyalty);

await payLink('https://w.test', 'k', { orderNum: 'R-1', items: [], email: mail, discount: 155, subtotal: 1940 });
ok('адмінка шле знижку й суму товарів із замовлення', sent.discount === 155 && sent.subtotal === 1940 && sent.type === 'pay-link');
await payLink('https://w.test', 'k', { orderNum: 'R-1', items: [], email: mail });
ok('знижки в замовленні не записано — поля немає', !('discount' in sent) && !('subtotal' in sent));
for (const junk of [null, '', '155', NaN, {}]) {
  await payLink('https://w.test', 'k', { orderNum: 'R-1', items: [], email: mail, discount: junk as never });
  ok('не число (' + JSON.stringify(junk) + ') не стає знижкою 0', !('discount' in sent));
}
await payLink('https://w.test', 'k', { orderNum: 'R-1', items: [], email: mail, discount: 0 });
ok('справжній нуль — це нуль', sent.discount === 0);

/* Обидва місця мусять іти цим шляхом, а не збирати запит самі */
const read = (p: string) => readFileSync(new URL('../components/' + p, import.meta.url), 'utf8');
ok('кабінет і оформлення беруть payAgainOrder',
   /const pay = payAgainOrder\(o\);/.test(read('OrdersTab.tsx')) &&
   /const again = payAgainOrder\(last/.test(read('CheckoutForm.tsx')) && /setPending\(again\)/.test(read('CheckoutForm.tsx')));
ok('кнопка передає токен покупця',
   /getIdToken\(\)/.test(read('PayAgain.tsx')) && /payAgainInput\(order, \{ lang, idToken/.test(read('PayAgain.tsx')));
ok('адмінка передає знижку й суму товарів', /discount: o\.discount,\s*subtotal: o\.subtotal,/.test(read('admin/OrdersAdmin.tsx')));

if (failed) {
  console.log(`\nрозбіжностей: ${failed}`);
  process.exit(1);
}
console.log('\nусе гаразд');
