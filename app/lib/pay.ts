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

import { giftMoney, giftNormalize, type GiftKind } from './gift';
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
}

export interface GiftCharge {
  code: string;
  off: number;
  /** Скільки лишилось на балансі, грн. */
  left: number;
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
export async function ask(url: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const where = normalizeUrl(url);
  if (!where) return { ok: false, error: 'Не налаштовано адресу воркера' };
  try {
    const res = await fetch(where, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const data: unknown = await res.json();
    // null чи рядок замість обʼєкта — це не відповідь воркера
    if (!data || typeof data !== 'object') throw new Error('не обʼєкт');
    return data as Record<string, unknown>;
  } catch {
    return { ok: false, error: 'Немає звʼязку з платіжним сервісом' };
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
    ...(input.gift ? { gift: input.gift } : {})
  });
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
    reason: String(r.reason || '')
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
}> {
  const r = await ask(workerUrl, { type: 'pay-paid', orderNum });
  const { gift } = giftCharge(r.gift);
  return {
    ok: r.ok === true,
    paid: r.paid === true,
    refunded: r.refunded === true,
    amount: Number(r.amount) || 0,
    ...(gift ? { gift: { off: gift.off, left: gift.left } } : {}),
    buy: r.buy === true
  };
}

/** Повернути кошти. Без суми — повертається все. Тільки з адмінки. */
export async function payRefund(
  workerUrl: string,
  key: string,
  invoiceId: string,
  amount = 0
): Promise<{ ok: boolean; state: PayState; error: string }> {
  const r = await ask(workerUrl, { type: 'pay-refund', key, invoiceId, amount });
  return {
    ok: r.ok === true,
    state: (String(r.status || '') as PayState) || '',
    error: String(r.error || '')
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
  }
): Promise<PayInvoice & { mailed: boolean; mailError: string; paidAlready: boolean }> {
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
    ...(input.gift ? { gift: input.gift } : {})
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

/** Знайти оплату за номером замовлення. Рятунок на випадок, коли
 *  номер рахунку в замовленні не той: банк памʼятає всі платежі
 *  й знає номер замовлення в полі reference. */
export async function payFind(
  workerUrl: string,
  key: string,
  orderNum: string
): Promise<{
  ok: boolean;
  found: {
    invoiceId: string;
    status: PayState;
    amount: number;
    /** Скільки з цієї суми вже повернули. */
    refunded: number;
    at: string;
    card: string;
  }[];
  error: string;
}> {
  const r = await ask(workerUrl, { type: 'pay-find', key, orderNum });
  return {
    ok: r.ok === true,
    found: (Array.isArray(r.found) ? r.found : []) as {
      invoiceId: string;
      status: PayState;
      amount: number;
      refunded: number;
      at: string;
      card: string;
    }[],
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
}

/** Списання за номером замовлення, яке ним оплатили. */
export interface GiftMapSpend {
  code: string;
  off: number;
  returned: number;
  due: number;
  state: GiftSpendState;
}

export interface GiftMap {
  certs: Record<string, GiftMapCert>;
  spends: Record<string, GiftMapSpend>;
}

function rowsOf<T>(v: unknown, read: (row: Record<string, unknown>) => T): Record<string, T> {
  const out: Record<string, T> = {};
  if (!v || typeof v !== 'object') return out;
  for (const [num, row] of Object.entries(v)) {
    if (row && typeof row === 'object') out[num] = read(row as Record<string, unknown>);
  }
  return out;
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
      note: String(c.note || '')
    })),
    spends: rowsOf(g.spends, (s) => ({
      code: giftNormalize(s.code),
      off: giftMoney(s.off),
      returned: giftMoney(s.returned),
      due: giftMoney(s.due),
      state: spendState(s.state)
    }))
  };
}

export async function payMap(
  workerUrl: string,
  key: string
): Promise<{
  ok: boolean;
  map: Record<string, PaySum>;
  /** null — реєстр не відповів або воркер ще старий. Це «не
   *  знаємо», а не «сертифікатів немає». */
  gifts: GiftMap | null;
  error: string;
}> {
  const r = await ask(workerUrl, { type: 'pay-map', key });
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
