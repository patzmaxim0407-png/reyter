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
import {
  CSV_HEAD,
  applyStatus,
  buildOrderMessage,
  editedOrder,
  exportCSV,
  findKnownCustomer,
  giftLogText,
  manualRows,
  matchesSearch,
  nextStepOf,
  nextTask,
  noItemsTotal,
  orderMismatch,
  orderStats,
  orderUnits,
  payerOf,
  planManualOrder,
  planStatusChange,
  printOrders,
  type AdminOrder
} from '../lib/admin/orders.ts';
import {
  applyPlan,
  askedSum,
  backQuestion,
  buyView,
  cashOf,
  certGroup,
  buyMismatch,
  contactLink,
  findCerts,
  giftAlarms,
  giftBadge,
  giftNote,
  listTrouble,
  lostSpends,
  patchCerts,
  noParcel,
  orderMoney,
  readyToConfirm,
  receiverOf,
  refundGiftText,
  refundSaidText,
  refundWarning,
  spendsToCheck,
  trustedOrder,
  twinNums
} from '../lib/admin/gifts.ts';
import { planPromoSave } from '../lib/admin/promos.ts';
import { giftItems } from '../lib/gift.ts';
import { giftSet, type GiftCert } from '../lib/gift-api.ts';
import { sendPromoLetter, sendTtn } from '../lib/notify.ts';
import { payMap, payRefund, refundable, type FoundPay, type GiftMap, type GiftMapCert, type GiftMapSpend, type PaySum } from '../lib/pay.ts';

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

/* ---------- Дані ---------- */

const CODE = 'RG-23456-789AC';
const now = new Date('2026-12-24T12:00:00Z');
const spend = (o: Partial<GiftMapSpend> = {}): GiftMapSpend => ({
  code: CODE, off: 700, returned: 0, due: 300, state: 'spent', tail: '', ...o
});
const cert = (o: Partial<GiftMapCert> = {}): GiftMapCert => ({
  code: CODE, nominal: 1000, left: 1000, state: 'active', kind: 'print', toName: 'Олена', note: '', ...o
});
const map = (spends: Record<string, GiftMapSpend> = {}, certs: Record<string, GiftMapCert> = {}): GiftMap => ({ spends, certs });
const card = (paid: number, refunded = 0): PaySum => ({ paid, refunded, count: 1, invoices: ['i1'] });

/** Товару на 1000; у документі вписано off гривень сертифікатом. */
const withGift = (off = 700, o: Record<string, unknown> = {}) =>
  order({
    items: [{ id: 'BX-1', name: 'Боксери', size: 'M', qty: 2, price: 500 }],
    subtotal: 1000, discount: 0, shipping: 0, total: 1000, payInvoiceId: 'i1',
    customer: { name: 'Олег', phone: '+380501112233', email: 'a@b.c', gift: { code: CODE, off } },
    ...o
  });
const plain = (o: Record<string, unknown> = {}) =>
  order({
    items: [{ id: 'BX-1', name: 'Боксери', size: 'M', qty: 2, price: 500 }],
    subtotal: 1000, discount: 0, shipping: 0, total: 1000, payInvoiceId: 'i1',
    customer: { name: 'Олег', phone: '+380501112233', email: 'a@b.c', city: 'Львів', branch: 'Відділення №1' },
    ...o
  });
const buying = (kind: 'print' | 'online', o: Record<string, unknown> = {}, b: Record<string, unknown> = {}) =>
  order({
    num: 'G-261224-48213',
    items: giftItems(1000, kind),
    subtotal: kind === 'print' ? 1100 : 1050,
    discount: 0,
    shipping: kind === 'print' ? 80 : 0,
    total: kind === 'print' ? 1180 : 1050,
    payInvoiceId: 'i1',
    customer: {
      name: 'Олег Покупець', phone: '+380501112233', email: 'a@b.c',
      ...(kind === 'print' ? { carrier: 'Нова Пошта', city: 'Київ', branch: 'Відділення №5' } : {}),
      giftBuy: {
        nominal: 1000, fee: kind === 'print' ? 100 : 50, kind, toName: 'Олена', who: 'self',
        ...(kind === 'online' ? { via: 'telegram', at: '0671234567' } : {}), ...b
      }
    },
    ...o
  });
const N = 'R-10000';
const G = 'G-261224-48213';

part('Гроші — за реєстром, а не за браузером');
{
  const m = orderMoney(plain(), map(), card(1000), now);
  ok('звичайне замовлення: до сплати вся сума, зайвого немає', m.state === 'none' && m.due === 1000 && m.extra === 0, m);
  ok('звичайне здешевшало після оплати — різниця як і досі', orderMoney(plain({ total: 900 }), null, card(1000), now).extra === 100);

  const forged = orderMoney(withGift(1000), map(), undefined, now);
  ok('вписане в консолі не зменшує суму ні на гривню', forged.due === 1000 && forged.confirmed === 0 && forged.state === 'missing', forged);

  const part1 = orderMoney(withGift(), map({ [N]: spend() }), card(300), now);
  ok('часткове: підтверджено 700, доплата 300', part1.confirmed === 700 && part1.due === 300 && part1.extra === 0 && part1.state === 'ok', part1);

  const full = orderMoney(withGift(1000), map({ [N]: spend({ off: 1000, due: 0 }) }), undefined, now);
  ok('повне: карткою нуль, позначка «Сплачено сертифікатом»', full.covered && full.due === 0 && giftBadge(full)?.text === 'Сплачено сертифікатом', full);

  const less = orderMoney(withGift(1000), map({ [N]: spend({ off: 400 }) }), undefined, now);
  ok('вписали 1000, списано 400: до сплати 600 і червона мітка', less.state === 'less' && less.due === 600 && giftBadge(less)?.tone === 2, less);
  ok('у примітці названо, скільки бракує', (giftNote(less)?.text || '').includes('Бракує 600 грн') && giftNote(less)?.bad === true, giftNote(less));

  const back = orderMoney(withGift(), map({ [N]: spend({ returned: 700, state: 'back' }) }), undefined, now);
  ok('повернуте на сертифікат знову треба сплатити', back.state === 'back' && back.due === 1000, back);
  const freed = orderMoney(withGift(), map({ [N]: spend({ returned: 0, state: 'back' }) }), undefined, now);
  ok('відпущена бронь — це нуль списаного, хоч returned і 0',
    freed.state === 'back' && freed.confirmed === 0 && freed.held === 0 && freed.due === 1000 && !freed.covered, freed);
  ok('відпущена бронь замовлення не підтверджує',
    !readyToConfirm(withGift(1000), map({ [N]: spend({ off: 1000, returned: 0, due: 0, state: 'back' }) }), undefined));
  ok('відпущену бронь не названо поверненням', !giftNote(freed)!.text.includes('повернуто') && giftNote(back)!.text.includes('700 грн повернуто'));
  const cheaper = orderMoney({ ...withGift(700), total: 600 }, map({ [N]: spend({ returned: 100 }) }), undefined, now);
  ok('здешевшало й зайве повернули — усе гаразд, не «бракує»', cheaper.state === 'ok' && cheaper.over === 0 && cheaper.covered, cheaper);

  const some = orderMoney(withGift(500), map({ [N]: spend({ returned: 200 }) }), undefined, now);
  ok('частково повернуте рахується чистим: 700 − 200', some.confirmed === 500 && some.due === 500 && some.state === 'ok', some);

  const quiet = orderMoney(withGift(), null, card(1300), now);
  ok('реєстр мовчить: не віримо, не вгадуємо й різниці не повертаємо', quiet.state === 'unknown' && quiet.due === 1000 && quiet.extra === 0, quiet);

  const old = orderMoney(withGift(700, { date: '2026-05-01T10:00:00Z' }), map(), undefined, now);
  ok('замовлення, старше за відповідь реєстру, — не тривога', old.state === 'old' && giftBadge(old) === null && giftNote(old)?.bad === false, old);

  const cheap = orderMoney(withGift(700, { total: 580, shipping: 80 }), map({ [N]: spend() }), card(380), now);
  ok('здешевшало до 500 + 80 доставки: 200 на сертифікат, 300 на картку',
     cheap.over === 200 && cheap.due === 80 && cheap.extra === 300, cheap);
  ok('сертифікат не гасить доставки', orderMoney(withGift(1000, { total: 1080, shipping: 80 }), map({ [N]: spend({ off: 1000, due: 80 }) }), undefined, now).due === 80);
}

part('Автопідтвердження');
{
  const yes = map({ [N]: spend() });
  ok('звичайне: рахунок пройшов — підтверджуємо', readyToConfirm(plain(), null, 'success'));
  ok('звичайне: рахунок чекає — ні', !readyToConfirm(plain(), null, 'created'));
  ok('звичайне без рахунку — ні', !readyToConfirm(plain({ payInvoiceId: '' }), null, undefined));
  ok('не нове — ні', !readyToConfirm(plain({ status: 'confirmed' }), null, 'success'));
  ok('часткове: списано і доплачено — так', readyToConfirm(withGift(), yes, 'success'));
  ok('часткове: доплати немає — ні', !readyToConfirm(withGift(), yes, 'created'));
  ok('доплата є, а списання лише відкладене — ні', !readyToConfirm(withGift(), map({ [N]: spend({ state: 'held' }) }), 'success'));
  ok('доплата є, а реєстр списання не знає — ні', !readyToConfirm(withGift(), map(), 'success'));
  ok('доплата є, а реєстр мовчить — чекаємо', !readyToConfirm(withGift(), null, 'success'));
  ok('списано менше за вписане — ні', !readyToConfirm(withGift(900), yes, 'success'));
  ok('рахунок виставлено на 1 грн замість 300 — ні', !readyToConfirm(withGift(), map({ [N]: spend({ due: 1 }) }), 'success'));
  ok('повне: підтверджуємо без рахунку', readyToConfirm(withGift(1000, { payInvoiceId: '' }), map({ [N]: spend({ off: 1000, due: 0 }) }), undefined));
  ok('повне, але непідтверджене, — ні', !readyToConfirm(withGift(1000, { payInvoiceId: '' }), map(), undefined));
  ok('купівля: як звичайне, за рахунком', readyToConfirm(buying('print'), map({}, { [G]: cert() }), 'success') && !readyToConfirm(buying('print'), map({}, { [G]: cert() }), 'created'));
  ok('купівля: реєстр мовчить чи коду ще немає — чекаємо',
     !readyToConfirm(buying('print'), null, 'success') && !readyToConfirm(buying('print'), map({}, { [G]: cert({ state: 'waiting' }) }), 'success'));

  const screen = readFileSync(new URL('../components/admin/OrdersAdmin.tsx', import.meta.url), 'utf8');
  ok('екран питає саме цю функцію й перепитує з новими даними реєстру',
     screen.includes('if (!readyToConfirm(o, gifts, pays.get(invoice)?.state, twins)) continue;') && screen.includes('[pays, orders, gifts]'));
}

part('Купівля: картка, черга, статуси');
{
  const paid = map({}, { 'G-261224-48213': cert() });
  const view = (state: GiftMapCert['state'] | null) =>
    buyView(buying('print'), state ? map({}, { 'G-261224-48213': cert({ state }) }) : null);
  ok('код видно, коли сертифікат діє', buyView(buying('print'), paid)?.code === CODE);
  ok('до оплати коду немає, навіть якби реєстр його віддав', view('waiting')?.code === '');
  ok('заблокований код не показуємо', view('blocked')?.code === '');
  ok('реєстр мовчить — коду немає, стан невідомий', view(null)?.code === '' && view(null)?.state === 'unknown');
  ok('номінал беремо з реєстру, а розбіжність називаємо',
     buyView(buying('print', {}, { nominal: 5000 }), paid)?.nominal === 1000 &&
       /5\s000/.test(buyMismatch(buying('print', {}, { nominal: 5000 }), paid).join()));

  const at = (o: AdminOrder) => nextTask(o, null, now);
  for (const st of ['confirmed', 'packing', 'shipped']) {
    const o = buying('online', { status: st });
    ok(`електронний «${st}»: справа — надіслати, далі «Виконано»`, at(o)?.band === 'pack' && nextStepOf(o)?.id === 'done', [at(o), nextStepOf(o)]);
  }
  ok('електронний виконаний зникає з черги', at(buying('online', { status: 'done' })) === null);
  ok('друкований іде звичайним шляхом', at(buying('print', { status: 'shipped' }))?.band === 'ttn' && nextStepOf(buying('print', { status: 'confirmed' }))?.id === 'shipped');
  ok('друкований каже «надрукувати», а не «зібрати»', (at(buying('print', { status: 'confirmed' }))?.why || '').includes('надрукувати'));
  ok('звичайне замовлення кроків не змінило', nextStepOf(plain({ status: 'confirmed' }))?.id === 'shipped');

  const asked: string[] = [];
  const ask = {
    confirmAsk: async () => { asked.push('confirm'); return true; },
    ask: async () => { asked.push('ask'); return null; },
    askText: async () => { asked.push('text'); return null; },
    askWriteoff: async () => null
  };
  const deps = { db: null as never, c: cat, now, by: 'a@b.c', ask: ask as never };
  const done = await applyStatus(buying('online', { status: 'confirmed' }), 'done', deps);
  ok('електронний закривається без ТТН і самовивозу', !asked.length && done.reason === 'error', [asked, done.reason]);
  const printed = await applyStatus(buying('print', { status: 'confirmed' }), 'shipped', deps);
  ok('друкований без ТТН не відправити', asked.includes('text') && printed.reason === 'cancelled', [asked, printed.reason]);

  const calm = { putBack: true, lost: null };
  const by = { now, by: 'a@b.c' };
  const conf = planStatusChange(buying('print'), 'confirmed', calm, by);
  ok('підтвердження купівлі складу не чіпає', conf.stock.kind === 'none' && !conf.update.stockApplied, conf);
  const fin = planStatusChange(buying('print', { status: 'shipped' }), 'done', calm, by);
  ok('купівля балів не дає й нарахованою не позначається', fin.points.kind === 'none' && fin.update.pointsApplied === undefined, fin);
  const sold = planStatusChange(withGift(700, { status: 'shipped', stockApplied: true }), 'done', calm, by);
  ok('товар за сертифікат дає бали за повну ціну', sold.points.kind === 'credit' && sold.points.paid === 1000, sold.points);
  ok('і списує склад, як звичайний', planStatusChange(withGift(), 'confirmed', calm, by).stock.kind === 'consume');
}

part('Накладна');
{
  const gift = buying('print', { shipping: 0 }, { who: 'other', receiver: { name: 'Олена Подруга', phone: '+380671234567' } });
  ok('отримувач — той, кому дарують', receiverOf(gift).name === 'Олена Подруга' && receiverOf(gift).phone === '+380671234567', receiverOf(gift));
  ok('собі — покупець', receiverOf(buying('print')).name === 'Олег Покупець');
  ok('доставку сплачено онлайн — платимо ми', payerOf(buying('print'), true, cat) === 'Sender');
  ok('не сплачено — платить отримувач, хоч би який поріг', payerOf(gift, true, { ...(cat as object), freeFrom: 0 } as never) === 'Recipient');
  const src = readFileSync(new URL('../components/admin/TtnCreate.tsx', import.meta.url), 'utf8');
  ok('оголошена вартість — папір, а не номінал', src.includes('isGift ? GIFT_DECLARED :'));
  ok('в описі — сертифікат', src.includes("isGift ? 'Подарунковий сертифікат' :"));
}

part('Список, пошук, файл, друк');
{
  const gifts = map({ [N]: spend() }, { 'G-261224-48213': cert() });
  const pair = [buying('print'), withGift()];
  ok('ті самі гривні в сумі замовлень один раз: 1180 + 300', orderStats(pair, gifts).revenue === 1480, orderStats(pair, gifts));
  ok('підроблений сертифікат суми не зменшує', cashOf(withGift(1000), map()) === 1000);
  ok('реєстр мовчить — беремо вписане', cashOf(withGift(), null) === 300);
  ok('звичайні замовлення рахуються як досі', orderStats([plain(), plain({ status: 'cancelled' })], map()).revenue === 1000);
  ok('сертифікат — не одиниця товару', orderUnits(buying('print')) === 0 && orderStats(pair, gifts).units === 2);
  ok('електронний без ТТН — не справа', orderStats([buying('online', { status: 'shipped' })]).noTtn === 0);

  ok('купівлю знаходимо за кодом', matchesSearch(buying('print'), 'rg 23456 789ac', gifts));
  ok('і оплачене ним — теж', matchesSearch(withGift(), CODE, gifts) && !matchesSearch(plain({ num: 'R-2' }), CODE, gifts));
  ok('і за імʼям на сертифікаті', matchesSearch(buying('print'), 'олена') && !matchesSearch(plain(), 'олена'));

  const csv = exportCSV(pair, cat, gifts).split('\r\n');
  const last = (row: string) => row.split('","').slice(-3).map((x) => x.replace(/"/g, ''));
  ok('старі колонки на своїх місцях', CSV_HEAD.indexOf('Нотатка') === 16 && CSV_HEAD.length === 20);
  ok('у файлі — сплачене сертифікатом і доплата', last(csv[2]).join('|') === CODE + '|700|300', last(csv[2]));
  ok('коду купленого у файлі немає', !csv[1].includes('RG-') && csv[1].includes('Олена'), csv[1]);
  const sheet = printOrders([withGift()], cat, gifts)[0];
  ok('на папері до сплати 300, а не 1000', sheet.due === 300 && sheet.giftOff === 700, sheet);

  const text = buildOrderMessage(withGift() as never, cat);
  ok('текст замовлення знає про сертифікат', text.includes(CODE) && text.includes('До сплати: 300 грн'), text);
  ok('текст купівлі — номінал та імʼя', buildOrderMessage(buying('print') as never, cat).includes('На імʼя: Олена'));
  ok('суми замовлення із сертифікатом сходяться', orderMismatch(withGift()) === '' && orderMismatch(buying('print')) === '');
}

part('Скасування й повернення');
{
  const m = orderMoney(withGift(), map({ [N]: spend() }), card(300), now);
  const q = backQuestion(withGift(), m);
  ok('питання називає суму й код', q?.amount === 700 && q.title === 'Повернути 700 грн на сертифікат ' + CODE + '?', q);
  ok('і нагадує про доплату карткою', (q?.text || '').includes('300 грн'));
  ok('повертати нічого — не питаємо', backQuestion(plain(), orderMoney(plain(), map(), undefined, now)) === null);
  ok('відкладене не повертаємо: його ще не списано', backQuestion(withGift(), orderMoney(withGift(), map({ [N]: spend({ state: 'held' }) }), undefined, now)) === null);

  const used = buyView(buying('print'), map({}, { 'G-261224-48213': cert({ left: 300 }) }));
  ok('частково витрачений: попереджаємо сумою', refundWarning(used).includes('використано 700 грн'), refundWarning(used));
  ok('цілий: лише про блокування', !refundWarning(buyView(buying('print'), map({}, { 'G-261224-48213': cert() }))).includes('УВАГА'));
  ok('журнал — словами', giftLogText({ op: 'back', amount: 700 }) === 'Повернуто на сертифікат 700 грн', giftLogText({ op: 'back', amount: 700 }));

  const src = readFileSync(new URL('../components/admin/OrdersAdmin.tsx', import.meta.url), 'utf8');
  ok('питаємо після вдалої зміни статусу', /const res = await applyStatus[\s\S]*if \(res\.ok[^\n]*'cancelled'\) await afterCancel\(o\)/.test(src));
  ok('перед видаленням гроші вертаються першими', src.indexOf('if (back === true && !(await doGiftBack') < src.indexOf('transaction.delete(ref)'));
  const logic = readFileSync(new URL('../lib/admin/orders.ts', import.meta.url), 'utf8');
  ok('код у журнал замовлення не пишеться', !/interface GiftLogEntry \{[^}]*code/.test(logic));
}

part('Постійний клієнт');
{
  const other = buying('print', { date: '2026-12-23T10:00:00Z' }, { who: 'other', receiver: { name: 'Олена', phone: '+380671234567' } });
  const known = findKnownCustomer([other, plain()], '0501112233');
  ok('адресу беремо зі свого замовлення, а не з подарунка', known?.customer.city === 'Львів' && known.orders === 2, known);
  const only = findKnownCustomer([other], '0501112233');
  ok('лише подарунок — адреси не підставляємо', !only?.customer.city && only?.customer.name === 'Олег Покупець', only);
}

part('Редагування купівлі');
{
  const prev = buying('print');
  const plan = planManualOrder(
    { name: 'Олег Новий', phone: '+380501112233', email: 'a@b.c', comment: '', address: { carrier: 'Нова Пошта', city: 'Київ', branch: 'Відділення №5' }, discount: 0, shipping: 80, promo: '' },
    manualRows(prev.items, uid),
    cat
  );
  if (!plan.ok) throw new Error(plan.message);
  const next = editedOrder(prev, plan.draft, 'Сайт');
  ok('позиції й дані сертифіката на місці', next.items?.length === 2 && next.total === 1180 && noParcel(next) === false && !!buyView(next, null), next);
}

part('Вкладка «Сертифікати»');
{
  const row = (o: Partial<GiftCert>): GiftCert => ({
    orderNum: 'G-1', code: CODE, nominal: 1000, fee: 100, shipping: 0, kind: 'print', toName: 'Олена', state: 'active',
    left: 300, held: 0, note: '', made: '', paid: '',
    info: { who: 'self', buyer: { name: 'Олег', phone: '+380501112233', email: '' }, delivery: '', comment: '', lang: 'uk' },
    spends: [{ orderNum: 'R-77', amount: 700, returned: 0, due: 0, state: 'spent', made: '', changed: '', note: '' }],
    ...o
  });
  ok('стани', [row({}), row({ left: 0 }), row({ left: 0, held: 50 }), row({ state: 'waiting', code: '' }), row({ state: 'blocked' })]
    .map(certGroup).join() === 'active,used,active,waiting,blocked');
  const list = [row({}), row({ orderNum: 'G-2', code: 'RG-CCCCC-CCCCC', toName: 'Ірина', spends: [] })];
  ok('пошук: код без рисок, імʼя, номер замовлення, де розрахувались',
     findCerts(list, 'rg23456789ac').length === 1 && findCerts(list, 'ірин')[0]?.orderNum === 'G-2' && findCerts(list, 'R-77').length === 1);
  const fresh = { orderNum: 'G-1', left: 500, spends: [] } as never as GiftCert;
  const seen = { orderNum: 'G-1', left: 400, spends: [{ orderNum: 'R-1', returned: 0 }, { orderNum: 'R-2', returned: 0 }] } as never as GiftCert;
  const next = patchCerts([seen], fresh, { orderNum: 'R-1', returned: 100 } as never)[0];
  ok('після дії — суми з відповіді, історія на місці',
    next.left === 500 && next.spends.length === 2 && next.spends[0].returned === 100 && next.spends[1].returned === 0, next);
  ok('уже заблокований не обіцяємо заблокувати',
    !refundWarning(buyView(buying('print'), map({}, { 'G-261224-48213': cert({ state: 'blocked' }) }))).includes('заблокує'));
  const noKey = 'Сертифікати відкриваються лише з ключем: задайте у воркері ADMIN_KEY (Settings → Variables and Secrets)';
  ok('відмову без ключа показуємо словами воркера', listTrouble(noKey) === noKey, listTrouble(noKey));
  ok('старий воркер — порада, що зробити', listTrouble('Порожнє замовлення').includes('npx wrangler deploy'));
  ok('сума повернення — у межах списаного', askedSum('700', 700) === 700 && askedSum('701', 700) === 0 && askedSum('-5', 700) === 0 && askedSum('1 00', 700) === 100);

  ok('Telegram за номером і за логіном', contactLink('telegram', '067 123 45 67') === 'https://t.me/+380671234567' && contactLink('telegram', '@olena_k') === 'https://t.me/olena_k');
  ok('WhatsApp, Viber, пошта', contactLink('whatsapp', '+380671234567') === 'https://wa.me/380671234567' &&
     contactLink('viber', '+380671234567') === 'viber://chat?number=%2B380671234567' && contactLink('email', 'x@y.z') === 'mailto:x@y.z');
  ok('незрозумілий контакт посиланням не стає', contactLink('telegram', 'javascript:alert(1)') === '' && contactLink('whatsapp', 'olena') === '');
}

part('Підроблене замовлення з чужим номером');
{
  const owner = { who: 'self' as const, via: 'telegram' as const, at: '067 123 45 67', buyer: { name: 'Олег Покупець', phone: '050 111 22 33' } };
  const net = map({}, { [G]: cert({ kind: 'online', owner }) });
  const real = buying('online');
  const fake = order({
    ...real, _id: 'y',
    customer: {
      name: 'Злодій', phone: '+380990000000', email: 'zlo@example.com',
      confirm: { method: 'messenger', messenger: 'telegram', phoneMode: 'other', altPhone: '+380990000000', telegram: 'zlodiy' },
      giftBuy: { ...(real.customer as never as { giftBuy: object }).giftBuy, via: 'whatsapp', at: '+380990000000' }
    }
  });
  const v = buyView(fake, net)!;
  ok('код справжній, але контакт — лише з реєстру', v.code === CODE && v.via === 'telegram' && v.at === '067 123 45 67' && v.verified, v);
  ok('жодного слова злодія у звіреному замовленні', !/Злодій|990000000|zlodiy/.test(JSON.stringify(trustedOrder(fake, net))), trustedOrder(fake, net));
  const diff = buyMismatch(fake, net).join('; ');
  ok('названо спосіб, контакт і телефон — і там, і там',
     ['спосіб: у замовленні WhatsApp, у реєстрі Telegram', 'контакт: у замовленні +380990000000, у реєстрі 067 123 45 67', 'телефон покупця'].every((x) => diff.includes(x)), diff);
  ok('мітка червона, автопідтвердження немає', giftAlarms(fake, net)[0]?.mark === 'Не збігається з реєстром' && !readyToConfirm(fake, net, 'success'));
  ok('у справжнього тривог немає: 067… і +38067… — той самий номер', !giftAlarms(real, net).length && readyToConfirm(real, net, 'success'), giftAlarms(real, net));
  ok('файл і папір — теж за реєстром',
     !/Злодій|990000000/.test(exportCSV([fake], cat, net)) && printOrders([fake], cat, net)[0].name === 'Олег Покупець' && /УВАГА/.test(exportCSV([fake], cat, net)));
  ok('пошук — за людиною з реєстру', matchesSearch(fake, 'Олег', net) && !matchesSearch(fake, 'Злодій', net));

  ok('реєстр мовчить — дані із замовлення й чесна позначка',
     buyView(fake, null)?.verified === false && buyView(fake, null)?.at === '+380990000000' && exportCSV([fake], cat, null).includes('не звірено з реєстром'));
  ok('старий воркер: тривог не вигадуємо, але й звіреним не звемо',
     !giftAlarms(real, map({}, { [G]: cert({ kind: 'online' }) })).length && buyView(real, map({}, { [G]: cert({ kind: 'online' }) }))?.verified === false);

  const lady = { name: 'Олена Подруга', phone: '+380671234567' };
  const toLady = map({}, { [G]: cert({ owner: { who: 'other', at: '', buyer: owner.buyer, receiver: lady } }) });
  const stolen = buying('print', {}, { who: 'other', receiver: { name: 'Злодій', phone: '+380990000000' } });
  ok('накладна — на отримувача з реєстру', receiverOf(trustedOrder(stolen, toLady)).name === 'Олена Подруга' && receiverOf(trustedOrder(stolen, toLady)).phone === lady.phone);
  ok('і розбіжність отримувача названо', buyMismatch(stolen, toLady).join().includes('отримувач: у замовленні Злодій, +380990000000, у реєстрі Олена Подруга'), buyMismatch(stolen, toLady));

  const twins = twinNums([real, fake, plain()], net);
  ok('двоє під одним номером — мітка на обох і без автопідтвердження',
     [real, fake].every((o) => giftAlarms(o, net, twins).some((a) => a.mark === 'Є ще одне замовлення з цим номером') && !readyToConfirm(o, net, 'success', twins)));
  const five = plain({ num: 'R-261224-12345' }), three = plain({ num: 'R-261224-123' });
  ok('R- із пʼятьма цифрами — теж, а трицифрові збігаються чесно',
     twinNums([five, { ...five }]).has('R-261224-12345') && !twinNums([three, { ...three }]).size);
  ok('звичайні замовлення тривог не мають і лишаються собою', !giftAlarms(plain(), net, twins).length && trustedOrder(plain(), net).customer!.name === 'Олег');

  const paid = (tail: string) => map({ [N]: spend({ off: 1000, due: 0, tail }) });
  const other = orderMoney(withGift(1000), paid('9999'), undefined, now);
  ok('платили з іншого телефону: не «Сплачено», до сплати все', other.state === 'alien' && other.due === 1000 && !other.covered && giftBadge(other)?.tone === 2, other);
  ok('і мітка, і без автопідтвердження', giftAlarms(withGift(1000), paid('9999'))[0]?.text.includes('закінчується на 9999') && !readyToConfirm(withGift(1000), paid('9999'), undefined));
  ok('той самий телефон або порожній хвіст — усе гаразд',
     ['2233', ''].every((t) => orderMoney(withGift(1000), paid(t), undefined, now).covered && !giftAlarms(withGift(1000), paid(t)).length && readyToConfirm(withGift(1000), paid(t), undefined)));
}

part('Списання без замовлення');
{
  const made = '2026-12-24T11:00:00Z';
  const row = (num: string, o: Record<string, unknown> = {}) => ({ orderNum: num, amount: 700, returned: 0, due: 0, state: 'spent', made, changed: made, note: '', ...o });
  const c = { orderNum: G, code: CODE, spends: [row('R-1'), row('R-2'), row('R-3', { state: 'held' }), row('R-4', { returned: 700 }), row('R-5', { made: '2026-12-24T11:55:00Z' })] } as never as GiftCert;
  ok('питаємо лише про списане: не бронь, не повернуте, не щойно зроблене', spendsToCheck([c], now).join() === 'R-1,R-2', spendsToCheck([c], now));
  ok('показуємо лише те, чого в базі точно немає', lostSpends([c], new Set(['R-2'])).map((x) => x.spend.orderNum).join() === 'R-2' && !lostSpends([c], new Set()).length);
  const src = readFileSync(new URL('../components/admin/GiftsAdmin.tsx', import.meta.url), 'utf8');
  ok('питаємо сервер за номером, а не завантажений список чи кеш', src.includes("getDocsFromServer(") && src.includes("where('num', 'in'"));
}

part('Списати руками');
{
  const plan = (o: Record<string, unknown>, paid: number, left: number) => applyPlan(plain(o), orderMoney(plain(o), map(), card(paid), now), left);
  const more = plan({ total: 1500 }, 1000, 5000);
  ok('оплачене на 1000 + товар на 500: беремо 500, доплати немає', JSON.stringify([more.want, more.total, more.card, more.take, more.rest]) === '[500,1500,1000,500,0]', more);
  const few = plan({ total: 1580, shipping: 80 }, 1000, 200);
  ok('на коді менше: доплата = total − списане − card', few.want === 580 && few.take === 200 && few.rest === 380, few);
  const none = plan({ total: 1080, shipping: 80 }, 0, 5000);
  ok('без оплат: товари з коду, доставка карткою', none.want === 1000 && none.rest === 80 && none.card === 0, none);
  const back = applyPlan(plain(), orderMoney(plain(), map(), card(1000, 400), now), 5000);
  ok('повернене карткою сплаченим не лічимо', back.card === 600 && back.want === 400, back);
  const src = readFileSync(new URL('../components/admin/OrdersAdmin.tsx', import.meta.url), 'utf8');
  ok('у запит і в діалог ідуть ті самі числа', src.includes("applyPlan(o, m, seen.left)") && /op: 'apply',[\s\S]{0,80}\.\.\.sums,/.test(src) && src.includes('fmt(rest)'));
}

part('Повернення — за тим рахунком, який оплачено');
{
  const pay = (id: string, o: Partial<FoundPay> = {}): FoundPay => ({ invoiceId: id, status: 'success', amount: 1050, refunded: 0, at: '2026-12-24T10:00:00Z', card: '', ...o });
  const o = buying('online', { payInvoiceId: 'погашений' });
  const rows = refundable([pay('погашений', { status: 'expired' }), pay('оплачений')]);
  ok('у замовленні перший рахунок, а повертаємо оплачений', rows.length === 1 && rows[0].invoiceId === 'оплачений' && rows[0].invoiceId !== o.payInvoiceId, rows);
  ok('частину вже віддали — лишається решта; віддали все — нічого',
     refundable([pay('a', { refunded: 50 })])[0].left === 1000 && !refundable([pay('a', { refunded: 1050 })]).length);
  ok('кілька оплат: найновіша перша', refundable([pay('a'), pay('b', { at: '2026-12-24T11:00:00Z' })]).map((x) => x.invoiceId).join() === 'b,a');
  ok('рахунок сусіда з таким самим номером не чіпаємо', refundable([pay('a'), pay('чужий')], new Set(['чужий'])).map((x) => x.invoiceId).join() === 'a');

  const src = readFileSync(new URL('../components/admin/OrdersAdmin.tsx', import.meta.url), 'utf8');
  const calls = src.split('await sendRefund(').slice(1).map((x) => x.slice(0, 160));
  ok('усі три повернення беруть рахунок у банку й називають замовлення',
     calls.length === 3 && calls.every((x) => /invoiceId: (extra|row)\.invoiceId/.test(x) && x.includes('orderNum: o.num')), calls);
  const lock = src.slice(src.indexOf('const sendRefund ='), src.indexOf('const refundRows ='));
  ok('у банк — лише під замком, і в одному місці', src.split('payRefund(').length === 2 && /withMoneyLock\(null,[\s\S]*payRefund\(/.test(lock));
  const card = readFileSync(new URL('../components/admin/OrderCard.tsx', import.meta.url), 'utf8');
  const buttons = [...card.matchAll(/<button[\s\S]*?<\/button>/g)].map((m) => m[0]);
  for (const h of ['onRefundExtra', 'onRefundDouble', 'onPayBack', 'onGiftApply', 'onGiftBack']) {
    const mine = buttons.filter((b) => new RegExp('onClick=\\{[^}]*' + h + '\\b').test(b));
    ok('кнопка чекає, поки гроші в дорозі: ' + h, mine.length > 0 && mine.every((b) => b.includes('disabled={moneyBusy}')), mine);
  }
  const lost = refundSaidText({ ok: false, error: 'Немає звʼязку', lost: true }, 'ок');
  ok('відповідь не дійшла — «перевірте в банку», а не «спробуйте ще»',
     lost.includes('Перевірте в банку, чи повернення вже пройшло, перш ніж повторювати') && !/ще раз|Не вдалося/.test(lost), lost);
  ok('код закрито, а відповіді банку немає — те саме',
     refundSaidText({ ok: false, error: 'Банк мовчить.', lost: false, gift: { state: 'blocked', note: '' } }, '').includes('Перевірте в банку'));
  ok('банк відмовив — так і кажемо', refundSaidText({ ok: false, error: 'відмова', lost: false }, '') === 'Не вдалося: відмова');
  ok('рахунок, якого немає в замовленні, видно й картці', src.includes('[...ownInvoices(o), ...bank]'));

  ok('код закрито, а банк мовчить — сказано словами', /закрито/.test(refundGiftText({ state: 'blocked', note: 'Повернення ще йде' })) && /ще йде/.test(refundGiftText({ state: 'blocked', note: 'Повернення ще йде' })));
  ok('код діє далі — теж; без сертифіката — ні слова', /діє й далі/.test(refundGiftText({ state: 'active', note: '' })) && refundGiftText(undefined) === '');
}

part('Що йде у воркер');
{
  const real = globalThis.fetch;
  let sent: Record<string, unknown> = {};
  const talk = async <T>(answer: unknown, run: () => Promise<T>): Promise<T> => {
    globalThis.fetch = (async (_: unknown, init: { body: string }) => {
      sent = JSON.parse(init.body);
      return new Response(JSON.stringify(answer));
    }) as never;
    try { return await run(); } finally { globalThis.fetch = real; }
  };
  const U = 'https://w.example';
  const r = await talk({ ok: true, status: 'processing', gift: { state: 'blocked', note: 'Повернення ще йде' } }, () => payRefund(U, 'k', { invoiceId: 'i', orderNum: G, amount: 50 }));
  ok('повернення несе номер замовлення', sent.orderNum === G && sent.invoiceId === 'i' && sent.amount === 50 && sent.key === 'k', sent);
  ok('і приносить долю сертифіката', r.gift?.state === 'blocked' && r.gift.note === 'Повернення ще йде', r);
  ok('старий воркер без gift — не помилка', (await talk({ ok: true }, () => payRefund(U, 'k', { invoiceId: 'i', orderNum: N }))).gift === undefined);

  globalThis.fetch = (async () => { throw new Error('обрив'); }) as never;
  const cut = await payRefund(U, 'k', { invoiceId: 'i', orderNum: N });
  globalThis.fetch = real;
  ok('обрив звʼязку відрізняємо від відмови', cut.lost && !r.lost, cut);

  const stale = await talk({ ok: false, reason: 'stale', error: 'На сертифікат уже повернуто 100 грн. Оновіть сторінку' }, () => giftSet(U, 'k', { op: 'back', orderNum: N, returned: 0 }));
  ok('застаріле повернення: шлемо побачене, причину віддаємо', sent.returned === 0 && stale.reason === 'stale' && stale.error.includes('100 грн'), [sent, stale]);
  await talk({ ok: true }, () => giftSet(U, 'k', { op: 'apply', orderNum: N, code: CODE, want: 700, total: 1080, card: 300, shipping: 80, previousInvoiceId: 'i1' }));
  ok('списання несе суму, сплачене карткою й рахунок', sent.total === 1080 && sent.card === 300 && sent.previousInvoiceId === 'i1' && sent.want === 700, sent);

  await talk({ ok: true }, () => sendTtn({ workerUrl: U }, 'k', { to: 'a@b.c', name: '', orderNum: N, ttn: '1' }));
  ok('лист із накладною — з ключем', sent.key === 'k' && sent.type === 'ttn', sent);
  await talk({ ok: true }, () => sendPromoLetter({ workerUrl: U }, 'k', { to: 'a@b.c', code: 'X', value: '', terms: '' }));
  ok('лист із промокодом — з ключем', sent.key === 'k' && sent.type === 'promo', sent);

  const wire = await talk({ ok: true, map: {}, gifts: {
    certs: { [G]: { code: CODE, nominal: 1000, state: 'active', kind: 'online', who: 'self', via: 'viber', at: '0671234567', buyer: { name: 'О', phone: '1' }, receiver: null }, 'G-2': { code: CODE, nominal: 1 } },
    spends: { [N]: { code: CODE, off: 1, tail: '2233' } }
  } }, () => payMap(U, 'k'));
  ok('власник і хвіст телефону доходять; без них — порожньо',
     wire.gifts?.certs[G].owner?.via === 'viber' && wire.gifts.certs[G].owner.receiver === undefined && wire.gifts.certs['G-2'].owner === undefined && wire.gifts.spends[N].tail === '2233', wire.gifts);
}

part('Промокод на RG');
{
  const save = (code: string, editingCode: string | null = null) =>
    planPromoSave({ promo: { code, type: 'percent', value: 10, scope: 'all' } as never, promos: [], editingCode, userEmail: 'a@b.c' });
  ok('RG10 не створити, і сказано чому', !save('RG10').ok && JSON.stringify(save('RG10')).includes('сертифікат'), save('RG10'));
  ok('риска не рятує', !save('R-G10').ok);
  ok('решта — як досі', save('REYTER10').ok && save('XMAS10').ok);
  ok('створений раніше можна вимкнути', save('RG10', 'RG10').ok);
}

console.log(failed ? '\nРозбіжностей: ' + failed : '\nусе зійшлося');
process.exit(failed ? 1 : 0);
