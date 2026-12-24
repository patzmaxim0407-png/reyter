/* ============================================================
   REYTER — форма купівлі сертифіката
   ------------------------------------------------------------
   Чисті правила сторінки /gift: що обовʼязкове, скільки разом,
   чи можна вже платити, що йде у воркер і який документ пишемо.
   Без React і мережі — усе це перевіряє tools/gift-page-check.ts.
   ============================================================ */

import { EMPTY_FORM, addressLine, checkAddress, fromForm, type AddressForm } from './address';
import { fmt } from './catalog';
import { GIFT_FEE, giftNominal, type GiftBuy, type GiftKind, type GiftVia, type GiftWho } from './gift';
import type { GiftCreateInput } from './gift-api';
import { EMAIL_RE, PHONE_RE, buildGiftOrder, checkCustomer, type Customer, type Order } from './order';
import type { Lang } from './types';

/** Довше імʼя на сертифікат просто не ляже. */
export const GIFT_NAME_MAX = 60;

export interface GiftForm {
  kind: GiftKind;
  /** Сума так, як її набрали: «1 000». */
  amount: string;
  toName: string;
  name: string;
  phone: string;
  email: string;
  who: GiftWho;
  /* Дві адреси, а не одна: своя підставляється з профілю, і після
     перемикання на «одразу тому, кому дарую» посилка з подарунком
     поїхала б до самого покупця. */
  mine: AddressForm;
  theirs: AddressForm;
  receiverName: string;
  receiverPhone: string;
  /** Коли платити за доставку. Лише для «мені». */
  payShip: 'now' | 'later';
  via: GiftVia;
  /* Пошта й телефон окремо: перемкнули месенджер — і набране не
     перетворюється на пошту в полі телефону. */
  atEmail: string;
  atPhone: string;
  comment: string;
}

export const EMPTY_GIFT: GiftForm = {
  kind: 'print',
  amount: '',
  toName: '',
  name: '',
  phone: '',
  email: '',
  who: 'self',
  mine: EMPTY_FORM,
  theirs: EMPTY_FORM,
  receiverName: '',
  receiverPhone: '',
  payShip: 'later',
  via: 'email',
  atEmail: '',
  atPhone: '',
  comment: ''
};

export type GiftField =
  | 'amount' | 'toName'
  | 'name' | 'phone' | 'email'
  | 'receiverName' | 'receiverPhone' | 'city' | 'branch'
  | 'atEmail' | 'atPhone';

export interface GiftProblem {
  field: GiftField;
  key: string;
}

const line = (s: string) => s.trim().replace(/\s+/g, ' ');

/* ---------- Сума ---------- */

/** Що лишити в полі суми після набору. Цифри розбиваємо на тисячі
 *  одразу; крапку з комою не чіпаємо, доки не дописали, — інакше
 *  «1.000» дорогою перетворилось би на 100. Літер не приймаємо. */
export function giftAmountTyped(prev: string, raw: string): string {
  if (/^[\d\s]*$/.test(raw)) {
    const digits = raw.replace(/\D/g, '').replace(/^0+/, '').slice(0, 7);
    return digits ? fmt(Number(digits)) : '';
  }
  if (/^[\d\s.,]*$/.test(raw)) return raw.slice(0, 12);
  // вставили «1000 грн» — зрозуміло, а «5e3» вгадувати не беремось
  const pasted = giftNominal(raw);
  return pasted.error === 'empty' || !pasted.value ? prev : fmt(pasted.value);
}

/** Пішли з поля: «1.000» і «1000,00» стають «1 000». */
export function giftAmountLeft(raw: string): string {
  const { value, error } = giftNominal(raw);
  return error === 'empty' || !value ? raw : fmt(value);
}

/* ---------- Адреса й доставка ---------- */

export const giftAddress = (f: GiftForm): AddressForm => (f.who === 'other' ? f.theirs : f.mine);

/** Чи входить доставка в цей платіж. Іншій людині — завжди: вона
 *  не має платити за власний подарунок. */
export function giftShipNow(f: GiftForm): boolean {
  return f.kind === 'print' && (f.who === 'other' || f.payShip === 'now');
}

export type GiftTariff =
  | { state: 'none' } // міста ще немає
  | { state: 'wait' }
  | { state: 'failed' }
  | { state: 'ok'; cost: number; estimate: boolean };

/* ---------- Гроші ---------- */

export interface GiftSum {
  nominal: number;
  fee: number;
  /** Доставка в цьому платежі. */
  shipping: number;
  total: number;
  /** Чи всі складники вже відомі: недораховану суму не показуємо. */
  known: boolean;
}

export function giftSum(f: GiftForm, tariff: GiftTariff): GiftSum {
  const { value, error } = giftNominal(f.amount);
  const nominal = error ? 0 : value;
  const fee = GIFT_FEE[f.kind];
  const now = giftShipNow(f);
  const shipping = now && tariff.state === 'ok' ? tariff.cost : 0;
  return {
    nominal,
    fee,
    shipping,
    total: nominal + fee + shipping,
    known: !error && (!now || shipping > 0)
  };
}

/* ---------- Що заважає оплатити ---------- */

const TG_RE = /^@?[a-z][a-z0-9_]{4,31}$/i;

/** Усе, чого бракує, — у порядку полів на сторінці. */
export function giftProblems(f: GiftForm): GiftProblem[] {
  const out: GiftProblem[] = [];
  const need = (bad: boolean, field: GiftField, key: string) => {
    if (bad) out.push({ field, key });
  };

  const { error } = giftNominal(f.amount);
  need(error === 'empty', 'amount', 'gift.needAmount');
  need(error === 'min', 'amount', 'gift.minAmount');
  need(error === 'max', 'amount', 'gift.maxAmount');
  need(!line(f.toName), 'toName', 'gift.needToName');

  need(!f.name.trim(), 'name', 'gift.needName');
  need(!PHONE_RE.test(f.phone.trim()), 'phone', 'gift.needPhone');
  need(checkCustomer({ name: 'x', phone: '+380000000000', email: f.email }) !== null, 'email', 'gift.needEmail');

  if (f.kind === 'print') {
    if (f.who === 'other') {
      // без прізвища Нова Пошта посилки не видасть
      need(line(f.receiverName).split(' ').length < 2, 'receiverName', 'gift.needReceiver');
      need(!PHONE_RE.test(f.receiverPhone.trim()), 'receiverPhone', 'gift.needReceiverPhone');
    }
    const a = giftAddress(f);
    const bad = checkAddress(a);
    if (a.city.trim() && !a.cityRef) {
      /* Місто набрали, але не вибрали: без нього немає ні
         відділень, ні ціни. */
      need(true, 'city', 'addr.pickFromList');
    } else if (bad) {
      need(true, bad.field === 'city' ? 'city' : 'branch', bad.key);
    }
  } else if (f.who === 'other') {
    if (f.via === 'email') {
      need(!EMAIL_RE.test(f.atEmail.trim()), 'atEmail', 'gift.needAtEmail');
    } else {
      const at = f.atPhone.trim();
      const login = f.via === 'telegram' && TG_RE.test(at);
      need(!login && !PHONE_RE.test(at), 'atPhone', f.via === 'telegram' ? 'gift.needAtTelegram' : 'gift.needPhone');
    }
  }
  return out;
}

export type GiftGate = 'fill' | 'wait' | 'tariff' | 'pay';

/** Чи можна вже платити: 'fill' — бракує полів, 'wait' — рахуємо
 *  доставку, 'tariff' — її ціни дізнатись не вдалося. */
export function giftGate(f: GiftForm, tariff: GiftTariff): GiftGate {
  if (giftProblems(f).length) return 'fill';
  if (!giftShipNow(f)) return 'pay';
  if (tariff.state === 'ok' && tariff.cost > 0) return 'pay';
  return tariff.state === 'wait' || tariff.state === 'none' ? 'wait' : 'tariff';
}

/* ---------- Що шлемо й що пишемо ---------- */

/** Куди надіслати електронний. Собі — те, що вже вписано в кроці 2. */
export function giftAt(f: GiftForm): string {
  if (f.who === 'self') return (f.via === 'email' ? f.email : f.phone).trim();
  return (f.via === 'email' ? f.atEmail : f.atPhone).trim();
}

export function giftBuyDoc(f: GiftForm): GiftBuy {
  const out: GiftBuy = {
    nominal: giftNominal(f.amount).value,
    fee: GIFT_FEE[f.kind],
    kind: f.kind,
    toName: line(f.toName),
    who: f.who
  };
  if (f.kind === 'online') {
    out.via = f.via;
    out.at = giftAt(f);
  } else if (f.who === 'other') {
    out.receiver = { name: line(f.receiverName), phone: f.receiverPhone.trim() };
  }
  return out;
}

/** Покупець для документа. Він і в «іншій людині» покупець —
 *  отримувач посилки лежить поруч, у giftBuy.receiver. */
export function giftCustomer(f: GiftForm): Customer & { giftBuy: GiftBuy } {
  return {
    name: line(f.name),
    phone: f.phone.trim(),
    email: f.email.trim(),
    comment: f.comment.trim(),
    ...(f.kind === 'print' ? fromForm(giftAddress(f)) : {}),
    giftBuy: giftBuyDoc(f)
  };
}

export function giftRequest(f: GiftForm, num: string, tariff: GiftTariff, lang: Lang): GiftCreateInput {
  const b = giftBuyDoc(f);
  const c = giftCustomer(f);
  return {
    orderNum: num,
    nominal: b.nominal,
    kind: b.kind,
    toName: b.toName,
    who: b.who,
    receiver: b.receiver,
    via: b.via,
    at: b.at,
    shipping: giftSum(f, tariff).shipping,
    buyer: { name: c.name, phone: c.phone, email: c.email },
    delivery: b.kind === 'print' ? addressLine(c) : '',
    comment: c.comment,
    lang
  };
}

/** Відбиток купівлі без номера: та сама форма — та сама купівля,
 *  і друге натискання після банку не заводить нової. */
export function giftStamp(r: GiftCreateInput): string {
  return JSON.stringify({ ...r, orderNum: '', meta: undefined, lang: '' });
}

export function giftOrder(input: {
  f: GiftForm;
  num: string;
  tariff: GiftTariff;
  /** Послуга з відповіді воркера: у рахунку стоїть саме вона. */
  fee: number;
  invoiceId: string;
  now: Date;
  lang: Lang;
  t: (k: string) => string;
}): Order {
  const { f } = input;
  const sum = giftSum(f, input.tariff);
  const order = buildGiftOrder({
    num: input.num,
    nominal: sum.nominal,
    kind: f.kind,
    fee: input.fee || sum.fee,
    shipping: sum.shipping,
    customer: giftCustomer(f),
    now: input.now,
    lang: input.lang,
    t: input.t
  });
  if (input.invoiceId) order.payInvoiceId = input.invoiceId;
  return order;
}

/* ---------- Чернетка ---------- */

function strings<T extends object>(base: T, raw: unknown): T {
  const src = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const out = { ...base } as Record<string, unknown>;
  for (const k of Object.keys(base)) if (typeof src[k] === 'string' && typeof out[k] === 'string') out[k] = src[k];
  return out as T;
}

const pick = <T extends string>(v: unknown, list: readonly T[]): T => (list.includes(v as T) ? (v as T) : list[0]);

/** Чернетка зі сховища. Там може лежати що завгодно, навіть від
 *  попередньої версії форми: беремо лише знайоме. */
export function giftDraft(raw: string | null, base: GiftForm = EMPTY_GIFT): GiftForm {
  let v: Record<string, unknown> | null = null;
  try {
    v = JSON.parse(raw || 'null');
  } catch {
    /* зіпсована — як порожня */
  }
  if (!v || typeof v !== 'object') return base;
  const np = (x: unknown): AddressForm => ({ ...strings(EMPTY_FORM, x), carrier: 'np' });
  return {
    ...strings(base, v),
    kind: pick(v.kind, ['print', 'online']),
    who: pick(v.who, ['self', 'other']),
    payShip: pick(v.payShip, ['later', 'now']),
    via: pick(v.via, ['email', 'telegram', 'whatsapp', 'viber']),
    mine: np(v.mine),
    theirs: np(v.theirs)
  };
}
