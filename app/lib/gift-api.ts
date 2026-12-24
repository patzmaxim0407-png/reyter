/* ============================================================
   REYTER — реєстр сертифікатів у воркері
   ------------------------------------------------------------
   Клієнт чотирьох запитів: купити, перевірити код, список для
   адмінки й дії менеджера. Коди й залишки рахує лише воркер.

   Відповідь розбираємо недовірливо: сайт і воркер викладають
   окремо, і якийсь час вони можуть бути різних версій.
   Тексти відмов — воркерові; свій лише тоді, коли він промовчав.
   ============================================================ */

import {
  giftMoney,
  giftNormalize,
  type GiftKind,
  type GiftVia,
  type GiftWho
} from './gift';
import type { MetaBrowserContext } from './meta';
import { ask, certState, spendState, type GiftCertState, type GiftSpendState } from './pay';
import type { Lang } from './types';

type Loose = Record<string, unknown>;

const SILENT = 'Сервіс сертифікатів не відповів — спробуйте ще раз';

function obj(v: unknown): Loose {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Loose) : {};
}

function str(v: unknown): string {
  return typeof v === 'string' || typeof v === 'number' ? String(v) : '';
}

function oneOf<T extends string>(v: unknown, list: readonly T[], other: T): T {
  return list.includes(v as T) ? (v as T) : other;
}

/** Час — рядком ISO, хоч би як його віддав реєстр: SQLite зручно
 *  тримати мілісекунди, а адмінка всюди читає рядки. */
function when(v: unknown): string {
  if (typeof v !== 'number') return str(v);
  const d = new Date(v);
  return v > 0 && !Number.isNaN(d.getTime()) ? d.toISOString() : '';
}

/* ---------- Купити ---------- */

export interface GiftCreateInput {
  /** G-РРММДД-NNNNN */
  orderNum: string;
  nominal: number;
  kind: GiftKind;
  toName: string;
  who: GiftWho;
  receiver?: { name: string; phone: string };
  via?: GiftVia;
  at?: string;
  shipping: number;
  buyer: { name: string; phone: string; email: string };
  /** Адреса одним рядком (addressLine). */
  delivery: string;
  comment?: string;
  lang?: Lang;
  meta?: MetaBrowserContext;
  /** Попередня неоплачена купівля цієї ж людини: форму змінили
   *  після рахунку, і той рахунок треба погасити. */
  replaces?: { orderNum: string; invoiceId: string };
}

const CREATE_REASONS = ['num', 'nominal', 'name', 'contact', 'shipping', 'often', 'bank', 'off'] as const;
export type GiftCreateReason = '' | (typeof CREATE_REASONS)[number];

export interface GiftCreated {
  ok: boolean;
  orderNum: string;
  invoiceId: string;
  pageUrl: string;
  /** Скільки платити карткою, грн. */
  amount: number;
  nominal: number;
  fee: number;
  shipping: number;
  /** '' — вдалося або воркера не досягти. */
  reason: GiftCreateReason;
  error: string;
  /** Уже платять — за цим номером або за тим, який він заміняв:
   *  за котрим саме, каже orderNum. Нового рахунку немає, далі
   *  чекає сторінка подяки. */
  paidAlready?: boolean;
}

/** Рахунок на купівлю сертифіката. */
export async function giftCreate(workerUrl: string, input: GiftCreateInput): Promise<GiftCreated> {
  const r = await ask(workerUrl, {
    type: 'gift-create',
    orderNum: input.orderNum,
    nominal: input.nominal,
    kind: input.kind,
    toName: input.toName,
    who: input.who,
    receiver: input.receiver,
    via: input.via,
    at: input.at,
    shipping: input.shipping,
    buyer: input.buyer,
    delivery: input.delivery,
    comment: input.comment || '',
    lang: input.lang || 'uk',
    meta: input.meta || {},
    ...(input.replaces ? { replaces: input.replaces } : {})
  });
  /* Без адреси банку платити нема де: таке «ok» — теж відмова,
     інакше покупець лишився б на формі без жодного слова. */
  const pageUrl = str(r.pageUrl);
  const ok = r.ok === true && !!pageUrl;
  return {
    ok,
    orderNum: str(r.orderNum) || input.orderNum,
    invoiceId: str(r.invoiceId),
    pageUrl,
    amount: giftMoney(r.amount),
    nominal: giftMoney(r.nominal),
    fee: giftMoney(r.fee),
    shipping: giftMoney(r.shipping),
    reason: ok ? '' : oneOf<GiftCreateReason>(r.reason, CREATE_REASONS, ''),
    error: ok ? '' : str(r.error) || SILENT,
    ...(!ok && r.paidAlready === true ? { paidAlready: true } : {})
  };
}

/* ---------- Повернулись до оплати купівлі ---------- */

export interface GiftAgain {
  ok: boolean;
  paidAlready: boolean;
  invoiceId: string;
  pageUrl: string;
  reason: GiftCreateReason;
  error: string;
}

/** Рахунок за вже заведеним номером. */
export async function giftAgain(workerUrl: string, input: { orderNum: string; invoiceId: string; lang: Lang }): Promise<GiftAgain> {
  const r = await ask(workerUrl, {
    type: 'pay-create',
    orderNum: input.orderNum,
    items: [],
    previousInvoiceIds: [input.invoiceId].filter(Boolean),
    lang: input.lang
  });
  const pageUrl = str(r.pageUrl);
  return {
    ok: r.ok === true && !!pageUrl,
    paidAlready: r.paidAlready === true || r.paid === true,
    invoiceId: str(r.invoiceId),
    pageUrl,
    reason: oneOf<GiftCreateReason>(r.reason, CREATE_REASONS, ''),
    error: str(r.error)
  };
}

/* ---------- Перевірити код ---------- */

const CHECK_REASONS = ['shape', 'missing', 'blocked', 'empty'] as const;
export type GiftCheckReason = '' | (typeof CHECK_REASONS)[number];

export interface GiftChecked {
  /** false — технічна відмова: про сам код нічого не відомо. */
  ok: boolean;
  valid: boolean;
  code: string;
  nominal: number;
  /** Скільки ще можна витратити, грн. */
  left: number;
  reason: GiftCheckReason;
  error: string;
}

export async function giftCheck(workerUrl: string, code: string): Promise<GiftChecked> {
  const r = await ask(workerUrl, { type: 'gift-check', code }, 15_000);
  const clean = giftNormalize(r.code) || giftNormalize(code);
  /* Без поля valid відповідь не про сертифікат (старий воркер):
     сказати «код не діє» було б неправдою. */
  const ok = r.ok === true && typeof r.valid === 'boolean';
  const valid = ok && r.valid === true && !!clean;
  return {
    ok,
    valid,
    code: clean,
    nominal: valid ? giftMoney(r.nominal) : 0,
    left: valid ? giftMoney(r.left) : 0,
    reason: ok && !valid ? oneOf<GiftCheckReason>(r.reason, CHECK_REASONS, '') : '',
    error: valid ? '' : str(r.error) || SILENT
  };
}

/* ---------- Списати за записаним замовленням ---------- */

export type GiftTakeReason = '' | 'due' | 'empty' | 'blocked' | 'missing' | 'back' | 'off';

export interface GiftTaken {
  ok: boolean;
  off: number;
  left: number;
  /** 'off' — сервіс не відповів: про гроші нічого не відомо. */
  reason: GiftTakeReason;
  error: string;
}

/** Списати відкладене. Кличемо ЛИШЕ коли замовлення вже в магазину.
 *  Повторювати безпечно: списане вдруге не списується. */
export async function giftTake(workerUrl: string, input: { orderNum: string; code: string }): Promise<GiftTaken> {
  for (let attempt = 1; ; attempt++) {
    const r = await ask(workerUrl, { type: 'gift-take', ...input }, 10_000);
    const g = obj(r.gift);
    if (r.ok === true && r.gift) return { ok: true, off: giftMoney(g.off), left: giftMoney(g.left), reason: '', error: '' };
    const reason = oneOf<GiftTakeReason>(r.reason, ['due', 'empty', 'blocked', 'missing', 'back'], 'off');
    if (reason !== 'off' || attempt === 3) {
      return { ok: false, off: 0, left: giftMoney(r.left), reason, error: str(r.error) || SILENT };
    }
    await new Promise((go) => setTimeout(go, 400 * attempt));
  }
}

/* ---------- Адмінка ---------- */

export interface GiftSpend {
  orderNum: string;
  amount: number;
  returned: number;
  /** Скільки за цим замовленням платять карткою, грн. */
  due: number;
  state: GiftSpendState;
  made: string;
  changed: string;
  note: string;
  code?: string;
  /** Останні цифри телефону, з якого платили. */
  tail?: string;
  /** Номер, на який покупець замінив це замовлення. */
  gone?: string;
}

export interface GiftCert {
  orderNum: string;
  /** '' — ще не оплачено, коду немає. */
  code: string;
  nominal: number;
  fee: number;
  shipping: number;
  kind: GiftKind;
  toName: string;
  state: GiftCertState;
  left: number;
  /** Скільки тримають неоплачені замовлення, грн. */
  held: number;
  note: string;
  made: string;
  paid: string;
  /** Скільки з оплаченого карткою лишилось у магазині, грн. */
  got?: number;
  /* Трьох наступних старий воркер не знає: тоді їх немає. */
  /** Пошта власника: у чиєму кабінеті сертифікат. '' — ні в чиєму. */
  mail?: string;
  /** Відколи власник його бачить, мс; 0 — ще ні. */
  given?: number;
  /** У скількох кабінетах код додали руками. */
  kept?: number;
  info: {
    who: GiftWho;
    receiver?: { name: string; phone: string };
    via?: GiftVia;
    at?: string;
    buyer: { name: string; phone: string; email: string };
    delivery: string;
    comment: string;
    lang: Lang;
  };
  spends: GiftSpend[];
}

export interface GiftTotals {
  count: number;
  sold: number;
  spent: number;
  left: number;
  waiting: number;
  /* Старий воркер цих трьох не знає: тоді їх немає, а не нуль. */
  /** Відкладено під неоплачені замовлення. */
  held?: number;
  /** Залишок на заблокованих руками. */
  frozen?: number;
  /** Повернуто за купівлями. */
  refunded?: number;
}

function toSpend(v: unknown): GiftSpend {
  const s = obj(v);
  return {
    orderNum: str(s.orderNum),
    amount: giftMoney(s.amount),
    returned: giftMoney(s.returned),
    due: giftMoney(s.due),
    state: spendState(s.state),
    made: when(s.made),
    changed: when(s.changed),
    note: str(s.note),
    ...(str(s.code) ? { code: giftNormalize(s.code) } : {}),
    ...(str(s.tail) ? { tail: str(s.tail).replace(/\D/g, '') } : {}),
    ...(str(s.gone) ? { gone: str(s.gone) } : {})
  };
}

function toCert(v: unknown): GiftCert {
  const c = obj(v);
  const i = obj(c.info);
  const buyer = obj(i.buyer);
  const receiver = obj(i.receiver);
  const via = oneOf<GiftVia | ''>(i.via, ['email', 'telegram', 'whatsapp', 'viber'], '');
  const info: GiftCert['info'] = {
    who: oneOf<GiftWho>(i.who, ['self', 'other'], 'self'),
    buyer: { name: str(buyer.name), phone: str(buyer.phone), email: str(buyer.email) },
    delivery: str(i.delivery),
    comment: str(i.comment),
    lang: oneOf<Lang>(i.lang, ['uk', 'en'], 'uk')
  };
  if (str(receiver.name) || str(receiver.phone)) {
    info.receiver = { name: str(receiver.name), phone: str(receiver.phone) };
  }
  if (via) info.via = via;
  if (str(i.at)) info.at = str(i.at);

  return {
    orderNum: str(c.orderNum),
    code: giftNormalize(c.code),
    nominal: giftMoney(c.nominal),
    fee: giftMoney(c.fee),
    shipping: giftMoney(c.shipping),
    kind: oneOf<GiftKind>(c.kind, ['print', 'online'], 'print'),
    toName: str(c.toName),
    state: certState(c.state),
    left: giftMoney(c.left),
    held: giftMoney(c.held),
    note: str(c.note),
    made: when(c.made),
    paid: when(c.paid),
    ...(typeof c.got === 'number' ? { got: c.got } : {}),
    ...(typeof c.mail === 'string' ? { mail: c.mail } : {}),
    ...(typeof c.given === 'number' ? { given: c.given } : {}),
    ...(typeof c.kept === 'number' ? { kept: c.kept } : {}),
    info,
    spends: (Array.isArray(c.spends) ? c.spends : []).map(toSpend).filter((s) => s.orderNum)
  };
}

export async function giftList(
  workerUrl: string,
  key: string
): Promise<{ ok: boolean; certs: GiftCert[]; totals: GiftTotals; error: string }> {
  const r = await ask(workerUrl, { type: 'gift-list', key });
  const sum = obj(r.totals);
  const ok = r.ok === true && Array.isArray(r.certs);
  return {
    ok,
    certs: ok ? (r.certs as unknown[]).map(toCert).filter((c) => c.orderNum) : [],
    totals: {
      count: giftMoney(sum.count),
      sold: giftMoney(sum.sold),
      spent: giftMoney(sum.spent),
      left: giftMoney(sum.left),
      waiting: giftMoney(sum.waiting),
      ...(typeof sum.held === 'number' ? { held: giftMoney(sum.held) } : {}),
      ...(typeof sum.frozen === 'number' ? { frozen: giftMoney(sum.frozen) } : {}),
      ...(typeof sum.refunded === 'number' ? { refunded: giftMoney(sum.refunded) } : {})
    },
    error: ok ? '' : str(r.error) || SILENT
  };
}

/** Що реєстр каже про один номер. */
export interface GiftRow {
  /** Купівля з цим номером. */
  cert: GiftCert | null;
  /** Списання за цим номером. */
  spend: GiftSpend | null;
}

/** Один номер просто зараз. Дані pay-map бувають старі на пів
 *  хвилини, а скасовують і списують саме в цю мить. null — реєстр
 *  не відповів: це «не знаємо», а не «нічого немає». */
export async function giftRow(workerUrl: string, key: string, orderNum: string): Promise<GiftRow | null> {
  const r = await ask(workerUrl, { type: 'gift-list', key, orderNum });
  if (r.ok !== true) return null;
  // старий воркер поля orderNum не знає й віддає весь список
  if (Array.isArray(r.certs)) {
    const certs = r.certs.map(toCert);
    const owner = certs.find((c) => c.spends.some((s) => s.orderNum === orderNum));
    const spend = owner?.spends.find((s) => s.orderNum === orderNum);
    return {
      cert: certs.find((c) => c.orderNum === orderNum) ?? null,
      spend: spend && owner ? { ...spend, code: owner.code } : null
    };
  }
  if (!('cert' in r) && !('spend' in r)) return null;
  const cert = toCert(r.cert);
  const spend = toSpend(r.spend);
  return { cert: cert.orderNum ? cert : null, spend: spend.orderNum ? spend : null };
}

export type GiftOp =
  /** Повернути на сертифікат; без суми — усе, що списали. */
  | {
      op: 'back';
      orderNum: string;
      amount?: number;
      /** Скільки вже повернуто на екрані менеджера. Не збіглось із
       *  реєстром — той відмовить, а не поверне вдруге. */
      returned: number;
    }
  /** Списати з сертифіката за номером замовлення. */
  | {
      op: 'apply';
      orderNum: string;
      code: string;
      /** Скільки взяти з коду щонайбільше: товари після знижок, але
       *  не більше за ще не сплачене. */
      want: number;
      /** Сума всього замовлення, з доставкою. */
      total: number;
      /** Скільки вже сплачено карткою — так, як це бачить менеджер.
       *  У банку більше — воркер відмовить: екран застарів. */
      card: number;
      shipping: number;
      /** Рахунок замовлення: воркер погасить його або відмовить,
       *  якщо за ним уже платять. */
      previousInvoiceId: string;
    }
  /** Списати відкладене: замовлення записане, а браузер покупця до
   *  списання не дійшов. */
  | { op: 'take'; orderNum: string }
  /** Замовлення змінили після списання: total — усе, з доставкою,
   *  до сертифіката. Доплату реєстр рахує сам. */
  | { op: 'price'; orderNum: string; total: number; shipping: number }
  /** Привʼязати до іншого кабінету; '' — відвʼязати. orderNum —
   *  номер КУПІВЛІ (G-…). */
  | { op: 'mail'; orderNum: string; mail: string }
  /** orderNum — номер КУПІВЛІ (G-…). */
  | { op: 'block' | 'unblock'; orderNum: string; note: string };

export async function giftSet(
  workerUrl: string,
  key: string,
  op: GiftOp
): Promise<{
  ok: boolean;
  error: string;
  reason: string;
  lost: boolean;
  /** op 'price': доплата в реєстрі тепер інша. */
  changed: boolean;
  /** reason 'less': скільки вільно просто зараз. */
  left: number;
  /** reason 'less': номер замовлення, що тримає решту. */
  holder: string;
  cert?: GiftCert;
  spend?: GiftSpend;
}> {
  const r = await ask(workerUrl, { ...op, type: 'gift-set', key });
  const ok = r.ok === true;
  const cert = toCert(r.cert);
  const spend = toSpend(r.spend);
  return {
    ok,
    error: ok ? '' : str(r.error) || SILENT,
    reason: ok ? '' : str(r.reason),
    lost: r.lost === true,
    changed: r.changed === true,
    left: giftMoney(r.left),
    holder: str(r.holder),
    ...(cert.orderNum ? { cert } : {}),
    ...(spend.orderNum ? { spend } : {})
  };
}
