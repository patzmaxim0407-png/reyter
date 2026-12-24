/* ============================================================
   Перевірка: сайт і рахунок банку дають ту саму знижку
   ------------------------------------------------------------
   Знижку рахують двічі: promoCheck() показує її в кошику, а
   promoOff() у воркері ставить у рахунок Monobank. Розійшлись —
   покупець платить не ту суму, яку щойно бачив. 24.12.2026 так
   ледь не сталося з XMAS10: воркер не знав про excludeSale.

   Проганяємо ОДНІ Й ТІ САМІ входи через обидві справжні функції.
   Воркер вантажимо копією в памʼяті з дописаним export — сам
   worker.js мусить лишатись без import і без зайвих експортів.
   Мережі немає: відповіді бази підмінені.

   node --experimental-strip-types --import ./tools/ts-resolve-register.mjs tools/promo-parity-check.ts
   ============================================================ */

import { readFileSync } from 'node:fs';
import { promoCheck, type Promo, type PromoItem } from '../lib/promo.ts';

let failed = 0;
function ok(name: string, cond: boolean, extra = '') {
  if (!cond) failed++;
  console.log((cond ? '✓ ' : '✗ ') + name + (extra ? ' — ' + extra : ''));
}

type Line = PromoItem & { category: string };
interface Bill { discount: number; promoOff: number; total: number; goods: number }
const src = readFileSync(new URL('../../worker/worker.js', import.meta.url), 'utf8');
ok('worker.js лишається без import', !/^\s*import\s/m.test(src));

const { promoOff, priceOrder } = (
  await import(
    'data:text/javascript;base64,' +
      Buffer.from(src + '\nexport const __t = { promoOff, priceOrder };').toString('base64')
  )
).__t as {
  promoOff: (p: unknown, lines: Line[], email: string, level: number) => number;
  priceOrder: (d: unknown, idToken: string) => Promise<Bill>;
};

/* ---------- Таблиця випадків ---------- */

const A: Line = { id: 'A', category: 'briefs', categories: ['briefs', 'new'], price: 1000, qty: 1 };
const S: Line = { id: 'S', category: 'swim', categories: ['swim'], price: 500, qty: 1, sale: true };
const C: Line = { id: 'C', category: 'home', price: 465, qty: 3 };
const mix = [A, S];
const all = [A, S, C];

interface Case {
  name: string;
  promo: Promo;
  cart: Line[];
  want: number;
  level?: number;
  email?: string;
}
const ten = { type: 'percent', value: 10, scope: 'all', active: true } as const;

const cases: Case[] = [
  { name: 'весь кошик −10%', promo: ten, cart: mix, want: 150 },
  { name: 'умови XMAS10: SALE не входить', promo: { ...ten, excludeSale: true }, cart: mix, want: 100 },
  { name: 'excludeSale, у кошику лише SALE', promo: { ...ten, excludeSale: true }, cart: [S], want: 0 },
  { name: 'excludeSale: false', promo: { ...ten, excludeSale: false }, cart: mix, want: 150 },
  { name: 'головна категорія', promo: { ...ten, scope: 'categories', categories: ['briefs'], products: [] }, cart: all, want: 100 },
  { name: 'друга категорія товару', promo: { ...ten, scope: 'categories', categories: ['new'] }, cart: all, want: 100 },
  { name: 'кілька категорій', promo: { ...ten, scope: 'categories', categories: ['new', 'home'] }, cart: all, want: 239 },
  { name: 'категорія без поля categories у товарі', promo: { ...ten, scope: 'categories', categories: ['home'] }, cart: all, want: 139 },
  { name: 'категорії разом із excludeSale', promo: { ...ten, scope: 'categories', categories: ['briefs', 'swim'], excludeSale: true }, cart: all, want: 100 },
  { name: 'чужа категорія', promo: { ...ten, scope: 'categories', categories: ['socks'] }, cart: all, want: 0 },
  { name: 'порожній перелік категорій', promo: { ...ten, scope: 'categories', categories: [] }, cart: all, want: 0 },
  { name: 'товари', promo: { ...ten, scope: 'products', products: ['A', 'C'], categories: [] }, cart: all, want: 239 },
  { name: 'чужий товар', promo: { ...ten, scope: 'products', products: ['Z'] }, cart: all, want: 0 },
  { name: 'fixed 200', promo: { ...ten, type: 'fixed', value: 200 }, cart: mix, want: 200 },
  { name: 'fixed більший за кошик', promo: { ...ten, type: 'fixed', value: 5000 }, cart: mix, want: 1500 },
  { name: 'fixed більший за дозволену частину', promo: { ...ten, type: 'fixed', value: 5000, excludeSale: true }, cart: mix, want: 1000 },
  { name: 'percent із дробом — униз', promo: ten, cart: [{ ...C, qty: 1 }], want: 46 },
  { name: 'percent 100', promo: { ...ten, value: 100 }, cart: mix, want: 1500 },
  { name: 'код без type — відсоток', promo: { value: 10 }, cart: mix, want: 150 },
  { name: 'мінімальна сума рівно', promo: { ...ten, minTotal: 1500 }, cart: mix, want: 150 },
  { name: 'мінімальної суми бракує гривні', promo: { ...ten, minTotal: 1501 }, cart: mix, want: 0 },
  { name: 'мінімум рахується з усього кошика, а не з дозволеного', promo: { ...ten, minTotal: 1500, excludeSale: true }, cart: mix, want: 100 },
  { name: 'вимкнений', promo: { ...ten, active: false }, cart: mix, want: 0 },
  { name: 'вичерпаний', promo: { ...ten, usageLimit: 2, usedCount: 2 }, cart: mix, want: 0 },
  { name: 'лишилось одне використання', promo: { ...ten, usageLimit: 2, usedCount: 1 }, cart: mix, want: 150 },
  { name: 'рівень підходить', promo: { ...ten, levels: [1, 2] }, cart: mix, level: 2, want: 150 },
  { name: 'рівень не підходить', promo: { ...ten, levels: [1, 2] }, cart: mix, level: 3, want: 0 },
  { name: 'гість, а код для рівнів', promo: { ...ten, levels: [1, 2] }, cart: mix, level: 0, want: 150 },
  { name: 'гість, а код лише для учасників', promo: { ...ten, guests: false }, cart: mix, level: 0, want: 0 },
  { name: 'учасник, код лише для учасників', promo: { ...ten, guests: false }, cart: mix, level: 1, want: 150 },
  { name: 'персональний — власник', promo: { ...ten, email: 'Me@x.ua' }, cart: mix, email: 'me@x.ua', want: 150 },
  { name: 'персональний — чужий', promo: { ...ten, email: 'me@x.ua' }, cart: mix, email: 'you@x.ua', want: 0 }
];

console.log('\nСАЙТ І ВОРКЕР');
for (const x of cases) {
  const site = promoCheck(x.promo, x.cart, null, x.email ?? '', { level: x.level ?? 0 });
  const mine = site.ok ? site.discount ?? 0 : 0;
  const bank = promoOff(x.promo, x.cart, x.email ?? '', x.level ?? 0);
  ok(x.name, mine === x.want && bank === x.want, `сайт ${mine}, воркер ${bank}, треба ${x.want}`);
}

/* Перебір: рука завжди щось забуде */
{
  let apart = 0;
  let seen = 0;
  let first = '';
  const scopes: Partial<Promo>[] = [
    { scope: 'all' },
    { scope: 'categories', categories: ['new', 'swim'] },
    { scope: 'products', products: ['S', 'C'] }
  ];
  for (const scope of scopes)
    for (const type of ['percent', 'fixed'] as const)
      for (const value of [0, 7, 10, 33, 100, 900])
        for (const excludeSale of [false, true])
          for (const minTotal of [0, 1200])
            for (const cart of [[A], [S], [C], mix, [S, C], all])
              for (const level of [0, 3]) {
                const promo = { type, value, excludeSale, minTotal, ...scope };
                const site = promoCheck(promo, cart, null, '', { level });
                const mine = site.ok ? site.discount ?? 0 : 0;
                const bank = promoOff(promo, cart, '', level);
                seen++;
                if (mine !== bank) {
                  apart++;
                  first ||= JSON.stringify(promo) + ` сайт ${mine}, воркер ${bank}`;
                }
              }
  ok('перебір умов: розбіжностей немає', apart === 0, apart ? `${apart} з ${seen}: ${first}` : `${seen} комбінацій`);
}

ok('старе поле list лишилось запасним',
   promoOff({ ...ten, scope: 'products', list: ['A'] }, mix, '', 0) === 100 &&
   promoOff({ ...ten, scope: 'categories', list: ['swim'] }, mix, '', 0) === 50);
ok('perUser воркер не чіпає: повторний рахунок не втрачає знижку',
   promoOff({ ...ten, perUser: 1 }, mix, '', 0) === 150);

/* ---------- Цілий рахунок, база підмінена ---------- */

console.log('\nРАХУНОК');
const wrap = (v: unknown): object =>
  typeof v === 'string' ? { stringValue: v }
  : typeof v === 'boolean' ? { booleanValue: v }
  : typeof v === 'number' ? { integerValue: String(v) }
  : Array.isArray(v) ? { arrayValue: { values: v.map(wrap) } }
  : { mapValue: { fields: fieldsOf(v as object) } };
const fieldsOf = (o: object) => Object.fromEntries(Object.entries(o).map(([k, x]) => [k, wrap(x)]));

const mail = 'me@x.ua';
const token = ['', Buffer.from(JSON.stringify({ email: mail })).toString('base64url'), ''].join('.');
const docs: Record<string, object> = {
  'published/catalog': { products: all },
  'promos/XMAS10': { ...ten, excludeSale: true },
  'promos/NEW10': { ...ten, scope: 'categories', categories: ['new'], products: [] },
  'promos/MINE': { ...ten, email: mail }
};
/* Правила: персональний код — лише власникові. Прострочений токен
   база відкидає, навіть коли документ публічний. */
const real = globalThis.fetch;
globalThis.fetch = (async (url: string, init?: { headers?: Record<string, string> }) => {
  const path = decodeURIComponent(String(url).split('/documents/')[1] || '');
  const auth = init?.headers?.Authorization || '';
  const found = docs[path] as { email?: string } | undefined;
  const no = (status: number) => new Response('{}', { status });
  if (auth === 'Bearer old') return no(401);
  if (!found) return no(404);
  if (found.email && auth !== 'Bearer ' + token) return no(403);
  return new Response(JSON.stringify({ fields: fieldsOf(found) }), { status: 200 });
}) as typeof fetch;

try {
  const items = [{ id: 'A', qty: 1 }, { id: 'S', qty: 1 }];
  const bill = (promo: string, idToken = '', to = 'guest@x.ua') => priceOrder({ items, promo, to }, idToken);

  const x = await bill('XMAS10');
  ok('XMAS10: 1000 + SALE 500 → 1400', x.promoOff === 100 && x.total === 1400, `−${x.promoOff}, до сплати ${x.total}`);
  ok('код із пробілом усередині — як на сайті', (await bill('xmas 10')).promoOff === 100);
  ok('публічний код живе й із простроченим токеном', (await bill('XMAS10', 'old')).promoOff === 100);
  ok('друга категорія береться з каталогу', (await bill('NEW10')).promoOff === 100);
  ok('персональний код — власникові', (await bill('MINE', token, mail)).promoOff === 150);
  ok('персональний звіряється з поштою акаунта', (await bill('MINE', token, 'other@x.ua')).promoOff === 150);
  ok('персональний — не гостеві, хоч би чию пошту вписав', (await bill('MINE', '', mail)).promoOff === 0);
} finally {
  globalThis.fetch = real;
}

if (failed) {
  console.log(`\nрозбіжностей: ${failed}`);
  process.exit(1);
}
console.log('\nусе гаразд');
