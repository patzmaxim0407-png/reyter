/* ============================================================
   REYTER — оплата карткою (Monobank)
   ------------------------------------------------------------
   Тут немає жодного секрету й жодної суми, якій можна вірити.
   Токен еквайрингу лежить у воркері, і суму рахунку рахує теж
   воркер: сайт лише каже, ЩО замовили, а скільки це коштує —
   вирішує той, хто має доступ до каталогу й до промокодів.

   Стан оплати ми не зберігаємо ніде. Щоразу питаємо банк: те,
   чого немає в нашій базі, неможливо ні підробити, ні
   розсинхронізувати з дійсністю.

   Номер рахунку (invoiceId) — не таємниця й не ключ: він лише
   вказує, ПРО ЩО питати. Дізнатись за ним можна рівно те, що
   покупець і так бачить на сторінці подяки.
   ============================================================ */

import { giftMoney, giftNormalize, type GiftKind, type GiftVia, type GiftWho } from './gift';
import { normalizeUrl } from './notify';
import type { MetaBrowserContext } from './meta';
import type { Lang } from './types';

/** Стан рахунку словами самого Monobank. */
export type PayState =
  | 'created' // рахунок виставлено, покупець ще не платив
  | 'processing' // банк обробляє
  | 'hold' // гроші заблоковано (у нас не використовується)
  | 'success' // оплачено
  | 'failure' // не вдалося
  | 'reversed' // повернуто
  | 'expired' // строк рахунку минув
  | ''; // невідомо

export interface PayStatus {
  ok: boolean;
  state: PayState;
  /** Скільки оплачено, грн. */
  amount: number;
  /** Чому не вдалося — словами банку. */
  why: string;
  at: string;
  error: string;
}

export interface PayInvoice {
  ok: boolean;
  invoiceId: string;
  pageUrl: string;
  amount: number;
  error: string;
  /** Банк каже: за це замовлення вже платили. Рахунку не буде —
   *  і це не помилка, а захист від подвійного списання. */
  paidAlready?: boolean;
  /** Платити карткою нічого: сертифікат закрив усю суму. Рахунку
   *  й адреси банку тоді немає, а ok — true. */
  paid: boolean;
  /** Що списано з сертифіката — словами воркера. У замовлення йде
   *  саме цей off, а не число з екрана.
   *
   *  Просили сертифікат, а поля немає й paidAlready не стоїть —
   *  рахунок виставлено на ПОВНУ суму: старий воркер про
   *  сертифікати не знає. Вести на таку оплату не можна. */
  gift?: GiftCharge;
  /** Відмова саме через сертифікат: рахунку немає. Причина — у
   *  reason, людський текст — в error. */
  giftError?: boolean;
  reason?: string;
  /** Сертифікат закриває все, але гроші лише ВІДКЛАДЕНО: спишуться
   *  запитом gift-take, коли замовлення вже записане. */
  covered?: boolean;
  /** З чого воркер порахував рахунок. Старий воркер цього не каже. */
  sums?: BillSums;
  /** Відповіді немає: запит міг і дійти. */
  lost?: boolean;
  /** Замовлення, яке хотіли замінити (replaces), уже оплачене — або
   *  за нього саме платять. Рахунку немає. */
  before?: { orderNum: string; paid: boolean };
  /** Цей номер замінено іншим: платити за ним нічого. */
  gone?: boolean;
}

/** Попередня спроба тієї самої людини, яку має замінити нова. Код
 *  доводить, що спроба її; спроба карткою коду не має. */
export interface Replaces {
  orderNum: string;
  code?: string;
}

export interface BillSums {
  /** Товари до знижок. */
  goods: number;
  /** Уся знижка: promoOff + loyalty. */
  discount: number;
  promoOff: number;
  loyalty: number;
  shipping: number;
}

/** Скільки чекаємо рахунку, якщо замовлення із сертифікатом. */
const GIFT_BILL_MS = 40_000;

function billSums(r: Record<string, unknown>): Pick<PayInvoice, 'covered' | 'sums'> {
  const sums = {
    goods: Number(r.goods), discount: Number(r.discount), promoOff: Number(r.promoOff) || 0,
    loyalty: Number(r.loyalty) || 0, shipping: Number(r.shipping)
  };
  return {
    ...(r.covered === true ? { covered: true } : {}),
    ...(r.goods !== undefined && Object.values(sums).every(Number.isFinite) ? { sums } : {})
  };
}

export interface GiftCharge {
  code: string;
  off: number;
  /** Скільки лишилось на балансі, грн. */
  left: number;
}

function billFate(r: Record<string, unknown>): Pick<PayInvoice, 'lost' | 'before' | 'gone'> {
  const b = r.reason === 'before' && r.before && typeof r.before === 'object' ? (r.before as Record<string, unknown>) : null;
  return {
    ...(r.lost === true ? { lost: true } : {}),
    ...(b ? { before: { orderNum: String(b.orderNum || ''), paid: b.paid === true } } : {}),
    ...(r.gone === true ? { gone: true } : {})
  };
}

function giftCharge(v: unknown): { gift?: GiftCharge } {
  if (!v || typeof v !== 'object') return {};
  const g = v as Record<string, unknown>;
  return { gift: { code: giftNormalize(g.code), off: giftMoney(g.off), left: giftMoney(g.left) } };
}

/** Позиція для рахунку. Ціни тут немає навмисно: її бере воркер
 *  із каталогу, інакше суму можна було б переписати в консолі. */
export interface PayLine {
  id: string;
  size?: string;
  qty: number;
}

/** Один запит до воркера. Не кидає ніколи: немає звʼязку — це
 *  така сама відповідь з ok: false. */
export async function ask(
  url: string,
  body: Record<string, unknown>,
  /** Довше не чекаємо, мс. Без межі — скільки чекає браузер. */
  ms?: number
): Promise<Record<string, unknown>> {
  const where = normalizeUrl(url);
  if (!where) return { ok: false, error: 'Не налаштовано адресу воркера' };
  const stop = ms ? new AbortController() : null;
  const timer = stop ? setTimeout(() => stop.abort(), ms) : undefined;
  try {
    const res = await fetch(where, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      ...(stop ? { signal: stop.signal } : {})
    });
    const data: unknown = await res.json();
    // null чи рядок замість обʼєкта — це не відповідь воркера
    if (!data || typeof data !== 'object') throw new Error('не обʼєкт');
    return data as Record<string, unknown>;
  } catch {
    // lost: запит міг дійти й виконатись — не знаємо, а не «не вийшло»
    return { ok: false, lost: true, error: 'Немає звʼязку з платіжним сервісом' };
  } finally {
    clearTimeout(timer);
  }
}

/** Виставити рахунок покупцеві. Повертає адресу сторінки оплати. */
export async function payCreate(
  workerUrl: string,
  input: {
    orderNum: string;
    items: PayLine[];
    promo?: string;
    shipping?: number;
    email?: string;
    phone?: string;
    meta?: MetaBrowserContext;
    lang?: Lang;
    /** Рахунки, які треба погасити: живими має лишатись рівно
     *  одне посилання на оплату. */
    previous?: string[];
    /** Підписаний Google токен покупця.
     *
     *  Ним воркер читає рівень лояльності — правами самого
     *  покупця, а не своїми. Це єдиний спосіб, у якому рівень
     *  неможливо підробити з браузера: у документ учасника пише
     *  лише адмінка, а токен підписує Google. Без токена знижки
     *  за рівнем у рахунку просто не буде — і покупець побачить
     *  у банку більшу суму, ніж у кошику. */
    idToken?: string;
    /** Чи застосовувати знижку за рівнем. Покупець вирішує сам. */
    loyalty?: boolean;
    /** Код сертифіката, яким закривають частину суми. */
    gift?: string;
    /** Усі спроби після останнього прийнятого замовлення: старі
     *  номери воркер скасовує назавжди. */
    replaces?: Replaces[];
  }
): Promise<PayInvoice> {
  const r = await ask(workerUrl, {
    type: 'pay-create',
    idToken: input.idToken || '',
    loyalty: input.loyalty !== false,
    previousInvoiceIds: input.previous || [],
    orderNum: input.orderNum,
    items: input.items,
    promo: input.promo || '',
    shipping: input.shipping || 0,
    to: input.email || '',
    phone: input.phone || '',
    meta: input.meta || {},
    lang: input.lang || 'uk',
    ...(input.gift ? { gift: input.gift } : {}),
    ...(input.replaces?.length ? { replaces: input.replaces } : {})
  }, input.gift || input.replaces?.length ? GIFT_BILL_MS : undefined);
  return {
    ok: r.ok === true,
    invoiceId: String(r.invoiceId || ''),
    pageUrl: String(r.pageUrl || ''),
    amount: Number(r.amount) || 0,
    error: String(r.error || ''),
    paidAlready: r.paidAlready === true,
    paid: r.paid === true,
    ...giftCharge(r.gift),
    giftError: r.giftError === true,
    reason: String(r.reason || ''),
    ...billFate(r),
    ...billSums(r)
  };
}

/** Спитати банк, що з рахунком. */
export async function payStatus(workerUrl: string, invoiceId: string): Promise<PayStatus> {
  const r = await ask(workerUrl, { type: 'pay-status', invoiceId: invoiceId });
  return {
    ok: r.ok === true,
    state: (String(r.status || '') as PayState) || '',
    amount: Number(r.amount) || 0,
    why: String(r.failureReason || ''),
    at: String(r.at || ''),
    error: String(r.error || '')
  };
}

/** Чи оплачене ЗАМОВЛЕННЯ. Питання саме про замовлення, а не про
 *  рахунок: рахунків у нього буває кілька — з кошика, з листа, з
 *  кабінету, — і браузер памʼятає лише свій. */
export async function orderPaid(
  workerUrl: string,
  orderNum: string
): Promise<{
  ok: boolean;
  paid: boolean;
  refunded: boolean;
  /** Скільки сплачено карткою. Нуль разом із paid — усе закрив
   *  сертифікат. */
  amount: number;
  /** Без коду навмисно: номер замовлення вгадується. */
  gift?: { off: number; left: number };
  /** Це купівля сертифіката. */
  buy: boolean;
  /** Замінено іншим замовленням: платити за цим не можна. */
  gone?: boolean;
}> {
  const r = await ask(workerUrl, { type: 'pay-paid', orderNum });
  const { gift } = giftCharge(r.gift);
  return {
    ok: r.ok === true,
    paid: r.paid === true,
    refunded: r.refunded === true,
    amount: Number(r.amount) || 0,
    ...(gift ? { gift: { off: gift.off, left: gift.left } } : {}),
    buy: r.buy === true,
    ...(r.gone === true ? { gone: true } : {})
  };
}

/** Що стало із сертифікатом після повернення грошей за нього. */
export interface RefundGift {
  state: 'active' | 'blocked';
  note: string;
}

/** Повернути кошти. Без суми — повертається все. Тільки з адмінки. */
export async function payRefund(
  workerUrl: string,
  key: string,
  input: { invoiceId: string; orderNum: string; amount?: number }
): Promise<{ ok: boolean; state: PayState; error: string; lost: boolean; gift?: RefundGift }> {
  const r = await ask(workerUrl, {
    type: 'pay-refund',
    key,
    invoiceId: input.invoiceId,
    amount: input.amount || 0,
    /* За номером воркер бачить, що це купівля сертифіката, і
       закриває код ще до запиту в банк. */
    orderNum: input.orderNum
  });
  const g = r.gift as Record<string, unknown> | undefined;
  return {
    ok: r.ok === true,
    state: (String(r.status || '') as PayState) || '',
    error: String(r.error || ''),
    lost: r.lost === true,
    ...(g?.state === 'active' || g?.state === 'blocked'
      ? { gift: { state: g.state, note: String(g.note || '') } }
      : {})
  };
}

/** Виставити рахунок і надіслати листом. Тільки з адмінки. */
export async function payLink(
  workerUrl: string,
  key: string,
  input: {
    orderNum: string;
    items: PayLine[];
    promo?: string;
    /** Знижка, записана в замовленні. Воркер бере її замість
     *  власного підрахунку, якщо ключ адміністратора справжній. */
    discount?: number;
    /** Сума товарів із замовлення. Не збігається з каталогом —
     *  воркер знижці не вірить і рахує сам. */
    subtotal?: number;
    shipping?: number;
    email: string;
    phone?: string;
    name?: string;
    lang?: Lang;
    /** Рахунок, який був до цього: воркер його погасить, щоб за
     *  замовлення не можна було заплатити двічі. */
    previousInvoiceId?: string;
    /** Код сертифіката, яким закривають частину суми. */
    gift?: string;
    /** Повна сума замовлення. Подорожчало після списання — воркер
     *  виставить рахунок на різницю. */
    total?: number;
  }
): Promise<PayInvoice & { mailed: boolean; mailError: string; paidAlready: boolean; covered?: boolean }> {
  const r = await ask(workerUrl, {
    type: 'pay-link',
    key,
    previousInvoiceId: input.previousInvoiceId || '',
    orderNum: input.orderNum,
    items: input.items,
    promo: input.promo || '',
    /* Лише справжнє число. Давнє замовлення без цього поля — не
       «знижка 0»: його воркер рахує сам, як і раніше. */
    discount: Number.isFinite(input.discount) ? input.discount : undefined,
    subtotal: Number.isFinite(input.subtotal) ? input.subtotal : undefined,
    shipping: input.shipping || 0,
    to: input.email,
    phone: input.phone || '',
    name: input.name || '',
    lang: input.lang || 'uk',
    ...(input.gift ? { gift: input.gift } : {}),
    ...(input.total ? { total: input.total } : {})
  });
  const mail = (r.email ?? {}) as { ok?: boolean; error?: string };
  return {
    ok: r.ok === true,
    invoiceId: String(r.invoiceId || ''),
    pageUrl: String(r.pageUrl || ''),
    amount: Number(r.amount) || 0,
    error: String(r.error || ''),
    mailed: mail.ok === true,
    mailError: String(mail.error || ''),
    paidAlready: r.paidAlready === true,
    paid: r.paid === true,
    // сертифікат закриває все, але гроші ще лише відкладено
    covered: r.covered === true,
    ...giftCharge(r.gift),
    giftError: r.giftError === true,
    reason: String(r.reason || '')
  };
}

/** Чек за оплатою. Банк віддає два документи: фіскальний чек
 *  (той, що в податковій) і квитанцію — те, що покупець звик
 *  називати чеком. Обидва приходять готовим PDF. */
export async function payReceipt(
  workerUrl: string,
  key: string,
  invoiceId: string
): Promise<{
  ok: boolean;
  fiscal: { id: string; taxUrl: string; file: string }[];
  receipt: string;
  error: string;
}> {
  const r = await ask(workerUrl, { type: 'pay-receipt', key, invoiceId });
  return {
    ok: r.ok === true,
    fiscal: (Array.isArray(r.fiscal) ? r.fiscal : []) as { id: string; taxUrl: string; file: string }[],
    receipt: String(r.receipt || ''),
    error: String(r.error || '')
  };
}

/** Надіслати чек покупцеві листом. Тільки з адмінки. */
export async function payReceiptSend(
  workerUrl: string,
  key: string,
  input: { invoiceId: string; email: string; orderNum: string; name?: string; lang?: Lang }
): Promise<{ ok: boolean; error: string }> {
  const r = await ask(workerUrl, {
    type: 'pay-receipt-send',
    key,
    invoiceId: input.invoiceId,
    to: input.email,
    orderNum: input.orderNum,
    name: input.name || '',
    lang: input.lang || 'uk'
  });
  return { ok: r.ok === true, error: String(r.error || '') };
}

/** Оплата так, як її памʼятає банк. */
export interface FoundPay {
  invoiceId: string;
  status: PayState;
  amount: number;
  /** Скільки з цієї суми вже повернули. */
  refunded: number;
  at: string;
  card: string;
}

/** Оплати, з яких ще є що повертати, — найновіша перша. Номер
 *  рахунку в замовленні для цього не годиться: покупець міг
 *  повернутись із банку й заплатити за іншим, а записаний тоді
 *  давно погашений.
 *
 *  foreign — рахунки, записані за іншими замовленнями: давні
 *  трицифрові номери часом збігаються, і гроші сусіда звідси не повертають. */
export function refundable(
  found: FoundPay[],
  foreign?: ReadonlySet<string>
): (FoundPay & { left: number })[] {
  return found
    .filter((x) => x.status === 'success' && x.invoiceId && !foreign?.has(x.invoiceId))
    .map((x) => ({ ...x, left: Math.max(0, x.amount - (x.refunded || 0)) }))
    .filter((x) => x.left > 0)
    .sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0));
}

/** Знайти оплату за номером замовлення. Рятунок на випадок, коли
 *  номер рахунку в замовленні не той: банк памʼятає всі платежі
 *  й знає номер замовлення в полі reference. */
export async function payFind(
  workerUrl: string,
  key: string,
  orderNum: string
): Promise<{
  ok: boolean;
  found: FoundPay[];
  error: string;
}> {
  const r = await ask(workerUrl, { type: 'pay-find', key, orderNum });
  return {
    ok: r.ok === true,
    found: (Array.isArray(r.found) ? r.found : []) as FoundPay[],
    error: String(r.error || '')
  };
}

/** Гроші за всіма замовленнями — одним запитом. Ключ — номер
 *  замовлення; paid і refunded уже в гривнях. */
export interface PaySum {
  paid: number;
  refunded: number;
  /** Скільки окремих оплат лишилось неповерненими. */
  count: number;
  invoices: string[];
}

/* ---------- Сертифікати за замовленнями ----------
   Реєстр віддає їх разом із грошима: картці замовлення потрібне
   і те, і те, а два запити розʼїжджались би в часі. */

export type GiftCertState = 'waiting' | 'active' | 'blocked';
export type GiftSpendState = 'held' | 'spent' | 'back';

/** Незнайомий стан читаємо як «ще не оплачено»: помилитись у цей
 *  бік безпечно, а навпаки — віддати товар без грошей. */
export function certState(v: unknown): GiftCertState {
  return v === 'active' || v === 'blocked' ? v : 'waiting';
}

/** Невідоме слово чи старий воркер — поля немає, а не «все гаразд». */
export function shutOf(v: unknown): { shut?: GiftShut } {
  const s = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
  if (s.by !== 'money' && s.by !== 'hand') return {};
  return { shut: { by: s.by, left: giftMoney(s.left), used: giftMoney(s.used), going: s.going === true, note: String(s.note || '') } };
}

export function spendState(v: unknown): GiftSpendState {
  return v === 'spent' || v === 'back' ? v : 'held';
}

/** Куплений сертифікат за номером купівлі. */
export interface GiftMapCert {
  code: string;
  nominal: number;
  left: number;
  state: GiftCertState;
  kind: GiftKind;
  toName: string;
  note: string;
  /** Хто купив і кому слати. Немає — воркер ще старий, і звірити
   *  замовлення нема з чим. */
  owner?: GiftOwner;
  /** Адреса, пошта й коментар покупця — як їх записав реєстр.
   *  Немає — воркер ще старий; порожньо — людина не вписала. */
  delivery?: string;
  email?: string;
  comment?: string;
  /** Коли оплачено, мс; 0 — ще ні. */
  paid?: number;
  /* Трьох наступних старий воркер не знає: тоді їх немає. */
  /** Пошта власника: у чиєму кабінеті сертифікат. '' — ні в чиєму. */
  mail?: string;
  /** Відколи власник його бачить, мс; 0 — ще ні: подарунок у дорозі. */
  given?: number;
  /** У скількох кабінетах код додали руками. */
  kept?: number;
}

export interface GiftOwner {
  who: GiftWho;
  via?: GiftVia;
  at: string;
  buyer: { name: string; phone: string };
  receiver?: { name: string; phone: string };
}

/** Сертифікат, яким платили, закрито — і його гроші під питанням.
 *  money — у магазині за нього лишилось менше, ніж ним узято; hand —
 *  закрила людина. Решту просто повернули — поля немає. */
export interface GiftShut {
  by: 'money' | 'hand';
  /** Скільки грошей за сертифікат у магазині й скільки ним узято. */
  left: number;
  used: number;
  /** Повернення ще в дорозі. */
  going: boolean;
  note: string;
}

/** Списання за номером замовлення, яке ним оплатили. */
export interface GiftMapSpend {
  code: string;
  off: number;
  returned: number;
  due: number;
  state: GiftSpendState;
  /** Останні цифри телефону, з якого платили; '' — невідомо. */
  tail: string;
  /** Номер, на який покупець замінив це замовлення: почав спочатку. */
  gone?: string;
  shut?: GiftShut;
}

export interface GiftMap {
  certs: Record<string, GiftMapCert>;
  spends: Record<string, GiftMapSpend>;
  /** Коли реєстр це сказав, мс. */
  at?: number;
  /** На останній запит він не відповів: дані застарілі. */
  stale?: boolean;
  /** Номери, під якими в базі кілька замовлень: чиє за ними
   *  списання — звідси не видно. */
  shared?: ReadonlySet<string>;
}

function rowsOf<T>(v: unknown, read: (row: Record<string, unknown>) => T): Record<string, T> {
  const out: Record<string, T> = {};
  if (!v || typeof v !== 'object') return out;
  for (const [num, row] of Object.entries(v)) {
    if (row && typeof row === 'object') out[num] = read(row as Record<string, unknown>);
  }
  return out;
}

const VIAS: readonly unknown[] = ['email', 'telegram', 'whatsapp', 'viber'];

function personOf(v: unknown): { name: string; phone: string } {
  const p = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
  return { name: String(p.name || '').trim(), phone: String(p.phone || '').trim() };
}

function ownerOf(c: Record<string, unknown>): { owner?: GiftOwner } {
  if (!c.buyer || typeof c.buyer !== 'object') return {};
  const receiver = personOf(c.receiver);
  return {
    owner: {
      who: c.who === 'other' ? 'other' : 'self',
      ...(VIAS.includes(c.via) ? { via: c.via as GiftVia } : {}),
      at: String(c.at || '').trim(),
      buyer: personOf(c.buyer),
      ...(receiver.name || receiver.phone ? { receiver } : {})
    }
  };
}

function giftMap(v: unknown): GiftMap | null {
  if (!v || typeof v !== 'object') return null;
  const g = v as Record<string, unknown>;
  return {
    certs: rowsOf(g.certs, (c) => ({
      code: giftNormalize(c.code),
      nominal: giftMoney(c.nominal),
      left: giftMoney(c.left),
      state: certState(c.state),
      kind: c.kind === 'online' ? 'online' : 'print',
      toName: String(c.toName || ''),
      note: String(c.note || ''),
      ...ownerOf(c),
      ...(typeof c.delivery === 'string' ? { delivery: c.delivery } : {}),
      ...(typeof c.email === 'string' ? { email: c.email } : {}),
      ...(typeof c.comment === 'string' ? { comment: c.comment } : {}),
      ...(typeof c.paid === 'number' ? { paid: c.paid } : {}),
      ...(typeof c.mail === 'string' ? { mail: c.mail } : {}),
      ...(typeof c.given === 'number' ? { given: c.given } : {}),
      ...(typeof c.kept === 'number' ? { kept: c.kept } : {})
    })),
    spends: rowsOf(g.spends, (s) => ({
      code: giftNormalize(s.code),
      off: giftMoney(s.off),
      returned: giftMoney(s.returned),
      due: giftMoney(s.due),
      state: spendState(s.state),
      tail: String(s.tail || '').replace(/\D/g, ''),
      ...(s.gone ? { gone: String(s.gone) } : {}),
      ...shutOf(s.shut)
    }))
  };
}

export async function payMap(
  workerUrl: string,
  key: string,
  /** Купівлі сертифікатів, які вже в отримувача: відтепер він бачить
   *  їх у кабінеті. Немає таких — запит такий, як був. */
  given: string[] = []
): Promise<{
  ok: boolean;
  map: Record<string, PaySum>;
  /** null — реєстр не відповів або воркер ще старий. Це «не
   *  знаємо», а не «сертифікатів немає». */
  gifts: GiftMap | null;
  error: string;
}> {
  const r = await ask(workerUrl, { type: 'pay-map', key, ...(given.length ? { given } : {}) });
  return {
    ok: r.ok === true,
    map: (r.map ?? {}) as Record<string, PaySum>,
    gifts: giftMap(r.gifts),
    error: String(r.error || '')
  };
}

/** Замовлення, за які заплатили двічі. Один запит на весь
 *  магазин: виписка приходить цілком, а групування за номером
 *  робиться вже в банку-помічнику. */
export async function payDoubles(
  workerUrl: string,
  key: string
): Promise<{
  ok: boolean;
  doubles: Record<string, { invoiceId: string; amount: number; at: string; card: string }[]>;
  error: string;
}> {
  const r = await ask(workerUrl, { type: 'pay-doubles', key });
  return {
    ok: r.ok === true,
    doubles: (r.doubles ?? {}) as Record<
      string,
      { invoiceId: string; amount: number; at: string; card: string }[]
    >,
    error: String(r.error || '')
  };
}

/** PDF приходить рядком у base64 — перетворюємо на файл, який
 *  можна відкрити у вкладці або зберегти. */
export function pdfUrl(base64: string): string {
  const raw = atob(base64);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
}

/* ---------- Як це називати людям ---------- */

/** Підпис стану — той самий і для покупця, і для менеджера. */
export function payLabel(state: PayState): string {
  switch (state) {
    case 'success':
      return 'Оплачено';
    case 'processing':
      return 'Банк обробляє';
    case 'hold':
      return 'Гроші заблоковано';
    case 'failure':
      return 'Оплата не пройшла';
    case 'reversed':
      return 'Кошти повернуто';
    case 'expired':
      return 'Строк рахунку минув';
    case 'created':
      return 'Чекає оплати';
    default:
      return 'Невідомо';
  }
}

/** Наскільки це терміново для менеджера: 0 — спокій, 2 — горить. */
export function payTone(state: PayState): 0 | 1 | 2 {
  if (state === 'success') return 0;
  if (state === 'failure' || state === 'expired') return 2;
  if (state === 'reversed') return 1;
  return 1; // created / processing — гроші ще не в магазині
}

/** Оплачено — єдина ознака, за якою можна відправляти товар. */
export function isPaid(state: PayState): boolean {
  return state === 'success';
}

/* ---------- Номер рахунку в браузері ----------
   Покупець повертається з банку на сторінку подяки, а номер
   рахунку в адресі не приходить. Тримаємо його в себе: сторінці
   подяки він потрібен рівно для того, щоб спитати банк. */

const KEY = 'reyter:pay';

export function rememberInvoice(orderNum: string, invoiceId: string) {
  try {
    const all = JSON.parse(localStorage.getItem(KEY) || '{}') as Record<string, string>;
    all[orderNum] = invoiceId;
    // тримаємо останні двадцять: більше нікому не потрібно
    const keys = Object.keys(all).slice(-20);
    const trimmed: Record<string, string> = {};
    for (const k of keys) trimmed[k] = all[k];
    localStorage.setItem(KEY, JSON.stringify(trimmed));
  } catch {
    /* приватне вікно — тоді просто не памʼятаємо */
  }
}

export function invoiceOf(orderNum: string): string {
  try {
    const all = JSON.parse(localStorage.getItem(KEY) || '{}') as Record<string, string>;
    return String(all[orderNum] || '');
  } catch {
    return '';
  }
}
