/* ============================================================
   Перевірка складання замовлення
   ------------------------------------------------------------
   Бере СПРАВЖНІЙ опублікований каталог і збирає з нього
   замовлення так само, як це робить сторінка оформлення —
   але нічого нікуди не пише.

   Сенс перевірки: у замовленні мають лежати назви й категорії,
   а не самі артикули. Інакше лист покупцю й картка в адмінці
   зіпсуються, щойно каталог зміниться.

   node --experimental-strip-types tools/order-check.ts
   ============================================================ */

import { readFileSync } from 'node:fs';
import { loadCatalog, loadStock } from '../lib/firestore.ts';
import { fmt, isSet, setParts, availability, productSizes, ALL_SIZES, type Catalogue } from '../lib/catalog.ts';
import {
  buildOrder,
  buildMessage,
  confirmLine,
  orderNumber,
  checkCustomer,
  withoutDiscount,
  withoutShipping,
  type Customer
} from '../lib/order.ts';
import { orderDoc, writeOrderDoc, type NewOrder } from '../lib/order-doc.ts';
import {
  checkAddress,
  fromForm,
  toForm,
  addressLine,
  EMPTY_FORM,
  type AddressForm
} from '../lib/address.ts';
import { editedOrder, freeShipOf, nextTask, payerOf, printOrders, statusLock } from '../lib/admin/orders.ts';
import { printSheet } from '../components/admin/printSheet.ts';
import { carrierHasIt, parcelState } from '../lib/admin/np.ts';
import { orderPlaced, sendPromoLetter, sendTtn, workerBody } from '../lib/notify.ts';
import { t } from '../lib/i18n.ts';
import type { CartLine } from '../lib/types.ts';

let failed = 0;
function ok(name: string, cond: boolean, extra = '') {
  if (!cond) failed++;
  console.log(`${cond ? '✓' : '✗'} ${name}${extra ? ' — ' + extra : ''}`);
}

const catalog = await loadCatalog();
const stock = await loadStock();
const c: Catalogue = {
  products: catalog.products,
  stock,
  categories: catalog.categories
};

/* ---------- Кошик: звичайний товар + комплект ---------- */

const plain = c.products.find((p) => !p.hidden && !isSet(p) && !availability(c, p).soldOut)!;
const set = c.products.find((p) => isSet(p) && setParts(c, p).length)!;

const plainAv = availability(c, plain);
const plainSize = plain.volume ?? ALL_SIZES.find((s) => plainAv.sizes.includes(s)) ?? null;

const lines: CartLine[] = [
  { id: plain.id, size: plainSize, qty: 2 },
  {
    id: set.id,
    size: null,
    qty: 1,
    parts: setParts(c, set).map((part) => {
      const a = availability(c, part);
      return { id: part.id, size: part.volume ?? ALL_SIZES.find((s) => a.sizes.includes(s)) ?? null };
    })
  }
];

const subtotal = lines.reduce((s, i) => {
  const p = c.products.find((x) => x.id === i.id)!;
  return s + p.price * i.qty;
}, 0);

/* ---------- Адреса ---------- */

const npForm: AddressForm = {
  ...EMPTY_FORM,
  carrier: 'np',
  city: 'Львів',
  cityRef: 'db5c88f5-391c-11dd-90d9-001a92567626',
  branch: 'Відділення №1: вул. Городоцька, 359',
  branchRef: 'ref-1'
};

ok('порожня адреса не проходить перевірку', checkAddress(EMPTY_FORM)?.field === 'city');
ok('заповнена адреса Нової Пошти проходить', checkAddress(npForm) === null);

const intlForm: AddressForm = {
  ...EMPTY_FORM,
  carrier: 'intl',
  countryCode: 'US',
  /* Курʼєром на адресу: у відділення перевізник питає інше —
     там ані вулиці, ані індексу не треба взагалі. */
  intlMode: 'address',
  intlCity: 'Chicago',
  street: 'Main St',
  building: '123',
  zip: '60601'
};
ok(
  'для США без штату — питаємо штат, і саме останнім',
  checkAddress(intlForm)?.field === 'state',
  JSON.stringify(checkAddress(intlForm))
);
ok('зі штатом закордонна адреса проходить', checkAddress({ ...intlForm, state: 'IL' }) === null);
ok(
  'без номера будинку не проходить',
  checkAddress({ ...intlForm, state: 'IL', building: '' })?.field === 'building'
);
ok(
  'кирилицю в закордонній адресі не пропускаємо',
  checkAddress({ ...intlForm, state: 'IL', street: 'Головна' })?.key === 'addr.needLatin'
);

/* У відділення все інакше: вулиця й індекс не потрібні, зате
   пункт мусить бути обраний зі списку, а не набраний руками. */
const toBranchForm: AddressForm = {
  ...EMPTY_FORM,
  carrier: 'intl',
  countryCode: 'PL',
  intlCity: 'Warsaw',
  intlCityId: '22326',
  intlBranch: '№04/2',
  intlBranchId: '7'
};
ok('у відділення без вулиці й індексу — проходить', checkAddress(toBranchForm) === null);
ok(
  'набраний руками пункт не приймається',
  checkAddress({ ...toBranchForm, intlBranchId: '' })?.key === 'addr.pickFromList'
);
ok(
  'для Німеччини питаємо адресу реєстрації',
  checkAddress({ ...toBranchForm, countryCode: 'DE' })?.field === 'regCity'
);

const intlAddr = fromForm({ ...intlForm, state: 'IL', flat: 'apt 5' });
ok(
  'закордонна адреса дублює місто й вулицю в city/branch',
  intlAddr.city === 'Chicago' && intlAddr.branch === 'Main St 123, apt 5',
  JSON.stringify({ city: intlAddr.city, branch: intlAddr.branch })
);
ok('назва країни підставляється за кодом', intlAddr.intl?.country === 'США', intlAddr.intl?.country);

const branchAddr = fromForm(toBranchForm);
ok(
  'у відділення в branch іде сам пункт, а не вулиця',
  branchAddr.branch === '№04/2' && !branchAddr.intl?.street,
  JSON.stringify({ branch: branchAddr.branch, street: branchAddr.intl?.street })
);

/* Адреса має пережити цикл «зберегли → відкрили форму знову» */
const round = toForm(intlAddr);
ok(
  'адреса відновлюється у форму без втрат',
  round.countryCode === 'US' && round.state === 'IL' && round.zip === '60601' &&
    round.street === 'Main St' && round.building === '123' && round.flat === 'apt 5' &&
    round.intlMode === 'address',
  JSON.stringify(round)
);
const roundBranch = toForm(branchAddr);
ok(
  'вибір відділення теж повертається у форму',
  roundBranch.intlMode === 'branch' && roundBranch.intlBranchId === '7' && roundBranch.intlCityId === '22326',
  JSON.stringify(roundBranch)
);

/* Старі записи квартиру тримали в extra — вони мусять читатись */
const legacySaved = toForm({
  carrier: 'Міжнародна доставка',
  carrierId: 'intl',
  city: 'Lisboa',
  intl: { countryCode: 'PT', country: 'Португалія', city: 'Lisboa', street: 'Rua A 5', extra: 'apt 2', zip: '1000' }
} as never);
ok(
  'стара адреса читається: квартира з extra, режим — адресний',
  legacySaved.flat === 'apt 2' && legacySaved.intlMode === 'address',
  JSON.stringify({ flat: legacySaved.flat, mode: legacySaved.intlMode })
);

const otherBack = toForm(fromForm({ ...EMPTY_FORM, carrier: 'intl', countryCode: 'other', countryOther: 'Portugal', intlCity: 'Lisboa', intlMode: 'address', street: 'Rua A', building: '5', zip: '1000' }));
ok('країна поза списком повертається в своє поле', otherBack.countryOther === 'Portugal', otherBack.countryOther);

/* ---------- Покупець ---------- */

ok('без імені замовлення не збирається', checkCustomer({ name: '', phone: '+380971112233', email: '' })?.field === 'name');
ok('короткий телефон не проходить', checkCustomer({ name: 'Тарас', phone: '123', email: '' })?.field === 'phone');
ok('крива пошта не проходить', checkCustomer({ name: 'Тарас', phone: '+380971112233', email: 'ой' })?.field === 'email');
ok('без пошти замовлення не збирається — на неї йде підтвердження',
   checkCustomer({ name: 'Тарас', phone: '+380971112233', email: '' })?.field === 'email');
ok('із поштою збирається',
   checkCustomer({ name: 'Тарас', phone: '+380971112233', email: 'taras@example.com' }) === null);

const customer: Customer = {
  name: 'Тарас Шевченко',
  phone: '+380971112233',
  email: 'taras@example.com',
  ...fromForm(npForm),
  comment: 'Подзвоніть після 18:00',
  confirm: { method: 'messenger', messenger: 'telegram', phoneMode: 'other', altPhone: '+380509998877', telegram: 'taras' }
};

/* ---------- Саме замовлення ---------- */

const order = buildOrder({
  c,
  lines,
  customer,
  subtotal,
  discount: 100,
  promoCode: 'TEST100',
  now: new Date('2026-08-09T10:30:00Z'),
  t
});

ok('номер має формат дати', /^R-260809-\d{3}$/.test(order.num), order.num);
ok('разом = сума мінус знижка', order.total === subtotal - 100, `${subtotal} − 100 = ${order.total}`);

const setItem = order.items.find((i) => i.id === set.id)!;
ok('позиції мають назви, а не лише артикули', order.items.every((i) => i.name && i.name !== i.id));
ok('позиції мають категорію', order.items.every((i) => !!i.category), order.items.map((i) => i.category).join(' | '));
ok(
  'складники комплекту збережені з назвами й категоріями',
  !!setItem.parts?.length && setItem.parts.every((x) => x.name !== x.id && !!x.category),
  JSON.stringify(setItem.parts)
);

ok('адреса в один рядок', addressLine(customer) === 'Нова Пошта, Львів, Відділення №1: вул. Городоцька, 359', addressLine(customer));
ok(
  'рядок підтвердження бере запасний номер і логін',
  confirmLine(customer, t) === 'Telegram · +380509998877 · @taras',
  confirmLine(customer, t)
);

const msg = buildMessage(order, t);
ok('у повідомленні є номер', msg.includes('Замовлення №' + order.num));
/* Найдорожча помилка в тексті — сума. Лист і Telegram мають
   називати рівно те число, що стоїть у замовленні: 14.08.2026
   доставку тут додавали вдруге, і покупець читав «1 960 грн»
   там, де в адмінці було 1 420. */
ok('сума в повідомленні дорівнює сумі замовлення',
   msg.includes('Разом: ' + fmt(order.total) + ' грн'),
   msg.split('\n').find((l) => l.startsWith('Разом')) || '');
ok('у повідомленні є промокод і знижка', msg.includes('Промокод TEST100: −100 грн'), msg.split('\n').find((l) => l.includes('Промокод')) || '');
ok('у повідомленні є склад комплекту з відступом', /\n {6}– /.test(msg));
ok('у повідомленні є доставка', msg.includes('🚚 Нова Пошта, Львів'));
ok('у повідомленні є коментар', msg.includes('💬 Подзвоніть після 18:00'));

/* Номер має бути унікальним у межах дня — перевіряємо, що
   випадкова частина справді змінюється */
const nums = new Set(Array.from({ length: 50 }, () => orderNumber(new Date())));
ok('номери не повторюються', nums.size > 40, `унікальних: ${nums.size} з 50`);

/* ---------- Знижка проти правил бази ----------
   Правило звіряє знижку з `subtotal * value / 100`, порахованим
   ЦІЛОЧИСЕЛЬНО. Якщо клієнт дасть хоч на гривню більше, увесь
   запис буде відхилено — і замовлення просто не створиться. */

const { promoCheck } = await import('../lib/promo.ts');

function ruleAllows(subtotal: number, percent: number): number {
  // те саме ділення, що в Firestore Rules: цілі числа, дріб відкидається
  return Math.trunc((subtotal * percent) / 100);
}

let overRule = 0;
let worst = '';
for (const percent of [5, 7, 10, 15, 20, 33]) {
  for (let sub = 101; sub <= 4000; sub += 7) {
    const res = promoCheck(
      { code: 'X', type: 'percent', value: percent, scope: 'all' },
      [{ id: 'A', category: 'c', categories: ['c'], price: sub, qty: 1, sale: false }]
    );
    const mine = res.discount ?? 0;
    if (mine > ruleAllows(sub, percent)) {
      overRule++;
      if (!worst) worst = `${percent}% від ${sub} грн: клієнт ${mine}, правило ${ruleAllows(sub, percent)}`;
    }
  }
}
ok('відсоткова знижка ніколи не більша за дозволену правилом', overRule === 0,
   overRule ? `перевищень: ${overRule}, напр. ${worst}` : 'перевірено 3336 комбінацій');

/* ---------- Набір полів проти правил бази ----------
   Правило orderKeysOk() пускає лише перелічені ключі. Зайвий —
   і ВЕСЬ запис відхиляється: замовлення просто не створиться. */

/* Обидва переліки — справжні: дозволене читаємо з самих правил, а
   поля дає та сама функція, якою пише createOrder. Переписані
   руками копії тут уже розійшлися з кодом і мовчали. */
const rulesText = readFileSync(new URL('../../firebase/firestore.rules', import.meta.url), 'utf8');
const ALLOWED_ORDER_KEYS = [
  ...(rulesText.match(/function orderKeysOk\(\)[\s\S]*?hasOnly\(\[([\s\S]*?)\]\)/)?.[1] ?? '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '')
    .matchAll(/'([^']+)'/g)
].map((m) => m[1]);
ok('перелік дозволених полів прочитано з правил', ALLOWED_ORDER_KEYS.includes('payInvoiceId'),
   String(ALLOWED_ORDER_KEYS.length));

const siteDoc = orderDoc({ ...order, payInvoiceId: 'inv' } as NewOrder, { uid: 'u', trackKey: 'k' });
const SITE_ORDER_KEYS = [...Object.keys(siteDoc), 'created'];

const extraKeys = SITE_ORDER_KEYS.filter((k) => !ALLOWED_ORDER_KEYS.includes(k));
ok('сайт не пише полів поза правилами', !extraKeys.length, extraKeys.join(', ') || 'зайвих немає');
ok('знижка в документі розкладена: без цього база відхиляє знижку рівня',
   siteDoc.promoOff === order.promoOff && siteDoc.loyaltyOff === order.loyaltyOff &&
   siteDoc.loyaltyLevel === order.loyaltyLevel && siteDoc.promoOff !== undefined);
ok('порожніх полів у документі немає',
   !('payInvoiceId' in orderDoc(order as NewOrder)) && orderDoc(order as NewOrder).uid === null);

/* Які правила опубліковані, код не знає. Відхилили нову форму —
   мусить піти стара, та сама, що писалась раніше. */
{
  const tries: Record<string, unknown>[] = [];
  const strict = async (x: Record<string, unknown>) => {
    tries.push(x);
    if ('loyaltyOff' in x) throw Object.assign(new Error('ні'), { code: 'permission-denied' });
    return 'id';
  };
  const id = await writeOrderDoc(strict, siteDoc);
  const split = ['promoOff', 'loyaltyOff', 'loyaltyLevel'];
  ok('старі правила: повтор без нових полів проходить', id === 'id' && tries.length === 2);
  ok('у повторі зникли рівно три поля',
     Object.keys(siteDoc).filter((k) => !(k in tries[1])).sort().join() === split.slice().sort().join());

  let calls = 0;
  const offline = () => {
    calls++;
    return Promise.reject(Object.assign(new Error('обрив'), { code: 'unavailable' }));
  };
  const lost = await writeOrderDoc(offline, siteDoc).then(() => false, () => true);
  ok('обрив звʼязку не повторюємо — вийшло б два замовлення', lost && calls === 1);
}

/* Відповідь загубилась, SDK надіслав документ удруге. Замовлення в
   базі, і другого писати не можна — а null тут саме це й означав би:
   форма вирішила б, що запис не вдався. */
{
  const warn = console.warn;
  const heard: string[] = [];
  console.warn = (x: unknown) => void heard.push(String(x));
  const echo = () => Promise.reject(Object.assign(new Error('є'), { code: 'already-exists' }));
  let calls = 0;
  const id = await writeOrderDoc(() => (calls++, echo()), siteDoc).catch(() => null);
  ok('«уже існує» — це наш запис, а не невдача', id === order.num && calls === 1, String(id));
  let step = 0;
  const later = await writeOrderDoc(
    () => (step++ ? echo() : Promise.reject(Object.assign(new Error('ні'), { code: 'permission-denied' }))),
    siteDoc
  ).catch(() => null);
  ok('те саме на повторі у старій формі', later === order.num && step === 2, String(later));
  console.warn = warn;
  ok('і в консолі про це сказано', heard.length === 2 && heard[0].includes(order.num));

  const src = readFileSync(new URL('../lib/firebase.ts', import.meta.url), 'utf8');
  ok('createOrder повертає саме цю відповідь', /unlessDied\(\s*d,\s*writeOrderDoc\(/.test(src) && src.includes('return got === DIED ? undefined : got;'));
}

/* База відхилила знижку: замовлення лягає без неї, а нотатка каже
   менеджерові, чому рахунок у банку інший. */
{
  const cut = {
    ...order, promoOff: 60, loyaltyOff: 40, loyaltyLevel: 3, shipping: 90, payInvoiceId: 'inv',
    total: order.subtotal - 100 + 90
  };
  const bare = withoutDiscount(cut, cut.total, t);
  const doc = orderDoc(bare as NewOrder);
  ok('знижки в документі не лишилось',
     [doc.discount, doc.promoOff, doc.loyaltyOff, doc.loyaltyLevel].every((x) => x === 0) && doc.promoCode === '');
  ok('доставка на місці, сума = товари + доставка',
     doc.shipping === 90 && doc.total === order.subtotal + 90 && doc.payInvoiceId === 'inv', String(doc.total));
  const note = `Знижка −100 грн не записалась у замовлення. Рахунок у банку — ${fmt(cut.total)} грн, уже з нею.`;
  ok('нотатка в картці називає знижку й рахунок', doc.note === note, String(doc.note));
  ok('те саме в тексті замовлення',
     !!bare.message?.includes(`Разом: ${fmt(order.subtotal + 90)} грн\n⚠️ ${note}`) && !bare.message.includes('Промокод'));
  ok('рахунку немає — суми не вигадуємо', withoutDiscount(cut, 0, t).note === 'Знижка −100 грн не записалась у замовлення.');
  ok('рахунок на іншу суму — «уже з нею» не кажемо',
     withoutDiscount(cut, 1234, t).note === `Знижка −100 грн не записалась у замовлення. Рахунок у банку — ${fmt(1234)} грн.`);
  /* Частину закрив сертифікат — у банку лише доплата */
  const mixed = { ...cut, customer: { ...cut.customer, gift: { code: 'RG-4K7PM-9QXTD', off: 200 } } };
  ok('із сертифікатом рахунок звіряємо з доплатою, а не з усією сумою',
     !!withoutDiscount(mixed, cut.total - 200, t).note?.endsWith('уже з нею.') &&
     !withoutDiscount(mixed, cut.total, t).note?.endsWith('уже з нею.'));
  ok('у звичайному замовленні нотатки немає', !('note' in siteDoc) && !order.message?.includes('⚠️'));

  /* Лист і Telegram складає воркер — справжнім кодом із того самого тіла */
  const src = readFileSync(new URL('../../worker/worker.js', import.meta.url), 'utf8');
  const { orderText, letterHTML } = (
    await import('data:text/javascript;base64,' + Buffer.from(src + '\nexport const __t = { orderText, letterHTML };').toString('base64'))
  ).__t as Record<string, (d: unknown) => string>;
  const body = workerBody(bare, 'uk', t);
  ok('Telegram каже те саме, що база', orderText(body).includes(`💰 Разом: ${body.total}\n⚠️ ${note}`) && !orderText(body).includes('Знижка: '));
  ok('лист теж', letterHTML(body).includes(note) && letterHTML(body).includes(body.total));
  ok('розмітку в листі екрановано', !letterHTML({ ...body, note: '<b>' }).includes('<b>'));
  const usual = workerBody(order, 'uk', t);
  ok('без нотатки зайвого рядка немає', !orderText(usual).includes('⚠️'));

  const form = readFileSync(new URL('../components/CheckoutForm.tsx', import.meta.url), 'utf8');
  ok('форма повторює без знижки, якщо вона була', /order\.discount > 0\s*\? withoutDiscount\(order, bill\.ok \? bill\.amount : 0, t\)/.test(form));
}

/* Повтор без доставки: сума мусить перерахуватись разом із полем */
{
  const paid = { ...order, shipping: 90, total: order.subtotal - order.discount + 90 };
  const bare = withoutShipping(paid, '≈90 грн', t);
  ok('без доставки сума = товари − знижка',
     bare.shipping === 0 && bare.total === bare.subtotal - bare.discount, String(bare.total));
  ok('і текст називає ту саму суму',
     !!bare.message?.includes('Разом: ' + fmt(bare.total) + ' грн') && bare.message.includes('Доставка: ≈90 грн'));
}

/* Розміри, яких у товару немає, показувати не можна: перекреслені
   XS і XL читаються як «закінчились», і покупець чекає на них
   замість того, щоб узяти свій. */
{
  const sized = { id: 'X', name: 'X', price: 1, category: 'c', sizes: ['L', 'S'] } as never;
  const list = productSizes(sized);
  ok('показуємо лише розміри товару', list.join(',') === 'S,L', list.join(','));
  ok('порядок сталий, від меншого до більшого', list[0] === 'S');

  const legacy = { id: 'Y', name: 'Y', price: 1, category: 'c' } as never;
  ok('товару без сітки лишається вся — це найперші записи',
     productSizes(legacy).join(',') === ALL_SIZES.join(','));
}

/* Безкоштовна доставка й хто платить перевізникові.

   Для покупця це «доставка 0 грн», для магазину — рахунок від
   перевізника. Саме тут і губилось: у замовленні shipping нуль,
   тож накладна за звичкою виписувалась на отримувача, і людина
   платила за те, що їй пообіцяли безкоштовно. */
{
  const mk = (items: object[], shipping = 0) =>
    ({ _id: 'x', num: 'R', total: 0, shipping, items } as never);

  /* У замовленні лежить НАЗВА категорії — «Бріфи», а не «briefs»:
     саме її бачив покупець у листі. Тому поріг рахується не за
     тим, що записано в позиції, а за каталогом: шукаємо товар за
     артикулом і беремо його справжню категорію. Без цього поріг
     не спрацьовував ніколи. */
  const cat = {
    products: [{ id: 'A', name: 'A', price: 900, category: 'briefs' }],
    categories: [{ id: 'briefs', title: 'Бріфи' }, { id: 'home-collection', title: 'Home Collection' }]
  } as never;

  const titled = mk([{ id: 'A', category: 'Бріфи', price: 900, qty: 2 }]);
  ok('категорія береться з каталогу за артикулом', freeShipOf(titled, cat).reached === true);
  /* Товар могли прибрати з каталогу — тоді перекладаємо назву
     назад у код за переліком категорій. */
  const gone = mk([{ id: 'ZZZ', category: 'Бріфи', price: 900, qty: 2 }]);
  ok('зниклий товар упізнається за назвою категорії', freeShipOf(gone, cat).reached === true);
  /* Не набрали порога — доставку платить отримувач у відділенні,
     і картка мусить сказати, скількох гривень забракло: менеджер
     ще на звʼязку з покупцем. */
  const short = freeShipOf(mk([{ id: 'A', category: 'Бріфи', price: 620, qty: 2 }]), cat);
  ok('нижче порога — не безкоштовно', short.reached === false);
  ok('видно, скільки бракує до безкоштовної', short.need === 260 && short.sum === 1240);

  /* Поріг ЗАМОРОЖЕНИЙ у мить оформлення. Магазин змінить його
     завтра — замовлення від цього не змінюється: покупець
     оформив його за правилом, яке бачив того дня.

     Те саме правило, що й із собівартістю: нова партія міняє
     майбутнє, а не минуле. */
  const shop = { ...(cat as object), freeFrom: 3000 } as never;
  /* Замовлення на 1600 грн білизни. Магазин уже підняв поріг до
     3000 — але в мить оформлення діяло 1500. */
  const froze = (from: number) =>
    ({
      _id: 'f', num: 'R', total: 1600, shipping: 0,
      items: [{ id: 'A', category: 'Бріфи', price: 800, qty: 2 }],
      customer: { freeFrom: from }
    }) as never;

  ok('замовлення памʼятає свій поріг', freeShipOf(froze(1500), shop).reached === true);
  ok('і скільки бракувало — теж за ним', freeShipOf(froze(1500), shop).need === 0);

  /* А те, що оформили вже після зміни, живе за новим. */
  ok('нове замовлення — за новим порогом', freeShipOf(froze(3000), shop).reached === false);
  ok('і бракує рахується від нього', freeShipOf(froze(3000), shop).need === 1400,
     String(freeShipOf(froze(3000), shop).need));

  /* Замовлення, оформлені до появи заморожування, свого числа не
     мають. Але історія знає, що тоді діяло, — і саме заради цього
     її й ведуть. Підставити такому замовленню СЬОГОДНІШНІЙ поріг
     означало б збрехати рівно там, де людина шукає правду. */
  const withLog = {
    ...(cat as object),
    freeFrom: 3000,
    freeLog: [
      { at: '2026-08-17T12:00:00.000Z', value: 3000 },
      { at: '2026-08-01T12:00:00.000Z', value: 1500 }
    ]
  } as never;

  const old14 = {
    _id: 'o', num: 'R', total: 1600, shipping: 0, date: '2026-08-14T10:00:00.000Z',
    items: [{ id: 'A', category: 'Бріфи', price: 800, qty: 2 }],
    customer: {}
  } as never;
  ok('замовлення бере поріг свого дня з історії', freeShipOf(old14, withLog).reached === true);
  ok('і бракує рахується від нього', freeShipOf(old14, withLog).need === 0);

  /* Те, що оформили після зміни, живе за новим — теж із історії. */
  const new18 = {
    _id: 'n', num: 'R', total: 1600, shipping: 0, date: '2026-08-18T10:00:00.000Z',
    items: [{ id: 'A', category: 'Бріфи', price: 800, qty: 2 }],
    customer: {}
  } as never;
  ok('пізніше замовлення — за новим порогом', freeShipOf(new18, withLog).reached === false);

  /* Заморожене число сильніше за історію: воно і є тим, що
     покупець бачив на сайті тієї хвилини. */
  const argued = {
    _id: 'f', num: 'R', total: 1600, shipping: 0, date: '2026-08-14T10:00:00.000Z',
    items: [{ id: 'A', category: 'Бріфи', price: 800, qty: 2 }],
    customer: { freeFrom: 9000 }
  } as never;
  ok('заморожене сильніше за історію', freeShipOf(argued, withLog).reached === false);

  /* Замовлення давніше за весь журнал: історія про той час не
     каже нічого, тож беремо типове число, а не теперішнє. */
  const ancient = {
    _id: 'a', num: 'R', total: 1600, shipping: 0, date: '2026-07-01T10:00:00.000Z',
    items: [{ id: 'A', category: 'Бріфи', price: 800, qty: 2 }],
    customer: {}
  } as never;
  ok('давніше за журнал — типове число', freeShipOf(ancient, withLog).reached === true);

  /* Історії немає зовсім — беремо теперішній: іншого джерела
     просто не існує. */
  const before = mk([{ id: 'A', category: 'Бріфи', price: 800, qty: 2 }]);
  ok('без історії — теперішній поріг', freeShipOf(before, shop).reached === false);

  ok('чужа назва порога не набирає',
     freeShipOf(mk([{ id: 'ZZZ', category: 'Home Collection', price: 9000, qty: 1 }]), cat).reached === false);

  const big = mk([{ id: 'A', category: 'briefs', price: 900, qty: 2 }]);
  const small = mk([{ id: 'A', category: 'briefs', price: 550, qty: 1 }]);
  const candles = mk([{ id: 'C', category: 'home-collection', price: 3000, qty: 1 }]);

  ok('поріг рахується сумою білизни', freeShipOf(big).reached === true);
  ok('і не дотягує там, де мало', freeShipOf(small).reached === false);
  ok('видно, скільки не вистачило', freeShipOf(small).need === 950, String(freeShipOf(small).need));
  /* Свічки на три тисячі безкоштовної доставки не дають: поріг
     саме по білизні, і кошик із дифузора його не набирає. */
  ok('інші категорії поріг не набирають', freeShipOf(candles).reached === false);

  ok('оплачене замовлення понад поріг — платимо ми',
     payerOf(big, true) === 'Sender');
  /* Неоплачене — ще ні: обіцянка діє при повній передоплаті. */
  ok('неоплачене — платить отримувач', payerOf(big, false) === 'Recipient');
  ok('нижче порога — теж отримувач', payerOf(small, true) === 'Recipient');
  /* А якщо доставку вже оплатили в замовленні, то платимо ми
     незалежно від суми: ці гроші вже в нас. */
  ok('оплачена доставка в сумі — платимо ми',
     payerOf(mk([{ id: 'A', category: 'briefs', price: 300, qty: 1 }], 137), false) === 'Sender');
}

/* Промокод і програма лояльності.

   Два обмеження, яких раніше не було, і обидва — про гроші.

   Рівні: у четвертого рівня вже свої пʼятнадцять відсотків, і код
   зверху віддає чверть ціни тому, хто й так купує.

   Ліміт на людину: публічний код без загального ліміту вигорає за
   годину, а з лімітом дістається першим десятьом. Обмеження на
   одного покупця лишає код живим для всіх. */
{
  const goods = [{ id: 'A', price: 1000, qty: 1 }];
  const base = { code: 'X', type: 'percent' as const, value: 10, scope: 'all' as const };

  const at = (promo: object, who?: { level?: number; used?: number }) =>
    promoCheck(promo as never, goods as never, null, 'petro@ukr.net', who);

  ok('без обмежень код діє на всіх', at(base).ok && at(base, { level: 4 }).ok);

  const forNew = { ...base, levels: [1, 2] };
  ok('код для перших рівнів діє на другому', at(forNew, { level: 2 }).ok);
  ok('і не діє на четвертому', at(forNew, { level: 4 }).reason === 'wrong_level');
  /* Гість рівня не має. Виключати його разом із четвертим було б
     помилкою: він якраз той, кого код і має привести. */
  ok('гостю код для нових не заборонено', at(forNew, { level: 0 }).ok);

  const members = { ...base, guests: false };
  ok('код лише для учасників гостю не дається',
     at(members, { level: 0 }).reason === 'members_only');
  ok('а учаснику — так', at(members, { level: 1 }).ok);

  const once = { ...base, perUser: 1 };
  ok('перший раз спрацьовує', at(once, { level: 1, used: 0 }).ok);
  ok('другий — уже ні', at(once, { level: 1, used: 1 }).reason === 'used_up');
  /* Різниця з «вичерпано» не косметична: код живий, вичерпала
     його саме ця людина. Сказати «код більше не діє» було б
     неправдою, і покупець переказав би її друзям. */
  ok('це не те саме, що загальне вичерпання',
     at(once, { level: 1, used: 1 }).reason !== 'exhausted');
  ok('і скільки саме дозволено — сказано',
     at(once, { level: 1, used: 1 }).perUser === 1);

  ok('старий код без нових полів працює як працював',
     at({ code: 'OLD', value: 10 }, { level: 3, used: 5 }).ok);
}

/* Кошик, який бачить покупець на сторінці банку.

   Фото там не прикраса: рахунок на кілька тисяч гривень із
   чотирма сірими квадратами замість товару виглядає як чужий, і
   саме на цьому кроці людина найчастіше передумує. Але фото
   ніколи не варте незробленої оплати — тому в рахунку мусить
   лишатись відхід: не прийняв банк кошик із картинками, шлемо
   без них. Банк уже одного разу відкидав кошик мовчки, і ціна
   тієї помилки — місяці неоплачених міжнародних замовлень. */
{
  const src = readFileSync(new URL('../../worker/worker.js', import.meta.url), 'utf8');
  ok('воркер кладе фото в кошик банку', /if \(l\.icon\) row\.icon = l\.icon/.test(src));
  ok('фото беруться з каталогу, а не з запиту', /icon: firstImage\(p\)/.test(src));
  ok('на відмову банку рахунок повторюється без фото',
     /delete copy\.icon/.test(src) && /basket\.some\(\(x\) => x\.icon\)/.test(src));
}

/* Ручне замовлення — той самий документ, і перевіряти його треба
   тим самим набором. Саме тому, що набір полів ручного замовлення
   не перевіряв ніхто, воно роками лягало в базу без subtotal — а
   без нього програма лояльності бачить покупку нульовою й мовчки
   не дає балів ні при «Виконано», ні при зарахуванні історії. */
{
  const src = readFileSync(new URL('../lib/admin/orders.ts', import.meta.url), 'utf8');
  const doc = (src.match(/const order: OrderDoc = \{([\s\S]*?)\n  \};/) || [])[1] || '';
  const has = (k: string) => new RegExp('(^|\\n)\\s*' + k + ':').test(doc);
  const missing = ['num', 'date', 'items', 'subtotal', 'discount', 'shipping', 'total', 'email', 'status']
    .filter((k) => !has(k));
  ok('ручне замовлення пише ті самі гроші, що й сайт', !missing.length,
     missing.length ? 'немає: ' + missing.join(', ') : 'усі поля на місці');
}


/* ---------- Доставка й сума замовлення ----------
   Сума — це те, що покупець винен магазину. Коли доставку платить
   він разом із замовленням, вона в суму входить; коли платить у
   відділенні — shipping дорівнює нулю, а ціна лишається довідковим
   рядком. Перевіряється саме те, що йде в базу. */

{
  const mkOrder = buildOrder({
    c: { products: [], stock: {} } as never,
    lines: [],
    customer: { name: 'Тест', phone: '+380' } as never,
    subtotal: 1250,
    discount: 0,
    promoCode: '',
    shipping: 540,
    now: new Date(),
    t: (k: string) => k
  });
  ok('доставка лежить окремим полем', mkOrder.shipping === 540, String(mkOrder.shipping));
  ok('і входить у суму, коли її платить покупець',
     mkOrder.total === 1790, String(mkOrder.total));

  /* Платить у відділенні — тоді в замовленні доставки немає
     зовсім, лише довідковий рядок. */
  const atBranch = buildOrder({
    c: { products: [], stock: {} } as never,
    lines: [],
    customer: { name: 'Тест', phone: '+380' } as never,
    subtotal: 1250,
    discount: 0,
    promoCode: '',
    shipping: 0,
    shippingNote: '≈540 грн, оплата у відділенні',
    now: new Date(),
    t: (k: string) => k
  });
  ok('оплата у відділенні суми не змінює', atBranch.total === 1250, String(atBranch.total));

  ok('знижка віднімається до доставки',
     buildOrder({
       c: { products: [], stock: {} } as never, lines: [],
       customer: { name: 'Т', phone: '+380' } as never,
       subtotal: 1000, discount: 100, promoCode: 'X', shipping: 50,
       now: new Date(), t: (k: string) => k
     }).total === 950);
}

/* ---------- В адресі немає дірок ----------
   Firestore відмовляється приймати документ, у якому хоч одне
   значення undefined, — і відмовляє всім документом одразу, без
   пояснень. Саме так 14.08.2026 зникло міжнародне замовлення:
   країні не потрібні митні дані, і поле reg лишалось undefined.

   Перевіряємо обидві гілки: країну, якій ці дані потрібні, і
   країну, якій ні. */
{
  const holes = (value: unknown, path = ''): string[] => {
    if (value === undefined) return [path || '(корінь)'];
    if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
    return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) =>
      holes(v, path ? path + '.' + k : k)
    );
  };

  const toPoland = fromForm({ ...intlForm, countryCode: 'PL', state: 'Masovian' });
  ok('адреса без митних даних не має порожніх полів',
     holes(toPoland).length === 0, holes(toPoland).join(', ') || 'дірок немає');

  const toStates = fromForm({ ...intlForm, countryCode: 'US', state: 'IL', regCity: 'Chicago' });
  ok('адреса з митними даними теж',
     holes(toStates).length === 0, holes(toStates).join(', ') || 'дірок немає');
}

/* ============================================================
   ЗАМКИ СТАТУСУ
   ------------------------------------------------------------
   Накладна й перевізник рухають замовлення вперед і не дають
   відкотити його назад. Перевіряємо саме межі: де замок ще не
   стоїть, де вже стоїть і де його не буває ніколи.
   ============================================================ */
{
  const noTtn = { ttn: '', status: 'confirmed' as const };
  const withTtn = { ttn: '20450000000000', status: 'packing' as const };
  const moving = { code: '5' }; // «прямує до міста одержувача»
  const created = { code: '1' }; // накладну оформили, посилки ще немає

  ok('без накладної назад можна', statusLock(noTtn, null, 'confirmed') === null);
  ok('накладна є — у «Підтверджено» вже не можна',
     statusLock(withTtn, null, 'confirmed') !== null,
     String(statusLock(withTtn, null, 'confirmed')));
  ok('накладна є — у «Нове» теж не можна', statusLock(withTtn, null, 'new') !== null);
  ok('накладна є — «Підготовка» лишається доступною',
     statusLock(withTtn, created, 'packing') === null);
  ok('накладна є — «Відправлено» доступне', statusLock(withTtn, created, 'shipped') === null);

  ok('перевізник узяв — «Підготовка» вже замкнена',
     statusLock(withTtn, moving, 'packing') !== null,
     String(statusLock(withTtn, moving, 'packing')));
  ok('перевізник узяв — «Відправлено» лишається',
     statusLock(withTtn, moving, 'shipped') === null);
  ok('перевізник узяв — «Виконано» лишається',
     statusLock(withTtn, moving, 'done') === null);
  /* Найважливіший виняток: від замовлення відмовляються і тоді,
     коли посилка вже їде. Замкнути цей вихід — значить лишити
     менеджера без жодного. */
  ok('скасувати можна завжди', statusLock(withTtn, moving, 'cancelled') === null);

  ok('мовчання трекера — не привід замикати', carrierHasIt(null) === false);
  ok('порожній код — не привід замикати', carrierHasIt({ code: '' }) === false);
  ok('накладна створена — посилка ще в нас', carrierHasIt(created) === false);
  ok('помилковий номер — теж не привід', carrierHasIt({ code: '3' }) === false);
  ok('посилка в дорозі — перевізник її має', carrierHasIt(moving) === true);
  ok('лежить у відділенні — перевізник її має', carrierHasIt({ code: '7' }) === true);
  ok('отримано — перевізник її мав', carrierHasIt({ code: '9' }) === true);
  ok('повертається — перевізник її мав',
     carrierHasIt({ code: '102' }) === true, parcelState('102'));

  /* Замовлення з накладною не має губитись у «дорозі»: посилка
     ще лежить у нас на столі, і справа за нею — віднести. */
  const packTask = nextTask(
    { num: 'R-1', status: 'packing', ttn: '20450000000000' } as never,
    created,
    new Date()
  );
  ok('замовлення в підготовці стоїть у смузі «зібрати й відправити»',
     packTask?.band === 'pack', String(packTask?.band) + ' · ' + String(packTask?.why));
}

/* ---------- Знижку змінили руками ---------- */
{
  const prev = { _id: 'x', num: 'R-1', discount: 150, promoOff: 100, loyaltyOff: 50, loyaltyLevel: 2, customer: {} } as never;
  const draft = (discount: number) =>
    ({ items: [], discount, shipping: 0, promoCode: '', customer: { name: 'О', phone: '1' }, subtotal: 1000, total: 1000 - discount }) as never;
  const parts = (discount: number) => {
    const o = editedOrder(prev, draft(discount), 'Сайт');
    return [o.promoOff, o.loyaltyOff, o.loyaltyLevel].join();
  };
  ok('знижку змінили — її поділ сходиться з новою', parts(200) === '200,0,0', parts(200));
  ok('знижку прибрали — рівня теж немає', parts(0) === '0,0,0', parts(0));
  ok('знижки не чіпали — поділ той самий', parts(150) === '100,50,2', parts(150));
  const old = editedOrder({ _id: 'x', discount: 150, customer: {} } as never, draft(150), 'Сайт');
  ok('давнє замовлення без поділу його не отримує', !('promoOff' in old));
  const src = readFileSync(new URL('../lib/admin/orders.ts', import.meta.url), 'utf8');
  ok('і в базу поділ теж іде', src.includes('loyaltyLevel: updated.loyaltyLevel'));
}

/* ---------- Перехід у банк ----------
   Покупець іде зі сторінки, щойно замовлення записане. Звичайний
   запит браузер тоді обриває — і магазин бачив «ОПЛАЧЕНО», не
   почувши про саме замовлення. */
{
  const seen: { keepalive?: boolean; size: number }[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (_: unknown, init: RequestInit) => {
    seen.push({ keepalive: init.keepalive, size: new TextEncoder().encode(String(init.body)).length });
    return Response.json({ ok: true, email: { ok: true }, telegram: { ok: true, sent: 1, total: 1 } });
  }) as typeof fetch;
  const url = { workerUrl: 'https://worker.test' };
  await orderPlaced(url, order, 'uk', t);
  const huge = { ...order, items: Array.from({ length: 400 }, () => ({ ...order.items[0], name: 'Річ'.repeat(60) })) };
  await orderPlaced(url, huge, 'uk', t);
  globalThis.fetch = real;
  ok('запит про замовлення переживає перехід у банк', seen[0].keepalive === true);
  ok('завеликий для keepalive — звичайний, а не жодного', seen[1].size > 65_536 && seen[1].keepalive === false,
     seen[1].size + ' байтів');
}

/* ---------- Листи з адмінки ----------
   Накладну й промокод воркер приймає лише з ключем адміністратора.
   Старий воркер зайвого поля не помічає. */
{
  const seen: { type?: string; key?: string }[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (_: unknown, init: RequestInit) => {
    seen.push(JSON.parse(String(init.body)));
    return Response.json({ ok: true });
  }) as typeof fetch;
  const url = { workerUrl: 'https://worker.test' };
  await sendTtn(url, 'ключ-адміна', { to: 'a@example.com', ttn: '20450000000000' });
  await sendPromoLetter(url, 'ключ-адміна', { to: 'a@example.com', code: 'VIP10', value: '10%' });
  globalThis.fetch = real;
  for (const [i, type, name] of [[0, 'ttn', 'лист із накладною'], [1, 'promo', 'лист із промокодом']] as const) {
    ok(name + ' несе ключ адміністратора', seen[i]?.type === type && seen[i]?.key === 'ключ-адміна');
  }
}

/* ---------- Друк ----------
   Замовлення в базу може записати будь-хто, і вмісту позицій
   правила бази не перевіряють. А вікно друку відкривається з
   правами адмінки: чужий тег у ньому виконався б від імені
   менеджера й дістався б ключа, яким повертають гроші. */
{
  const evil = '<img src=x onerror=alert(1)>';
  const sheet = (o: object) => printSheet(printOrders([o] as never, c));

  const html = sheet({
    num: evil, date: evil, status: evil, ttn: evil, total: evil,
    customer: { name: evil, phone: evil, email: evil, carrier: evil, city: evil, branch: evil, comment: evil },
    items: [{
      id: evil, name: evil, category: evil, size: evil, qty: evil, price: evil,
      parts: [{ id: evil, name: evil, category: evil, size: evil }]
    }]
  });
  const at = html.indexOf('<img');
  ok('друк: чужий тег у жодному полі не стає розміткою', at < 0,
     at < 0 ? '' : html.slice(Math.max(0, at - 30), at + 40));

  const fair = sheet({ num: 'R-1', status: 'new', total: 300, customer: {}, items: [{ id: 'X', name: 'Труси', size: 'M', qty: 3, price: 100 }] });
  ok('друк: кількість і сума на місці',
     fair.includes('<td class="n">3</td><td class="n">300 грн</td>'));
}

console.log('\n' + (failed ? `розбіжностей: ${failed}` : 'усе зійшлося'));
console.log('\n--- повідомлення в Telegram ---\n' + msg);
process.exit(failed ? 1 : 0);
