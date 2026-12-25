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
  parcelText,
  readyToConfirm,
  receiverOf,
  refundGiftText,
  refundSaidText,
  refundWarning,
  spendsToCheck,
  trustedOrder,
  twinNums
} from '../lib/admin/gifts.ts';
/* Простором імен, а не поіменно: на старій версії бракує самих
   функцій, і перевірка має впасти рядком, а не цілим файлом. */
import * as giftLib from '../lib/admin/gifts.ts';
import * as orderLib from '../lib/admin/orders.ts';
import * as giftApi from '../lib/gift-api.ts';
import * as npLib from '../lib/admin/np.ts';
import { planPromoSave } from '../lib/admin/promos.ts';
import { giftItems } from '../lib/gift.ts';
import { giftSet, type GiftCert } from '../lib/gift-api.ts';
import { sendPromoLetter, sendTtn } from '../lib/notify.ts';
import { payLink, payMap, payRefund, refundable, type FoundPay, type GiftMap, type GiftMapCert, type GiftMapSpend, type PaySum } from '../lib/pay.ts';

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
  ok('часткове: списано і доплачено — так', readyToConfirm(withGift(), yes, 'success', undefined, card(300)));
  ok('часткове: доплати немає — ні', !readyToConfirm(withGift(), yes, 'created') && !readyToConfirm(withGift(), yes, 'success'));
  ok('доплата є, а списання лише відкладене — ні', !readyToConfirm(withGift(), map({ [N]: spend({ state: 'held' }) }), 'success'));
  ok('доплата є, а реєстр списання не знає — ні', !readyToConfirm(withGift(), map(), 'success'));
  ok('доплата є, а реєстр мовчить — чекаємо', !readyToConfirm(withGift(), null, 'success'));
  ok('списано менше за вписане — ні', !readyToConfirm(withGift(900), yes, 'success'));
  ok('рахунок виставлено на 1 грн замість 300 — ні', !readyToConfirm(withGift(), map({ [N]: spend({ due: 1 }) }), 'success', undefined, card(1)));
  ok('повне: підтверджуємо без рахунку', readyToConfirm(withGift(1000, { payInvoiceId: '' }), map({ [N]: spend({ off: 1000, due: 0 }) }), undefined));
  ok('повне, але непідтверджене, — ні', !readyToConfirm(withGift(1000, { payInvoiceId: '' }), map(), undefined));
  ok('купівля: за станом реєстру, а не за рахунком із замовлення', readyToConfirm(buying('print'), map({}, { [G]: cert() }), undefined));
  ok('купівля: реєстр мовчить чи коду ще немає — чекаємо',
     !readyToConfirm(buying('print'), null, 'success') && !readyToConfirm(buying('print'), map({}, { [G]: cert({ state: 'waiting' }) }), 'success'));

  const screen = readFileSync(new URL('../components/admin/OrdersAdmin.tsx', import.meta.url), 'utf8');
  ok('екран питає саме цю функцію й перепитує з новими даними реєстру',
     screen.includes('if (!readyToConfirm(o, gifts, pays.get(invoice)?.state, twins, sumOf(o))) continue;') && screen.includes('[pays, orders, gifts, money]'));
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
  ok('в описі — сертифікат', parcelText(buying('print'), 'Труси') === 'Подарунковий сертифікат');
  ok('подарунка іншій людині опис не виказує', !/сертифікат|подарун/i.test(parcelText(gift, 'Труси')), parcelText(gift, 'Труси'));
  ok('звичайна посилка — як була', parcelText(plain(), 'Труси') === 'Труси' && parcelText(plain(), '') === 'Чоловіча білизна');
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
  ok('питаємо після вдалої зміни статусу', /const res = await applyStatus[\s\S]*if \(res\.ok[^\n]*'cancelled'\) await afterCancel\(o, fresh\)/.test(src));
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
  ok('у запит і в діалог ідуть ті самі числа', src.includes("applyPlan(cur, m, left)") && /op: 'apply',[\s\S]{0,80}\.\.\.sums,[\s\S]{0,160}\n          want,/.test(src) && src.includes('fmt(rest)'));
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
  for (const h of ['onRefundExtra', 'onRefundDouble', 'onPayBack', 'onPayLink', 'onGiftApply', 'onGiftBack', 'onGiftTake', 'onGiftFree', 'onGiftDrop']) {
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

/* ---------- Скасування, доплата й відкладене ---------- */

/** Перевірка, що й сама може впасти: на старій версії — ✗, а не кінець. */
async function check(what: string, run: () => unknown) {
  try {
    const got = await run();
    ok(what, got === true, got === true ? '' : got);
  } catch (e) {
    ok(what, false, String(e).slice(0, 120));
  }
}
const adminSrc = (name: string) => readFileSync(new URL('../components/admin/' + name + '.tsx', import.meta.url), 'utf8');
const talkTo = async <T>(answer: unknown, run: () => Promise<T>): Promise<{ sent: Record<string, unknown>; got: T }> => {
  const real = globalThis.fetch;
  let sent: Record<string, unknown> = {};
  globalThis.fetch = (async (_: unknown, init: { body: string }) => {
    sent = JSON.parse(init.body);
    return new Response(JSON.stringify(answer));
  }) as never;
  try { return { got: await run(), sent }; } finally { globalThis.fetch = real; }
};
const W = 'https://w.example';

part('1. Подорожчало після списання');
{
  const more = withGift(1000, { total: 1700, subtotal: 1700, items: [{ id: 'BX-1', name: 'Боксери', size: 'M', qty: 2, price: 850 }] });
  const m = orderMoney(more, map({ [N]: spend({ off: 1000, due: 0 }) }), undefined, now);
  ok('списано 1000, додали на 700 — до сплати 700', m.due === 700 && !m.covered, m);
  await check('посилання несе повну суму замовлення', async () => {
    const { sent, got } = await talkTo({ ok: true, covered: true }, () => payLink(W, 'k', { orderNum: N, items: [], email: 'a@b.c', gift: CODE, total: 1700 }));
    return (sent.total === 1700 && got.covered === true) || sent;
  });
  await check('без сертифіката — ні слова про суму: запит звичайного замовлення той самий', async () => {
    const { sent } = await talkTo({ ok: true }, () => payLink(W, 'k', { orderNum: N, items: [], email: 'a@b.c' }));
    return !('total' in sent) && !('gift' in sent);
  });
  ok('екран її справді шле', adminSrc('OrdersAdmin').includes('{ gift, total: billOf(o).total }'));
}

part('2. Перед скасуванням — реєстр');
{
  const row = (o: Record<string, unknown> = {}) => ({ orderNum: N, code: CODE, amount: 700, returned: 0, due: 0, state: 'spent', tail: '2233', ...o });
  await check('питаємо один номер; відповідь лягає в мапу', async () => {
    const { sent, got } = await talkTo({ ok: true, cert: null, spend: row() }, () => giftApi.giftRow(W, 'k', N));
    const fresh = giftLib.mergeRow(map(), N, got!);
    return (sent.type === 'gift-list' && sent.orderNum === N && orderMoney(withGift(), fresh, undefined, now).confirmed === 700) || [sent, got];
  });
  await check('старий воркер шле весь список — вибираємо самі', async () => {
    const { got } = await talkTo({ ok: true, certs: [{ orderNum: G, code: CODE, nominal: 1000, spends: [row()] }] }, () => giftApi.giftRow(W, 'k', N));
    return got?.spend?.amount === 700 && got.spend.code === CODE && got.cert === null;
  });
  await check('мовчання — null, а не «нічого не списано»', async () => (await talkTo({ ok: false, error: 'x' }, () => giftApi.giftRow(W, 'k', N))).got === null);

  const one = withGift(), two = withGift(500, { num: 'R-10001' });
  const fresh = map({ [N]: spend(), 'R-10001': spend({ off: 500, state: 'held', due: 500 }) });
  await check('гуртом: один підсумок, номери й суми', () => {
    const s = giftLib.cancelSummary([giftLib.cancelRow(one, fresh, false), giftLib.cancelRow(two, fresh, false)])!;
    return (s.sum === 700 && s.text.includes('№' + N) && s.text.includes('№R-10001') && !!s.altText && s.okText.includes('700')) || s;
  });
  await check('реєстр мовчить — названо поіменно', () => /не відповів про №R-10000/.test(giftLib.cancelSummary([giftLib.cancelRow(one, null, false)])!.text));
  await check('без сертифікатів — жодного зайвого вікна', () => giftLib.cancelSummary([]) === null && !giftLib.usesGift(plain()));
  const src = adminSrc('OrdersAdmin');
  const bulk = src.slice(src.indexOf('async function onBulk'), src.indexOf('async function onBulk') + 6000);
  ok('гуртом питаємо до зміни статусу', bulk.indexOf('cancelSummary(') > 0 && bulk.indexOf('cancelSummary(') < bulk.indexOf('await bulkStatus('));
  const single = src.slice(src.indexOf('async function onStatus'), src.indexOf('async function onBulk'));
  ok('поодинці — теж', single.indexOf('await askGift(o)') > 0 && single.indexOf('await askGift(o)') < single.indexOf('await applyStatus('));

  const late = { ...map(), at: Date.parse('2026-12-20T09:00:00Z') };
  const m = orderMoney(withGift(), late, undefined, now);
  ok('дані старші за замовлення — «застаріли», а не «не підтверджено»', (m.state as string) === 'stale' && giftBadge(m)?.tone === 1, m);
  ok('дані свіжі, а списання немає — таки «не підтверджено»', orderMoney(withGift(), { ...late, at: now.getTime() }, undefined, now).state === 'missing');
}

part('3. Відкладені гроші');
{
  const certs = [{ orderNum: G, code: CODE, left: 200, spends: [
    { orderNum: 'R-77', amount: 500, returned: 0, due: 300, state: 'held' }, { orderNum: N, amount: 300, returned: 0, due: 0, state: 'held' }
  ] }] as never as GiftCert[];
  await check('вільно, відкладено й під яким номером; свою бронь не лічимо', () => {
    const r = giftLib.certRoom(certs, CODE, N)!;
    return (r.left === 200 && r.held === 500 && r.holders.length === 1 && r.holders[0].num === 'R-77') || r;
  });
  await check('«less»: нове число й номер, що тримає', async () => {
    const { got } = await talkTo({ ok: false, reason: 'less', left: 150, holder: 'R-77', error: 'x' }, () => giftSet(W, 'k', { op: 'apply', orderNum: N, code: CODE, want: 700, total: 1000, card: 0, shipping: 0, previousInvoiceId: '' }));
    return got.reason === 'less' && got.left === 150 && got.holder === 'R-77';
  });
  const src = adminSrc('OrdersAdmin');
  const apply = src.slice(src.indexOf('const giftTry ='), src.indexOf('async function afterCancel'));
  ok('перед списанням перечитуємо замовлення: рахунок — найсвіжіший', apply.indexOf('getDocFromServer(') > 0 &&
     apply.indexOf('getDocFromServer(') < apply.indexOf("op: 'apply'") && apply.includes('previousInvoiceId: String(live.payInvoiceId'));
  ok('вільне — зі списку реєстру, а не з перевірки коду', apply.includes('let { left, held } = room;') && !apply.includes('seen.left'));
  ok('кнопка «Звільнити» — і в картці, і у вкладці', adminSrc('OrderCard').includes('Звільнити відкладене') && adminSrc('GiftsAdmin').includes('onFree(s)'));
}

part('4. Відкладено, та ще не списано');
{
  const m = orderMoney(withGift(1000), map({ [N]: spend({ off: 1000, due: 0, state: 'held' }) }), undefined, now);
  ok('мітка «ще не списано», не «сплачено»', giftBadge(m)?.text === 'Сертифікат ще не списано' && !m.covered && m.confirmed === 0, [m, giftBadge(m)]);
  ok('без тривоги й без автопідтвердження', giftNote(m)?.bad === false && !readyToConfirm(withGift(1000), map({ [N]: spend({ off: 1000, due: 0, state: 'held' }) }), undefined));
  await check('«Списати» — операція take', async () => {
    const { sent } = await talkTo({ ok: true }, () => giftSet(W, 'k', { op: 'take', orderNum: N } as never));
    return sent.op === 'take' && sent.orderNum === N && adminSrc('OrderCard').includes("cash.state === 'pending'");
  });
}

part('5. Повернули на сертифікат, а потім заплатили карткою');
{
  const o = withGift(), g = map({ [N]: spend({ state: 'back', returned: 700 }) });
  const m = orderMoney(o, g, card(1000), now);
  ok('карткою вся сума — звичайне «Оплачено»', m.state === 'none' && giftBadge(m) === null, m);
  ok('і підтверджується саме', (readyToConfirm as (...a: unknown[]) => boolean)(o, g, 'success', undefined, card(1000)));
  ok('карткою лише частина — ні', !(readyToConfirm as (...a: unknown[]) => boolean)(o, g, 'success', undefined, card(300)));
}

part('6. Сертифікат порожній або зайвий');
{
  const src = adminSrc('OrdersAdmin');
  ok('питаємо про повну суму без сертифіката', src.includes('Виставити повну суму без сертифіката?'));
  ok('прибрати його можна в картці й у формі', ['OrderCard', 'ManualOrder'].every((x) => adminSrc(x).includes('Прибрати сертифікат із замовлення')) && src.includes("'customer.gift': deleteField()"));
}

part('7. Адреса купівлі — з реєстру');
{
  const owner = { who: 'self' as const, at: '', buyer: { name: 'Олег Покупець', phone: '+380501112233' } };
  const reg = (delivery: string) => map({}, { [G]: { ...cert({ owner }), delivery, email: 'a@b.c' } as GiftMapCert });
  const there = 'Нова Пошта, Львів, Відділення №7';
  const o = buying('print');
  ok('інша адреса — червона мітка й без автопідтвердження', giftAlarms(o, reg(there)).length > 0 && !readyToConfirm(o, reg(there), 'success'), giftAlarms(o, reg(there)));
  ok('код схований', buyView(o, reg(there))?.code === '', buyView(o, reg(there)));
  const cu = trustedOrder(o, reg(there)).customer as Record<string, unknown>;
  ok('накладна — за адресою з реєстру, без чужих посилань', cu.city === 'Львів' && cu.branch === 'Відділення №7' && !cu.cityRef && !cu.branchRef, cu);
  const mine = { ...o, editedBy: 'manager@x' } as AdminOrder;
  await check('правив менеджер: без тривоги, код видно, обидві адреси названо', () => {
    const v = buyView(mine, reg(there))!;
    return (!giftAlarms(mine, reg(there)).length && v.code === CODE && v.gap?.there === there && v.gap.here.includes('Київ') && v.gap.edited) || v;
  });
  ok('та сама адреса — тиша', !giftAlarms(o, reg('Нова Пошта, Київ, Відділення №5')).length, giftAlarms(o, reg('Нова Пошта, Київ, Відділення №5')));
  await check('посилання веде в інше місто — накладної не буде', () => {
    const place = { cityName: 'Одеса', area: '', regions: '', number: '5', postomat: false };
    return !npLib.placeMatches(place, 'м. Київ', '5') && npLib.placeMatches({ ...place, cityName: 'Київ' }, 'м. Київ', '5') && adminSrc('TtnCreate').includes('!placeMatches(');
  });
}

part('7а. Чуже замовлення з номером жертви');
{
  const owner = { who: 'self' as const, via: 'telegram' as const, at: '0671234567', buyer: { name: 'Олег Покупець', phone: '+380501112233' } };
  const net = map({}, { [G]: cert({ kind: 'online', owner }) });
  const real = buying('online');
  const fake = buying('online', { _id: 'y', payInvoiceId: 'свій дешевий', customer: {
    ...real.customer, name: 'Марія', phone: '+380990000000', giftBuy: { ...(real.customer as never as { giftBuy: object }).giftBuy, at: '@thief_tg' }
  } });
  const both = twinNums([real, fake], net);
  ok('рахунок від власної дешевої купівлі його не підтвердить', !readyToConfirm(fake, net, 'success', both) && !readyToConfirm(fake, net, 'success'));
  ok('і поки реєстр не бачить оплати — теж', !readyToConfirm(real, map({}, { [G]: cert({ kind: 'online', owner, state: 'waiting' }) }), 'success'));
  ok('код справжнього замовлення лишається видно: двійник його не сховає',
     buyView(real, net)?.code === CODE && buyView(fake, net)?.code === CODE && buyView(fake, net)?.at === '0671234567' && giftAlarms(fake, net, both).length === 2, [buyView(real, net), buyView(fake, net)]);
  const long = plain({ num: 'R-261224-12345' });
  ok('пʼять цифр: рахунку мало, гроші мають бути за цим номером', !readyToConfirm(long, map(), 'success') && readyToConfirm(long, map(), 'success', undefined, card(1000)));
  ok('звичайні номери, давні й нинішні: як досі, за рахунком',
     ['R-261224-123', 'R-261224-48219307'].every((num) => readyToConfirm(plain({ num }), map(), 'success') && !readyToConfirm(plain({ num }), map(), 'created')));

  const lineOf = (v: string) => v.replace(/\s+/g, ' ').trim().slice(0, 200); // так записує воркер
  const at = (cu: Record<string, unknown>) => {
    const o = buying('print', { customer: { ...buying('print').customer, ...cu } });
    return giftAlarms(o, map({}, { [G]: { ...cert({ owner: { ...owner, via: undefined, at: '' } }), delivery: lineOf([cu.carrier, cu.city, cu.branch].join(', ')) } as GiftMapCert })).length === 0;
  };
  ok('купівля з /en/gift — та сама адреса', at({ carrier: 'Nova Poshta', city: 'Львів', branch: 'Відділення №1: вул. Городоцька, 359' }));
  ok('довша за 200 знаків і з подвійними пробілами — теж', at({ carrier: 'Нова Пошта', city: 'Київ', branch: 'Відділення №5:  вул.  ' + 'Довга назва '.repeat(30) }));
}

part('8. Числа сходяться');
{
  const c = (o: Record<string, unknown>) => ({ orderNum: G, code: CODE, nominal: 1000, fee: 100, state: 'active', note: '', made: '2026-12-01T10:00:00Z', paid: '2026-12-02T10:00:00Z', spends: [], ...o }) as never as GiftCert;
  await check('продані: діє й заблокований руками; повернений і неоплачений — ні', () => {
    const s = giftLib.certSales([c({}), c({ state: 'blocked', got: 1100 }), c({ state: 'blocked', got: 0 }), c({ state: 'waiting' })]);
    return (s.length === 2 && s[0].at === '2026-12-02T10:00:00Z') || s;
  });
  await check('нові числа підсумку доходять', async () => {
    const totals = { count: 2, sold: 2000, spent: 300, left: 700, held: 200, frozen: 800, refunded: 500, waiting: 1 };
    const { got } = await talkTo({ ok: true, certs: [], totals }, () => giftApi.giftList(W, 'k'));
    const t = got.totals;
    return (t.sold === t.spent + t.held! + t.left + t.frozen! && t.refunded === 500) || t;
  });
  await check('старий воркер: немає — то немає, а не нуль', async () => {
    const { got } = await talkTo({ ok: true, certs: [], totals: { sold: 1 } }, () => giftApi.giftList(W, 'k'));
    return got.totals.held === undefined && adminSrc('GiftsAdmin').includes('totals.held ?');
  });
}

part('9. Спільний номер');
{
  const O = 'R-261224-123';
  const paidFor = map({ [O]: spend({ off: 1000, due: 0 }) });
  const own = withGift(1000, { num: O }), near = plain({ num: O });
  const shared = { ...paidFor, shared: twinNums([own, near], paidFor) } as GiftMap;
  ok('без сертифіката в замовленні, а номер спільний — не оплата', orderMoney(near, shared, undefined, now).due === 1000 && !readyToConfirm(near, shared, undefined), orderMoney(near, shared, undefined, now));
  const alone = orderMoney(near, paidFor, undefined, now);
  ok('номер один, а запис у замовлення не ліг — списане видно, і про це сказано',
     alone.confirmed === 1000 && alone.due === 0 && (alone as { unwritten?: boolean }).unwritten === true && /не записано/.test(giftNote(alone)?.text ?? '') && adminSrc('OrderCard').includes('Дописати сертифікат'), [alone, giftNote(alone)]);
  ok('чужий телефон у списанні — не його гроші й жодної тривоги звичайному замовленню',
     orderMoney(near, map({ [O]: spend({ off: 1000, due: 0, tail: '9999' }) }), undefined, now).state === 'none' && !giftAlarms(near, map({ [O]: spend({ off: 1000, due: 0, tail: '9999' }) })).length);
  ok('двоє під номером — нікому само', orderMoney(own, shared, undefined, now).state === 'alien' && !readyToConfirm(own, shared, undefined), orderMoney(own, shared, undefined, now));
  await check('сусід без сертифіката мітки не має', () => !giftAlarms(near, shared, shared.shared).length);
  ok('ручне із сертифікатом — довгий номер', readFileSync(new URL('../lib/admin/orders.ts', import.meta.url), 'utf8').includes('deps.gift ? { digits: 5 } : {}') && adminSrc('ManualOrder').includes('gift: !!giftNormalize(giftCode)'));
}

part('10. Дрібніше');
{
  const half = map({ [N]: spend({ off: 700, returned: 200, due: 0 }) });
  const m = orderMoney(withGift(700, { status: 'done' }), half, card(300), now);
  ok('повернене частково — не «бракує», архів не росте', m.state === 'ok' && m.due === 300 && giftNote(m)?.bad !== true, [m, giftNote(m)]);

  const work = orderMoney(withGift(700), half, card(300), now);
  ok('а поки в роботі — справжній борг: мітка, слова й без автопідтвердження',
     (work as { debt?: number }).debt === 200 && work.due === 500 && giftBadge(work)?.text.startsWith('Бракує') === true && giftNote(work)?.bad === true && !readyToConfirm(withGift(700), half, 'success', undefined, card(300)), [work, giftBadge(work)]);
  const cheap = orderMoney(withGift(700, { total: 800 }), map({ [N]: spend({ off: 700, returned: 200, due: 300 }) }), card(300), now);
  ok('здешевшало на 200, і стільки ж повернули — боргу немає', (cheap as { debt?: number }).debt === 0 && cheap.due === 300 && giftBadge(cheap) === null, cheap);
  const grown = withGift(700, { total: 1250, items: [{ id: 'BX-1', name: 'Боксери', size: 'M', qty: 1, price: 1250 }] });
  const both = map({ [N]: spend({ off: 700, due: 0 }) });
  ok('карткою 550, подорожчало до 1250, решту 700 закрив сертифікат — усе сплачено',
     orderMoney(grown, both, card(550), now).due === 550 && orderMoney(grown, both, card(550), now).extra === 0 && readyToConfirm(grown, both, 'success', undefined, card(550)), orderMoney(grown, both, card(550), now));
  ok('відкладене під замовлення: спершу звільнити, потім прибрати код', adminSrc('OrdersAdmin').includes("okText: held ? 'Звільнити й прибрати' : 'Прибрати'"));

  const o = withGift(700);
  const text = (buildOrderMessage as (...a: unknown[]) => string)(o, cat, map({ [N]: spend() }));
  ok('«Скопіювати» — сума сертифіката за реєстром', text.includes('Сертифікат ' + CODE + ': −700') && text.includes('До сплати: 300'), text);
  ok('без списання — повна сума', (buildOrderMessage as (...a: unknown[]) => string)(o, cat, map()).includes('До сплати: ' + (1000).toLocaleString('uk-UA')) || (buildOrderMessage as (...a: unknown[]) => string)(o, cat, map()).includes('До сплати: 1000'));
  const src = adminSrc('OrdersAdmin');
  ok('гуртове «Виконано» називає неоплачені електронні', src.includes('bulkBuyQuestion(buys, next)'));
  ok('видалення журналу не пише', src.includes('if (!gone) {') && src.includes('{ gone: true }'));

  const draft = { items: [], subtotal: 1100, discount: 0, shipping: 80, total: 1180, customer: { name: 'Олег', phone: '+380501112233', city: 'Київ' } };
  await check('отримувача купівлі можна виправити', () => {
    const next = orderLib.editedOrder(buying('print', {}, { who: 'other', receiver: { name: 'А', phone: '1' } }), draft as never, 'Сайт', { name: ' Олена Подруга ', phone: '+380671234567' });
    const was = (buying('print', {}, { who: 'other' }).customer as never as { giftBuy: Record<string, unknown> }).giftBuy;
    const { receiver, ...rest } = (next.customer as never as { giftBuy: Record<string, unknown> }).giftBuy;
    return (JSON.stringify(rest) === JSON.stringify(was) && JSON.stringify(receiver) === JSON.stringify({ name: 'Олена Подруга', phone: '+380671234567' })) || [rest, receiver];
  });
  const c = (num: string, x: Record<string, unknown> = {}) => ({ orderNum: num, state: 'active', paid: '2026-12-24T10:00:00Z', spends: [], ...x }) as never as GiftCert;
  await check('оплачена купівля без замовлення — питаємо базу; витрачена й щойно оплачена — ні', () => {
    const nums = giftLib.buysToCheck([c('G-1'), c('G-2', { spends: [{}] }), c('G-3', { paid: '2026-12-24T11:59:00Z' }), c('G-4', { state: 'blocked' })], now);
    return nums.join() === 'G-1' || nums;
  });
}

/* ---------- 11. Доставка у відділенні ---------- */
{
  const later = (shipLater: unknown, more: object = {}) => {
    const o = withGift(700);
    return (giftLib.laterShip as (o: unknown) => string)({ ...o, shipping: 0, ...more, customer: { ...(o.customer as object), shipLater } }).replace(/\u00a0/g, ' ');
  };
  await check('доставку у відділенні названо, і сказано, що в суму вона не входить', () => {
    const is = [later(94), later(true)];
    return is.join('|') === '≈94 грн, у суму не входить — платить отримувач|за тарифом перевізника, у суму не входить — платить отримувач' || is;
  });
  await check('сплачену чи не згадану — ні', () => {
    const is = [later(94, { shipping: 94 }), later(undefined), later('<b>'), later(-5)];
    return is.join('') === '' || is;
  });
  await check('правка замовлення її не губить', () => {
    const o = withGift(700);
    const next = orderLib.editedOrder({ ...o, customer: { ...(o.customer as object), shipLater: 94 } } as never, { items: [], subtotal: 1000, discount: 0, shipping: 0, total: 1000, customer: { name: 'Олег', phone: '+380501112233', city: 'Київ' } } as never, 'Сайт');
    return (next.customer as never as { shipLater?: unknown }).shipLater === 94 || next.customer;
  });
  ok('картка її показує', adminSrc('OrderCard').includes('laterShip(o)'));
}

/* ---------- 12. Склад змінили після списання ---------- */
{
  const L = giftLib as never as Record<string, (...a: unknown[]) => unknown>;
  const changed = (total: number, more: object = {}) => withGift(1000, { total, shipping: 0, ...more });
  const book = (due: number, more: object = {}) => map({ [N]: spend({ off: 1000, due, ...more }) });
  const wrong = (o: unknown, m: unknown, pay?: unknown) => (orderMoney(o as never, m as never, pay as never, now) as never as { wrongDue?: number | null }).wrongDue;
  await check('реєстр чекає 700, а треба 200 чи 1 200 — картка це знає', () => {
    const is = [wrong(changed(1200), book(700)), wrong(changed(2200), book(700)), wrong(changed(1700), book(700))];
    return JSON.stringify(is) === '[700,700,null]' || is;
  });
  await check('товар дешевший за списане: доплата — лише доставка', () => {
    const is = [wrong(changed(880, { shipping: 80 }), book(80)), wrong(changed(880, { shipping: 80 }), book(700))];
    return JSON.stringify(is) === '[null,700]' || is;
  });
  await check('карткою вже платили, виконано, скасовано, відкладено, чуже, реєстр мовчить — мовчимо', () => {
    const o = changed(1200);
    const is = [
      wrong(o, book(700), card(700)), wrong(changed(1200, { status: 'done' }), book(700)), wrong(changed(1200, { status: 'cancelled' }), book(700)),
      wrong(o, book(700, { state: 'held' })), wrong(o, { ...book(700), shared: new Set([N]) }), wrong(o, null), wrong(o, map())
    ];
    return is.every((x) => x === null) || is;
  });
  await check('гроші карткою повернули повністю — знову можна', () => {
    const is = wrong(changed(2200), book(700), { paid: 700, refunded: 700, count: 0, invoices: [] });
    return is === 700 || is;
  });
  await check('сума для реєстру — та сама, що в посиланні й у списанні', () => {
    const o = changed(1279.6, { shipping: 80 });
    const b = L.billOf(o) as { total: number; shipping: number };
    const p = applyPlan(o, { card: 0 }, 5000);
    const src = adminSrc('OrdersAdmin');
    return (b.total === 1280 && b.shipping === 80 && p.total === b.total && p.shipping === b.shipping &&
      src.includes('total: billOf(o).total') && src.includes("op: 'price', orderNum: num, ...billOf(o)")) || [b, p];
  });
  await check('реєстрові кажемо лише про сертифікат і лише коли сума змінилась', () => {
    const plain = { ...changed(1700), customer: { name: 'Олег', phone: '+380501112233' } };
    const is = [
      L.priceMoved(changed(1700), changed(1200), book(700)), L.priceMoved(changed(1700), changed(1700, { shipping: 80 }), book(700)),
      L.priceMoved(changed(1700), changed(1200), null), L.priceMoved(plain, { ...plain, total: 1200 }, book(700)),
      L.priceMoved(changed(1700), changed(1700), book(700)), L.priceMoved(plain, { ...plain, total: 1200 }, map()),
      L.priceMoved(plain, { ...plain, total: 1200 }, null), L.priceMoved(buying('print'), { ...buying('print'), total: 5 }, book(700))
    ];
    return JSON.stringify(is) === '[true,true,true,true,false,false,false,false]' || is;
  });
  const said = (r: object, o: unknown = changed(1200), byHand = false) =>
    String(L.priceText({ ok: true, changed: true, error: '', reason: '', lost: false, ...r }, o, byHand)).replace(/\u00a0/g, ' ');
  await check('нову доплату названо', () => {
    const is = [said({ spend: { amount: 1000, returned: 0, due: 200 } }), said({ spend: { amount: 1000, returned: 0, due: 0 } }, changed(1000))];
    return is.join('|') === 'Доплата тепер 200 грн|Доплачувати нічого' || is;
  });
  await check('списане більше за товар — і про це', () => {
    const is = said({ spend: { amount: 1000, returned: 0, due: 80 } }, changed(880, { shipping: 80 }));
    return (is.startsWith('Доплата тепер 80 грн.') && is.includes('на 200 грн більше') && is.includes('«Повернути на сертифікат»')) || is;
  });
  await check('відмова: збережено, доплата стара, чому і як повторити', () => {
    const is = said({ ok: false, changed: false, reason: 'paying', error: 'Покупець саме платить за старою сумою.' });
    return (is.startsWith('Замовлення збережено, а доплата в реєстрі лишилась старою.') && is.includes('саме платить') && is.includes('«Оновити доплату»')) || is;
  });
  await check('старий воркер і обрив — без загадок', () => {
    const is = [said({ ok: false, error: 'Невідома дія' }), said({ ok: false, lost: true, error: 'x' })];
    return (is[0].includes('Воркер старий') && !is[0].includes('Невідома дія') && is[1].includes('Відповідь не дійшла') && is.every((x) => x.includes('«Оновити доплату»'))) || is;
  });
  await check('нічого не змінилось: після збереження мовчимо, на кнопку відповідаємо', () => {
    const is = [said({ changed: false }), said({ changed: false }, changed(1200), true)];
    return (is[0] === '' && is[1].length > 10) || is;
  });
  const src = adminSrc('OrdersAdmin');
  ok('форма каже про збережене, картка має кнопку', adminSrc('ManualOrder').includes('onSaved?.(live!, res.order)') && adminSrc('OrderCard').includes('Оновити доплату') && src.includes('onSaved='));
  ok('частина гривні, мінус і слова — не сума', ['300,5', '300.5', '-5', 'abc', '0', ''].every((x) => askedSum(x, 700) === 0) && askedSum('300,00', 700) === 300, ['300,5', '-5', 'abc'].map((x) => askedSum(x, 700)));
  ok('повернення на картку: хибне число — не «повернути все»', src.includes('answer.trim() ? askedSum(answer, Math.floor(left)) : 0'));
  ok('списати більше за замовлення не просимо', [0, 300, 5000].every((left) => { const p = applyPlan(changed(880, { shipping: 80 }), { card: 0 }, left); return p.want === 800 && p.want <= p.total; }));
}

part('Кабінет отримувача: кому видно сертифікат');
{
  const L = (await import('../lib/admin/gifts.ts')) as unknown as Record<string, (...a: unknown[]) => unknown>;
  const Api = (await import('../lib/gift-api.ts')) as unknown as Record<string, (...a: unknown[]) => Promise<Record<string, unknown>>>;
  const G = 'G-261224-48213';
  const TTN = '20451234567890';
  const cert = (x: object = {}) => ({ code: CODE, nominal: 1000, left: 1000, state: 'active', kind: 'online', toName: 'Олена', note: '', mail: 'olena@example.com', given: 0, kept: 0, ...x });
  const bookOf = (x: object = {}) => ({ certs: { [G]: cert(x) }, spends: {} });
  const nums = (o: unknown, x: object = {}, code = '', more: object = {}) =>
    (L.givenNums([o], { ...bookOf(x), ...more }, code ? new Map([[TTN, { code }]]) : new Map()) as string[]).join();
  const done = (kind: 'print' | 'online', o: object = {}) => ({ ...buying(kind), status: 'done', ...o });

  await check('електронний: лише «Виконано»', () => {
    const is = [nums(done('online')), nums({ ...buying('online'), status: 'shipped' }), nums({ ...buying('online'), status: 'new' })];
    return is.join('|') === G + '||' || is;
  });
  await check('друкований: «Виконано» або «отримано» в трекері', () => {
    const sent = { ...buying('print'), status: 'shipped', ttn: '2045 1234 567890' };
    const p = { kind: 'print' };
    const is = [nums(done('print'), p), nums(sent, p, '9'), nums(sent, p, '7'), nums(sent, p), nums({ ...sent, ttn: '' }, p, '9')];
    return is.join('|') === [G, G, '', '', ''].join('|') || is;
  });
  await check('електронному накладна не доказ, скасоване — не вручене', () => {
    const is = [nums({ ...buying('online'), status: 'shipped', ttn: TTN }, {}, '9'), nums({ ...buying('print'), status: 'cancelled', ttn: TTN }, { kind: 'print' }, '9')];
    return is.join('') === '' || is;
  });
  await check('лише рівно given: 0 і лише оплачений', () => {
    const is = [nums(done('online'), { given: 5 }), nums(done('online'), { given: undefined }), nums(done('online'), { state: 'waiting' })];
    return is.join('') === '' && nums(done('online')) === G || is;
  });
  await check('спільний номер, мовчазний реєстр і звичайне замовлення — нічого', () => {
    const is = [
      nums(done('online'), {}, '', { shared: new Set([G]) }), (L.givenNums([done('online')], null, new Map()) as string[]).join(),
      nums(order({ num: '777', status: 'done' }))
    ];
    return is.join('') === '' || is;
  });

  const U = 'https://w.test';
  await check('pay-map: є кого назвати — поле є, немає — запит такий, як був', async () => {
    const pay = payMap as unknown as (...a: unknown[]) => Promise<unknown>;
    const a = (await talkTo({ ok: true, map: {} }, () => pay(U, 'k', [G]))).sent;
    const b = (await talkTo({ ok: true, map: {} }, () => pay(U, 'k', []))).sent;
    const c = (await talkTo({ ok: true, map: {} }, () => pay(U, 'k'))).sent;
    return (JSON.stringify(a.given) === JSON.stringify([G]) && JSON.stringify(b) === JSON.stringify({ type: 'pay-map', key: 'k' }) && JSON.stringify(c) === JSON.stringify(b)) || [a, b, c];
  });
  await check('поля реєстру доходять, у старого воркера їх немає', async () => {
    const answer = (c: object) => ({ ok: true, map: {}, gifts: { certs: { [G]: c }, spends: {} } });
    const at = async (c: object) => ((await talkTo(answer(c), () => payMap(U, 'k'))).got.gifts?.certs[G] ?? {}) as Record<string, unknown>;
    const { mail: _m, given: _g, kept: _k, ...old } = cert();
    const a = await at(cert({ given: 7, kept: 2 })), b = await at(old);
    return (a.mail === 'olena@example.com' && a.given === 7 && a.kept === 2 && !('mail' in b) && !('given' in b) && !('kept' in b)) || [a, b];
  });
  await check('«Змінити пошту»: запит, відповідь і свіже в мапі', async () => {
    const row = { orderNum: G, code: CODE, nominal: 1000, left: 1000, state: 'active', kind: 'online', mail: 'new@example.com', given: 9, kept: 1, info: { buyer: {} }, spends: [] };
    const { sent, got } = await talkTo({ ok: true, changed: true, cert: row }, () => Api.giftSet(U, 'k', { op: 'mail', orderNum: G, mail: 'new@example.com' }));
    const m = L.mergeRow(bookOf(), G, { cert: got.cert, spend: null }) as { certs: Record<string, Record<string, unknown>> };
    const c = m.certs[G];
    return (sent.type === 'gift-set' && sent.op === 'mail' && sent.mail === 'new@example.com' && c.mail === 'new@example.com' && c.given === 9 && c.kept === 1) || [sent, c];
  });

  const line = (x: object) => {
    const r = L.cabinetLine({ who: 'other', ...cert(x) }) as { mail: string; say: string; kept: string } | null;
    return r && [r.mail, r.say, r.kept].filter(Boolean).join(' · ');
  };
  await check('рядок «Кабінет» — словами', () => {
    const is = [
      line({ given: 5 }), line({}), line({ kind: 'print' }), line({ mail: '' }), line({ given: 5, kept: 1 }), line({ mail: '', kept: 3 }),
      line({ who: 'self', state: 'waiting', given: 5 }), line({ state: 'blocked', given: 5 }), line({ mail: undefined })
    ];
    const must = [
      'olena@example.com · видно', 'olena@example.com · зʼявиться, щойно надішлете', 'olena@example.com · зʼявиться, щойно отримають',
      'не привʼязано: отримувач додасть кодом', 'olena@example.com · видно · код додали в 1 кабінеті',
      'не привʼязано: отримувач додасть кодом · код додали в 3 кабінетах', 'olena@example.com · зʼявиться після оплати',
      'olena@example.com · заблокований, заплатити ним не можна', null
    ];
    return JSON.stringify(is) === JSON.stringify(must) || is;
  });

  const plan = (raw: string, x: object = {}) => L.mailPlan(raw, { code: CODE, ...cert(x) }) as { mail?: string; error?: string; title?: string; text?: string };
  await check('підтвердження каже, у кого зникне й у кого зʼявиться', () => {
    const p = plan(' New@Example.com ', { given: 5 });
    return (p.mail === 'new@example.com' && !!p.text?.includes('зникне з кабінету olena@example.com і зʼявиться в кабінеті new@example.com') &&
      p.text.includes('бачить код') && p.text.includes('заплатити')) || p;
  });
  await check('ще не вручений — попереджаємо, що побачать одразу', () => {
    const p = plan('new@example.com');
    return (!!p.text?.includes('одразу') && !p.text.includes('зникне')) || p;
  });
  await check('перша пошта, відвʼязати, додані кодом', () => {
    const a = plan('new@example.com', { mail: '', given: 5 }), b = plan('  ', { given: 5, kept: 2 });
    return (!a.text?.includes('зникне') && !!a.text?.includes('зʼявиться в кабінеті new@example.com') && b.mail === '' &&
      !!b.text?.includes('зникне з кабінету olena@example.com') && !!b.text.includes('в 2 кабінетах') && !b.text.includes('зʼявиться')) || [a, b];
  });
  await check('хибна й та сама пошта до воркера не йдуть', () => {
    const is = ['olena', 'a@b', 'a b@c.de', 'olena@example.com', 'OLENA@example.com'].map((x) => plan(x));
    return is.every((p) => p.mail === undefined && !!p.error) && !!plan('', { mail: '' }).error || is;
  });
  const said = (r: object) => String(L.mailRefusal({ error: '', reason: '', lost: false, ...r }));
  await check('відмови — словами', () => {
    const is = [said({ reason: 'mail', error: 'x' }), said({ reason: 'key', error: 'Невірний ключ' }), said({ reason: 'off', error: 'Сертифікати вимкнено' }), said({ lost: true, error: 'x' }), said({ error: 'Невідома дія' })];
    return (is[0].includes('Перевірте пошту') && is[1].includes('Невірний ключ') && is[2].includes('вимкнено') && is[3].includes('Відповідь не дійшла') &&
      is[4].includes('Воркер старий') && !is[4].includes('Невідома дія') && is.every((x) => x.startsWith('Пошту не змінено') || x.startsWith('Відповідь не дійшла'))) || is;
  });
  await check('в історії — що зроблено, без самої пошти', () => giftLogText({ op: 'mail', amount: 0 }) === 'Змінено пошту кабінету' || giftLogText({ op: 'mail' }));
  const src = adminSrc('OrdersAdmin');
  ok('картка й вкладка мають рядок, обхід називає вручені', adminSrc('GiftBlock').includes('<GiftCabinet') && adminSrc('GiftsAdmin').includes('<GiftCabinet') && src.includes('payMap(url, workerKey, givenNow.current)'));
}

part('Сертифікат закрито, а ним уже платили');
{
  type Shut = { by: string; left?: number; used?: number; note?: string; going?: boolean };
  const money: Shut = { by: 'money', left: 0, used: 700 }, hand: Shut = { by: 'hand', note: 'код побачив чужий' };
  const net = (shut?: Shut, x: Partial<GiftMapSpend> = {}) =>
    map({ [N]: { ...spend({ off: 700, due: 0, ...x }), ...(shut ? { shut } : {}) } as GiftMapSpend });
  const o = (x: Record<string, unknown> = {}) => withGift(700, { total: 700, subtotal: 700, ...x });
  const said = (g: GiftMap, x: Record<string, unknown> = {}) => giftAlarms(o(x), g).map((a) => a.text.replace(/\u00a0/g, ' ')).join('|');

  ok('без закриття — чисто й підтверджується саме', said(net()) === '' && readyToConfirm(o(), net(), undefined));
  ok('гроші повернули — названо код і обидві суми', /Гроші за сертифікат RG-23456-789AC, яким платили, повернуто покупцеві/.test(said(net(money))) && /на 700 грн/.test(said(net(money))) && /лишилось 0 грн/.test(said(net(money))) && /Не відправляйте/.test(said(net(money))), said(net(money)));
  ok('ще повертаються — так і кажемо', /повертаються покупцеві/.test(said(net({ ...money, going: true }))) && !/повернуто/.test(said(net({ ...money, going: true }))), said(net({ ...money, going: true })));
  ok('закрили руками — причина й питання, чиє воно', said(net(hand)) === 'Сертифікат RG-23456-789AC, яким платили, заблоковано: код побачив чужий. Перевірте, чи це замовлення його власника, перш ніж відправляти.', said(net(hand)));
  ok('причини не вписали — без двокрапки', said(net({ by: 'hand', note: '' })).includes('заблоковано. Перевірте'), said(net({ by: 'hand' })));
  ok('саме не підтверджується', [money, hand].every((s) => !readyToConfirm(o(), net(s), undefined)));
  ok('і з доплатою карткою теж', !readyToConfirm(withGift(700), net(hand, { due: 300 }), 'success', undefined, card(300)) && readyToConfirm(withGift(700), net(undefined, { due: 300 }), 'success', undefined, card(300)));
  ok('поки не відправили — є; далі — ні', ['new', 'confirmed', 'packing'].every((status) => said(net(money), { status }) !== '') && ['shipped', 'done', 'cancelled'].every((status) => said(net(money), { status }) === ''));
  ok('повернуте на сертифікат — без тривоги', said(net(money, { returned: 700 })) === '' && said(net(money, { state: 'back' })) === '');
  ok('відкладене — теж тривога', said(net(money, { state: 'held', due: 300 })) !== '');
  ok('позначено окремо: скасування її пропускає', (giftAlarms(o(), net(money))[0] as { shut?: boolean } | undefined)?.shut === true);
  ok('друк і CSV її називають', String(printOrders([o()], cat as never, net(money))[0].gift).includes('УВАГА') && exportCSV([o()], cat as never, net(hand)).includes('УВАГА') && !String(printOrders([o()], cat as never, net())[0].gift).includes('УВАГА'));
  {
    const back = (s?: Shut) => backQuestion(o(), orderMoney(o(), net(s), undefined, now));
    ok('скасування повертає гроші, як і досі', [money, hand].every((s) => back(s)?.amount === 700) && giftLib.cancelRow(o(), net(money), giftAlarms(o(), net(money)).some((a) => !a.gone && !(a as { shut?: boolean }).shut)).spent === 700);
    ok('і не обіцяє, що ними можна розрахуватись', back()!.text.includes('знову можна буде') && !back(money)!.text.includes('знову можна буде') && back(hand)!.text.includes('розблокуєте'), [back(money), back(hand)]);
  }
  await check('поле доходить із pay-map і gift-list; без нього — як у старого воркера', async () => {
    const got = (await talkTo({ ok: true, map: {}, gifts: { certs: {}, spends: { [N]: { ...spend(), shut: money }, X: spend() } } }, () => payMap(W, 'k'))).got.gifts?.spends as unknown as Record<string, { shut?: Shut }>;
    const s = { orderNum: N, code: CODE, amount: 700, returned: 0, due: 0, state: 'spent', shut: hand };
    const r = (await talkTo({ ok: true, cert: null, spend: s }, () => giftApi.giftRow(W, 'k', N))).got!;
    const m = giftLib.mergeRow(map(), N, r).spends[N] as { shut?: Shut };
    return (got[N].shut?.by === 'money' && got[N].shut.left === 0 && got[N].shut.used === 700 && !('shut' in got.X) && m.shut?.by === 'hand' && m.shut.note === hand.note) || [got, m];
  });
  const src = adminSrc('OrdersAdmin');
  ok('скасування, видалення й гурт її пропускають', (src.match(/!a\.gone && !a\.shut/g) ?? []).length === 3, src.match(/!a\.gone[^)]*/g));

  /* Вікна: відкладене — не товар, і спершу його звільняють. */
  const buyNet = (spends: Record<string, GiftMapSpend>, left: number) => map(spends, { [G]: cert({ left }) });
  const warn = (g: GiftMap) => refundWarning(buyView(buying('print'), g)).replace(/\u00a0/g, ' ');
  const heldOnly = warn(buyNet({ 'R-7': spend({ off: 550, due: 270, state: 'held' }) }, 450));
  ok('повернути кошти: відкладене названо відкладеним, із номером', !heldOnly.includes('отримав товаром') && /550 грн відкладено/.test(heldOnly) && heldOnly.includes('№R-7') && /вільн/i.test(heldOnly), heldOnly);
  const both = warn(buyNet({ 'R-7': spend({ off: 550, due: 270, state: 'held' }), 'R-8': spend({ off: 200, due: 0 }) }, 250));
  ok('списане й відкладене — окремо', /використано 200 грн із 1 000 грн/.test(both) && /550 грн відкладено/.test(both), both);
  ok('використане — не «отримав товаром»: названо номер, і що робити з невідправленим', !both.includes('отримав товаром') && both.includes('(№R-8)') && /не відправлено, спершу скасуйте/.test(both), both);
  const blockText = (c: Partial<GiftCert>) => String((giftLib as unknown as Record<string, (c: unknown) => string>).blockText({ code: CODE, nominal: 550, left: 0, held: 0, spends: [], ...c })).replace(/\u00a0/g, ' ');
  await check('заблокувати: названо відкладене, номер і пораду', () => {
    const t = blockText({ held: 550, spends: [{ orderNum: 'R-7', amount: 550, returned: 0, due: 270, state: 'held' }] as never });
    return (/550 грн/.test(t) && t.includes('№R-7') && t.includes('«Звільнити»') && /спишуться/.test(t)) || t;
  });
  await check('без відкладеного вікно те саме, що й було', () => blockText({ left: 400 }) === 'На ньому 400 грн із 550. Розрахуватись ним не вийде, поки не розблокуєте. Гроші покупцеві це не повертає.' || blockText({ left: 400 }));
}

{
  const m = orderMoney(withGift(700, { status: 'cancelled' }), map({ [N]: spend({ off: 700, returned: 200, due: 300 }) }), card(300), now);
  ok('скасоване, повернули частину: боргу немає', m.debt === 0 && giftBadge(m) === null && !/Бракує|бракує|ніхто не заплатив/.test(giftNote(m)?.text ?? ''), [m, giftNote(m)]);
  ok('звільнити на закритому: деінде ними не розрахуватись', /m\.shut\s*\? 'Після звільнення рахунок/.test(adminSrc('OrdersAdmin')) && /c\.state === 'blocked'/.test(adminSrc('GiftsAdmin').split('onFree')[1] ?? ''));
}

part('Після «Повернути на сертифікат»: карткою вже щось є');
{
  const back = map({ [N]: spend({ off: 550, returned: 550, due: 270, state: 'back' }) });
  const o = (x: Record<string, unknown> = {}) => withGift(550, { total: 820, subtotal: 820, ...x });
  const say = (x: Record<string, unknown>, pay?: PaySum) => {
    const m = orderMoney(o(x), back, pay, now);
    return [giftBadge(m)?.text ?? '', giftNote(m)?.text ?? ''].map((s) => s.replace(/\u00a0/g, ' '));
  };
  const [mark, text] = say({}, card(270));
  ok('у роботі: скільки є і скільки бракує', mark === 'Бракує 550 грн' && text.includes('Карткою сплачено 270 грн, бракує 550 грн') && !text.includes('вся сума'), [mark, text]);
  ok('картки не було — як досі', say({})[0] === 'Сертифікат не списано' && say({})[1].includes('До сплати — вся сума'), say({}));
  const off = say({ status: 'cancelled' }, card(270));
  ok('скасоване: «До сплати» немає, про картку нагадано', !/сплати|бракує/i.test(off.join()) && off[1].includes('270 грн карткою ще в магазині') && off[0] === 'Карткою ще 270 грн', off);
  const none = say({ status: 'cancelled' });
  ok('скасоване й повернуте — без докорів', none[0] === 'Повернуто на сертифікат' && !/сплати|магазині/.test(none[1]), none);
  ok('картка скасованого «До сплати» не малює, звичайного — як досі', adminSrc('OrderCard').includes("!cash.closed || cash.state === 'none' ? 'До сплати'"));
  await check('гуртом: карткове названо поіменно', () => {
    const row = giftLib.cancelRow as unknown as (...a: unknown[]) => giftLib.CancelRow;
    const s = giftLib.cancelSummary([row(o(), map({ [N]: spend({ off: 550, due: 270 }) }), false, false, 270)])!;
    const t = s.text.replace(/\u00a0/g, ' ');
    return (t.includes('Карткою вже сплачено') && t.includes('№' + N + ' — 270 грн') && s.sum === 550) || t;
  });
}

part('Покинута спроба: замінено на інший номер');
{
  const L = (await import('../lib/admin/gifts.ts')) as unknown as Record<string, (...a: unknown[]) => unknown>;
  const Api = (await import('../lib/gift-api.ts')) as unknown as Record<string, (...a: unknown[]) => Promise<Record<string, unknown>>>;
  const A = 'R-261224-50101', B = 'R-261224-50102';
  const row = (x: object = {}) => ({ code: CODE, off: 700, returned: 0, due: 0, state: 'back', tail: '', gone: B, ...x });
  const book = (x: object = {}) => ({ certs: {}, spends: { [A]: row(x) } }) as never;
  const a = (o: object = {}) => order({ num: A, status: 'new', total: 700, customer: { name: 'Олег', phone: '+380501112233', gift: { code: CODE, off: 700 } }, ...o });
  const bare = a({ customer: { name: 'Олег', phone: '+380501112233' } });
  const TEXT = 'Замінено на №' + B + ' — не відправляйте';

  await check('у рядку й картці — одна мітка з новим номером, замість тривоги про сертифікат', () => {
    const al = giftAlarms(a(), book());
    const m = orderMoney(a(), book());
    return (al.length === 1 && al[0].mark === TEXT && al[0].text.includes(B) && al[0].gone === B && giftBadge(m) === null && giftNote(m) === null) || [al, giftBadge(m), giftNote(m)];
  });
  await check('сертифікат із замовлення випав, телефон інший — однаково замінено', () =>
    giftAlarms(bare, book()).map((x) => x.mark).join() === TEXT && giftAlarms(a(), book({ tail: '9999' })).map((x) => x.mark).join() === TEXT || giftAlarms(a(), book({ tail: '9999' })));
  await check('поле порожнє або його немає — усе як досі', () => {
    const { gone: _, ...old } = row();
    const was = { certs: {}, spends: { [A]: old } } as never;
    const is = [book({ gone: '' }), was].map((g) => JSON.stringify([giftAlarms(a(), g), giftBadge(orderMoney(a(), g)), L.goneOf(a(), g), cashOf(a(), g)]));
    return is.every((x) => x === JSON.stringify([[], { text: 'Сертифікат не списано', tone: 1 }, '', a().total])) || is;
  });
  await check('списали руками після заміни — замовлення знову чинне', () =>
    L.goneOf(a(), book({ state: 'spent' })) === '' && giftAlarms(a(), book({ state: 'spent' })).length === 0 && L.goneOf(a(), book({ state: 'held' })) === '');
  await check('сусід із іншим номером і мовчазний реєстр — не замінені', () =>
    L.goneOf(a({ num: B }), book()) === '' && L.goneOf(a(), null) === '' && giftAlarms(order({ num: '777' }), book()).length === 0);
  await check('далі не ведемо, назад і в «Скасовано» — можна', () => {
    const is = ['confirmed', 'packing', 'shipped', 'done', 'cancelled', 'new'].map((x) => !!L.goneLock(a(), book(), x));
    return is.join() === 'true,true,true,true,false,false' && String(L.goneLock(a(), book(), 'confirmed')).includes(B) && L.goneLock(a(), book({ gone: '' }), 'confirmed') === '' || is;
  });
  await check('саме не підтвердиться, навіть коли рахунок пройшов', () =>
    readyToConfirm(a({ payInvoiceId: 'i1' }), book(), 'success', undefined, { paid: 5000, refunded: 0, count: 1, invoices: [] } as never) === false);
  await check('у касу за ним не чекаємо: гроші рахує нове замовлення', () => cashOf(a(), book()) === 0 && cashOf(a({ num: B }), book()) > 0);
  await check('друк і CSV теж кажуть, що замінено', () =>
    String(printOrders([a()], cat as never, book())[0].gift).includes('Замінено на №' + B) && exportCSV([a()], cat as never, book()).includes('Замінено на №' + B));
  await check('поле доходить із pay-map і gift-list', async () => {
    const got = (await talkTo({ ok: true, map: {}, gifts: { certs: {}, spends: { [A]: row(), [B]: row({ gone: '' }) } } }, () => payMap('https://w.test', 'k'))).got.gifts?.spends as unknown as Record<string, { gone?: string }>;
    const spend = (x: object) => ({ orderNum: A, amount: 700, returned: 0, due: 0, state: 'back', made: 1, changed: 1, ...x });
    const l = (await talkTo({ ok: true, certs: [{ orderNum: 'G-1', code: CODE, spends: [spend({ gone: B }), spend({})] }], totals: {} }, () => Api.giftList('https://w.test', 'k'))).got.certs as { spends: { gone?: string }[] }[];
    const m = L.mergeRow(book({ gone: '' }), A, { cert: null, spend: l[0].spends[0] }) as { spends: Record<string, { gone?: string }> };
    return (got[A].gone === B && !('gone' in got[B]) && l[0].spends[0].gone === B && !('gone' in l[0].spends[1]) && m.spends[A].gone === B) || [got, l, m];
  });
  const src = adminSrc('OrdersAdmin'), card = adminSrc('OrderCard');
  ok('кожна дорога вперед питає goneLock', (src.match(/goneLock\(/g) ?? []).length >= 2 && src.includes('goneOf(o, giftsRef.current)') && card.includes('goneLock(') && adminSrc('OrdersQueue').includes('goneOf('));
}

part('Купівля, код якої не діє: черга, статус, посилання');
{
  type Q = { title: string; text: string; okText: string; cancelText: string } | null;
  const L = giftLib as unknown as Record<string, (...a: unknown[]) => unknown>;
  const G = 'G-261224-48213';
  const NOTES = {
    money: 'Кошти за сертифікат повернуто, а 300 грн із нього вже використано',
    part: 'Кошти за сертифікат повернуто частково: 200 із 1 180 грн, цього досить, щоб закрити сертифікат',
    going: 'Повернення ще йде', hand: 'загубили, просили повернути', refused: 'Банк відхилив повернення. Розблокуйте сертифікат або поверніть кошти ще раз'
  };
  const reg = (state: string, noteText = '', kind = 'online') =>
    ({ certs: { [G]: { code: CODE, nominal: 1000, left: 1000, state, kind, toName: 'О', note: noteText } }, spends: {} });
  const buy = (kind: 'print' | 'online', status: string, x: object = {}) => ({ ...buying(kind), status, ...x });
  const hint = (g: unknown) => L.buyHint(buy('online', 'confirmed'), g);
  await check('підказка черги — за станом грошей', () => {
    const is = [hint(reg('waiting')), hint(reg('blocked', NOTES.money)), hint(reg('blocked', NOTES.hand)), hint(reg('blocked', NOTES.refused)), hint(reg('blocked', NOTES.going)), hint(reg('blocked', NOTES.part))].map(String);
    return is[0] === 'чекає оплати — нічого не надсилайте' && is[1] === 'гроші повернуто — скасуйте замовлення' && is[2].includes('заблоковано') && is[3] === is[2] &&
      is[4].includes('повертаються') && is[5].includes('частково') || is;
  });
  await check('діє, реєстр мовчить, звичайне замовлення — як досі', () =>
    [hint(reg('active')), hint(null), hint(undefined), L.buyHint(order({ status: 'confirmed' }), reg('waiting'))].join('') === '');
  await check('головна кнопка веде далі, лише коли є що слати; неоплачене — тільки підтвердити', () => {
    const is = [buy('online', 'new'), buy('online', 'confirmed'), buy('print', 'packing')].flatMap((o) => ['waiting', 'blocked', 'active'].map((x) => !!L.buyStuck(o, reg(x, NOTES.money))));
    return is.join() === 'false,true,false,true,true,false,true,true,false' && L.buyStuck(buy('online', 'confirmed'), null) === false || is;
  });
  const ask = (o: object, g: unknown, next: string) => L.buyQuestion(o, g, next) as Q;
  await check('друкований у «Відправлено» теж питає, а той, що вже поїхав, — ні', () =>
    ask(buy('print', 'confirmed'), reg('waiting', '', 'print'), 'shipped')?.title === 'Код ще не діє' && !ask(buy('print', 'shipped'), reg('blocked', NOTES.money, 'print'), 'done') &&
    !!ask(buy('online', 'shipped'), reg('blocked', NOTES.money), 'done') && !ask(buy('print', 'confirmed'), reg('active', '', 'print'), 'shipped'));
  await check('закритий названо закритим, мовчання реєстру — мовчанням', () => {
    const is = [ask(buy('online', 'confirmed'), reg('blocked', NOTES.money), 'done'), ask(buy('online', 'confirmed'), null, 'done')].map((x) => x?.title + ' ' + x?.text);
    return is[0].includes('Сертифікат закрито: гроші за нього повернуто') && !is[0].includes('не оплачено') && is[1].includes('не відповів') || is;
  });
  await check('неоплачену купівлю підтверджують лише свідомо', () => {
    const x = ask(buy('online', 'new'), reg('waiting'), 'confirmed');
    return !!x && x.text.includes('Сертифікат ще не оплачено. Після оплати замовлення підтвердиться саме.') && x.okText === 'Усе одно підтвердити' && x.cancelText === 'Не підтверджувати' &&
      !ask(buy('online', 'new'), null, 'confirmed') && !ask(buy('online', 'new'), reg('active'), 'confirmed') && !ask(order({ status: 'new' }), reg('waiting'), 'confirmed') || x;
  });
  await check('накладну створили — статус її наздоганяє без питань', () =>
    !!ask(buy('print', 'new'), reg('waiting'), 'packing') && !ask(buy('print', 'new', { ttn: '20451234567890' }), reg('waiting'), 'packing'));
  await check('гуртом: одне вікно, у кожного своя причина', () => {
    const rows = [{ o: buy('online', 'confirmed'), map: reg('waiting') }, { o: buy('print', 'confirmed'), map: reg('blocked', NOTES.money, 'print') }, { o: buy('online', 'confirmed'), map: reg('active') }];
    const x = L.bulkBuyQuestion(rows, 'shipped') as Q;
    return (!!x && x.text.includes(': не оплачено') && x.text.includes(': гроші повернуто') && x.text.split('№').length === 3 && !L.bulkBuyQuestion(rows.slice(2), 'shipped')) || x;
  });
  await check('чому посилання вже не надіслати', () =>
    String(L.shutBuyText(buy('online', 'new'), reg('blocked', NOTES.money))) === 'Гроші повернуто, код закрито. Потрібен сертифікат — хай покупець оформить новий' &&
    String(L.shutBuyText(buy('online', 'new'), reg('blocked', NOTES.hand))).includes('заблоковано'));
  /* Причину читаємо зі слів, які пише реєстр. Розійдуться — черга сказала б
     «заблоковано» там, де гроші повернуто. Тож питаємо справжній реєстр. */
  await check('вікно накладної застерігає тими ж словами, що й питання', () => {
    const o = buy('print', 'confirmed');
    const bad = [reg('waiting', '', 'print'), ...Object.values(NOTES).map((x) => reg('blocked', x, 'print'))];
    const is = bad.map((g) => String(L.buyWarning(o, g)));
    const none = [reg('active', '', 'print'), null, undefined].map((g) => L.buyWarning(o, g)).join('') + L.buyWarning(order({ status: 'new' }), reg('waiting'));
    return (is.every((x, i) => x.endsWith('Надсилати покупцеві нічого.') && ask(o, bad[i], 'shipped')?.text.includes(x)) && new Set(is).size === 5 && none === '' &&
      adminSrc('OrdersAdmin').includes('[buyWarning(ttnFor, gifts)]')) || [is, none];
  });
  await check('причини — з приміток справжнього реєстру', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const { GiftLedger } = await import(new URL('../../worker/gifts.js', import.meta.url).href);
    const born = () => {
      const base = new DatabaseSync(':memory:');
      const exec = (q: string, ...args: never[]) => {
        const st = base.prepare(q);
        const got = st.columns().length ? st.all(...args) : (st.run(...args), []);
        return { toArray: () => got, one: () => got[0] };
      };
      const book = new GiftLedger({ storage: { sql: { exec }, transactionSync: (f: () => unknown) => f() }, blockConcurrencyWhile: (f: () => unknown) => f() });
      const run = (op: string, x: object = {}) => JSON.parse(JSON.stringify(book.run({ op, orderNum: G, ...x })));
      const bank = (paid: number, back = 0, refused = 0) =>
        run('bank', { list: [{ invoice: 'I', paid: paid * 100, back: back * 100, wait: 0, refused, ...(refused ? { sure: true } : {}) }] });
      run('create', { nominal: 1000, kind: 'online', toName: 'О', who: 'self', via: 'email', at: 'o@x.ua', buyer: { name: 'О', phone: '+380671112233', email: 'o@x.ua' }, shipping: 0, delivery: '', lang: 'uk' });
      const says = () => { const c = run('row').cert; return c.note + ' → ' + L.buyHint(buy('online', 'confirmed'), { certs: { [G]: c }, spends: {} }); };
      return { run, bank, says };
    };
    const is: string[] = [];
    let t = born();
    is.push(t.says());
    t.bank(1050); t.bank(1050, 1050); is.push(t.says());
    t = born(); t.bank(1050); t.run('hold', { orderNum: 'R-1', code: t.run('row').cert.code, want: 300, shipping: 0 }); t.bank(1050, 1050); is.push(t.says());
    t = born(); t.bank(1050); t.bank(1050, 400); is.push(t.says());
    t = born(); t.bank(1050); t.run('refund', { invoice: 'I', step: 'start', amount: 0 }); is.push(t.says());
    t.bank(1050, 0, 1); is.push(t.says());
    t = born(); t.bank(1050); t.run('block', { note: 'загублено' }); is.push(t.says());
    const want = ['чекає оплати', 'гроші повернуто — скасуйте', 'гроші повернуто — скасуйте', 'повернуто частково', 'гроші повертаються', 'заблоковано', 'заблоковано'];
    return (is.length === want.length && want.every((w, i) => is[i].split(' → ')[1].includes(w)) && L.noteTellsHeld(is[2]) === true && !L.noteTellsHeld(is[1]) && !L.noteTellsHeld(is[6]) && adminSrc('GiftsAdmin').includes('c.held && !noteTellsHeld(c.note)') && is[5].startsWith('Банк відхилив')) || is;
  });
  const card = adminSrc('OrderCard'), rows = adminSrc('OrdersQueue'), src = adminSrc('OrdersAdmin');
  ok('черга й картка питають стан коду', rows.includes('buyHint(order, gifts)') && rows.includes('buyStuck(order, gifts)') && card.includes('!buyStuck(o, gifts)') && card.includes("buy?.state !== 'blocked' && !(pay"));
  ok('поодинці й гуртом — те саме питання', src.includes('buyQuestion(o, await sureBuy(o), next)') && src.includes('bulkBuyQuestion(buys, next)'));
}

part('Вікна, плашки й зникле замовлення');
{
  const L = giftLib as unknown as Record<string, (...a: unknown[]) => unknown>;
  const src = adminSrc('OrdersAdmin'), dialog = adminSrc('AskProvider');
  for (const name of ['OrdersAdmin', 'CatalogAdmin']) {
    const all = adminSrc(name).split("okText: 'Зрозуміло'").slice(1);
    ok(name + ': де вирішувати нема чого — кнопка одна', all.length > 0 && all.every((x) => /^,\s+notice: true/.test(x)), all.length);
  }
  ok('вікно-повідомлення не малює «Скасувати»', dialog.includes('{opts?.notice ? null : ('));
  ok('код із форми: відмова — вікном, а не плашкою', src.includes("створено, але БЕЗ сертифіката'") && src.includes("okText: 'Спробувати ще раз'"));

  const css = readFileSync(new URL('../styles/admin.css', import.meta.url), 'utf8');
  ok('плашки адмінки: вибірник влучає в сусіда, а не в нащадка', css.includes('.admin-body ~ .toasts {') && !/\.admin-body \.toast/.test(css));
  const toasts = readFileSync(new URL('../components/Toasts.tsx', import.meta.url), 'utf8');
  const rule = toasts.match(/toastTime = \(text: string\) => (.+);/)?.[1];
  const time = rule ? (new Function('text', 'return ' + rule) as (t: string) => number) : () => 2400;
  const is = [10, 32, 100, 400].map((x) => time('а'.repeat(x)));
  ok('коротка плашка — 2,4 с, сто знаків — від 7 с, довше 10 с — ніколи', is[0] === 2400 && is[1] === 2400 && is[2] >= 7000 && is[3] === 10_000 && toasts.includes('aria-live="polite"'), is);

  const G = 'G-261224-48213';
  const cert = (x: object = {}) => ({ orderNum: G, code: CODE, state: 'active', paid: '2026-12-01T10:00:00Z', spends: [], info: { buyer: { phone: '+380671112233' } }, ...x });
  await check('«Уже надіслано» прибирає з червоного', () => {
    const gone = new Set([G]);
    const n1 = (x: object) => (L.unsentBuys([cert(x)], gone) as unknown[]).length + (L.buysToCheck([cert(x)], new Date('2026-12-25T10:00:00Z')) as unknown[]).length;
    const is = [n1({}), n1({ handed: 0 }), n1({ handed: 5 }), n1({ state: 'blocked' })];
    return is.join() === '2,2,0,0' || is;
  });
  await check('два телефони підписано, невідомого не вигадано', () => {
    const say = (tail: string, phone = '+380671112233') => String(L.lostPhones(cert({ info: { buyer: { phone } } }), { tail }));
    const is = [say('501234567'), say(''), say('', ''), say('501234567', ''), say('671112233'), say('671112233', '067 111 22 33')];
    return is.join('|') === 'платили з номера …501234567 · сертифікат купували з +380671112233|сертифікат купували з +380671112233||платили з номера …501234567|купував і платив +380671112233|купував і платив 067 111 22 33' || is;
  });
  await check('handed доходить із реєстру, дія — у воркер', async () => {
    const l = await talkTo({ ok: true, certs: [{ orderNum: G, code: CODE, handed: 7 }, { orderNum: 'G-2', code: CODE }], totals: {} }, () => giftApi.giftList('https://w.test', 'k'));
    const got = l.got.certs as unknown as { handed?: number }[];
    const r = await talkTo({ ok: false, error: 'Невідома дія' }, () => giftApi.giftSet('https://w.test', 'k', { op: 'handed', orderNum: G } as never));
    return (got[0].handed === 7 && got[1].handed === undefined && r.sent.op === 'handed' && r.sent.orderNum === G && r.got.error === 'Невідома дія') || [got, r];
  });
  await check('в історії — «надіслано вручну»', () => giftLogText({ op: 'handed' }) === 'Сертифікат надіслано вручну' || giftLogText({ op: 'handed' }));
}

part('Видалили неоплачену купівлю');
{
  const L = giftLib as unknown as Record<string, (...a: unknown[]) => unknown>;
  const G = 'G-261224-48213';
  const at = (state: string) => map({}, { [G]: cert({ state: state as never }) });
  await check('реєстр чистимо лише за неоплаченою, яку він сам щойно підтвердив', () => {
    const buy = buying('print');
    const is = [
      L.forgetPlan(buy, at('waiting'), at('waiting'), false),
      // щойно заплатили, а екран іще старий
      L.forgetPlan(buy, at('active'), at('waiting'), false),
      L.forgetPlan(buy, at('blocked'), at('blocked'), false),
      L.forgetPlan(buy, map(), at('waiting'), false),
      // під питанням: справжня купівля може бути чужа
      L.forgetPlan(buy, at('waiting'), at('waiting'), true),
      // реєстр мовчить: оплачене видаляємо, як досі, решту — ні
      L.forgetPlan(buy, null, at('active'), false), L.forgetPlan(buy, null, at('waiting'), false), L.forgetPlan(buy, null, null, false),
      L.forgetPlan(withGift(700), null, null, false), L.forgetPlan({ num: 'R-261224-001' }, at('waiting'), null, false)
    ];
    return is.join('|') === 'forget|||||' + '|wait|wait||' || is;
  });
  await check('відмова: старий воркер, обрив, слова воркера', () => {
    const say = (error: string, lost = false) => String(L.forgetRefusal({ error, reason: '', lost }));
    const is = [say('Невідома дія'), say('x', true), say('Покупець саме оплачує')];
    return (is[0].includes('npx wrangler deploy') && is[1].includes('повторити безпечно') && is[2] === 'Покупець саме оплачує') || is;
  });
  await check('без замовлення шукаємо й неоплачені, та не щойно оформлені', () => {
    const c = (num: string, x: object) => ({ orderNum: num, state: 'waiting', made: '2026-12-24T10:00:00Z', paid: '', spends: [], ...x });
    const is = L.idleToCheck([c('G-1', {}), c('G-2', { made: '2026-12-24T11:55:00Z' }), c('G-3', { state: 'active' }), c('G-4', { state: 'blocked' })], new Date('2026-12-24T12:00:00Z')) as string[];
    return is.join() === 'G-1' || is;
  });
  await check('дія йде у воркер, і відмова лишається відмовою', async () => {
    const r = await talkTo({ ok: false, reason: 'paid', error: 'Цей сертифікат уже оплачено' }, () => giftApi.giftSet('https://w.test', 'k', { op: 'forget', orderNum: G } as never));
    return (r.sent.type === 'gift-set' && r.sent.op === 'forget' && r.sent.orderNum === G && r.got.ok === false && r.got.reason === 'paid') || r;
  });
  const src = adminSrc('OrdersAdmin');
  ok('реєстр — ДО видалення документа', src.indexOf('await doGiftForget(') > 0 && src.indexOf('await doGiftForget(') < src.indexOf('transaction.delete(ref)'));
}

console.log(failed ? '\nРозбіжностей: ' + failed : '\nусе зійшлося');
process.exit(failed ? 1 : 0);
