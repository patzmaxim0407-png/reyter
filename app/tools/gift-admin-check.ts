/* ============================================================
   Перевірка сертифіката в адмінці
   ------------------------------------------------------------
   Одне правило важить тут більше за решту: гроші рахуються за
   тим, що підтвердив реєстр воркера, а не за тим, що написав у
   документ браузер. Кожен рядок нижче — випадок, у якому адмінка
   могла б повірити не тому або порахувати гривні двічі.

   node --experimental-strip-types --import ./tools/ts-resolve-register.mjs tools/gift-admin-check.ts
   ============================================================ */

import { readFileSync } from 'node:fs';
import { editedOrder, manualRows, noItemsTotal, planManualOrder, type AdminOrder } from '../lib/admin/orders.ts';

let failed = 0;
function ok(what: string, pass: boolean, got: unknown = '') {
  if (!pass) failed++;
  console.log((pass ? '✓ ' : '✗ ') + what + (pass || got === '' ? '' : ' — ' + JSON.stringify(got)));
}
const part = (title: string) => console.log('\n' + title);

const boxer = { id: 'BX-1', name: 'Боксери', category: 'briefs', price: 700, sizes: ['M', 'L'] };
const cat = { products: [boxer], categories: [], stock: {} } as never;

let n = 0;
const uid = () => 'r' + ++n;
const order = (o: Record<string, unknown>) =>
  ({ _id: 'x', num: 'R-10000', date: '2026-12-20T10:00:00Z', status: 'new', items: [], ...o }) as never as AdminOrder;

part('Редагування замовлення');
{
  const prev = order({
    items: [
      { id: 'BX-1', name: 'Боксери', size: 'M', qty: 2, price: 700 },
      { id: 'GONE', name: 'Знятий товар', size: 'L', qty: 1, price: 300 }
    ],
    subtotal: 1700,
    discount: 0,
    shipping: 80,
    total: 1780,
    customer: {
      name: 'Олег', phone: '+380501112233', email: 'a@b.c', comment: 'швидше',
      intl: { country: 'Польща', city: 'Краків' },
      gift: { code: 'RG-23456-789AC', off: 500 },
      confirm: 'call', from: 'chat', freeFrom: 1599
    }
  });
  const rows = manualRows(prev.items, uid);
  ok('позиція поза каталогом рахується в підсумку форми', noItemsTotal(rows, cat) === 1700, noItemsTotal(rows, cat));

  rows[0] = { ...rows[0], qty: 1 };
  const plan = planManualOrder(
    {
      name: 'Олег', phone: '+380501112233', email: '', comment: '',
      address: { carrier: 'Нова Пошта', city: 'Львів', branch: '№1' }, discount: 0, shipping: 80, promo: ''
    },
    rows,
    cat
  );
  if (!plan.ok) throw new Error(plan.message);
  const next = editedOrder(prev, plan.draft, 'Дзвінок');
  const cu = next.customer as Record<string, unknown>;

  ok('знятий із продажу товар не зникає після збереження', next.items?.some((i) => i.id === 'GONE' && i.size === 'L') === true, next.items);
  ok('сума товарів перерахована, а не лишилась старою', next.subtotal === 1000 && next.total === 1080, [next.subtotal, next.total]);
  ok('оплата сертифікатом не стерта', JSON.stringify(cu.gift) === JSON.stringify({ code: 'RG-23456-789AC', off: 500 }), cu.gift);
  ok('спосіб підтвердження, джерело й поріг лишились', cu.confirm === 'call' && cu.from === 'chat' && cu.freeFrom === 1599, cu);
  ok('стерте у формі не воскресає', cu.comment === '' && cu.email === '' && next.email === '', cu);
  ok('стара закордонна адреса не пережила заміни', !('intl' in cu) && cu.city === 'Львів', cu);

  const src = readFileSync(new URL('../lib/admin/orders.ts', import.meta.url), 'utf8');
  ok('у базу йде перерахована сума', src.includes('subtotal: updated.subtotal,'));
}

console.log(failed ? '\nРозбіжностей: ' + failed : '\nусе зійшлося');
process.exit(failed ? 1 : 0);
