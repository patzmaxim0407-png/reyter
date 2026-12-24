/* ============================================================
   REYTER — оплата сертифікатом
   ------------------------------------------------------------
   Чисті правила для оформлення й повторної оплати: скільки
   спишеться, скільки доплатити, чи можна вести людину в банк.
   Без React і мережі — запити приходять функціями.

   Два правила, заради яких файл існує окремо:
   • у банк — лише на ту суму, яку людина щойно бачила;
   • загублена відповідь воркера не списує сертифікат удруге:
     номер замовлення переживає і повтор, і перезавантаження.
   ============================================================ */

import { dueOf, giftLooksLike, giftMoney, giftNormalize, giftPayOf, isGiftBuy, type GiftPay } from './gift';
import { t as ui } from './i18n';
import { buildMessage, type Order } from './order';
import type { payCreate, PayInvoice, PayLine } from './pay';
import { promoNormalize } from './promo';
import type { Lang } from './types';

/* ---------- Що ввели в єдине поле ---------- */

/** code '' у сертифіката — набрано не повністю: серед промокодів
 *  такий шукати нема чого. */
export type CodeInput = { kind: 'gift' | 'promo'; code: string };

export function readCode(raw: string): CodeInput | null {
  if (giftLooksLike(raw)) return { kind: 'gift', code: giftNormalize(raw) };
  const code = promoNormalize(raw);
  return code ? { kind: 'promo', code } : null;
}

const REASONS = ['shape', 'missing', 'blocked', 'empty'];

/** Ключ тексту відмови. Незнайома причина — технічна: сказати про
 *  неї «такого немає» означало б збрехати про справжній код. */
export function giftReasonKey(reason: string | undefined): string {
  return 'giftpay.' + (REASONS.includes(reason || '') ? reason : 'offline');
}

/** Чому воркер відмовив — його словами: «нічого не лишилось» і
 *  «саме оплачують іншим замовленням» для сайту одна причина, а
 *  для людини різні речі. Слова ці українські, тож англійською
 *  кажемо своє. */
export function giftRefusal(bill: { reason?: string; error: string }, lang: Lang): string {
  if (lang === 'uk' && bill.error) return bill.error;
  return ui(REASONS.includes(bill.reason || '') ? giftReasonKey(bill.reason) : 'giftpay.retry', lang);
}

/* ---------- Скільки спишеться ---------- */

/** Сертифікат, застосований на формі. */
export interface GiftApplied {
  code: string;
  /** Скільки ним можна заплатити. Від кошика не залежить. */
  left: number;
  /** Воркер порахував інакше, ніж вийшло б із left. Діє, доки
   *  товари й доставка ті самі: для інших це вже чуже число. */
  quote?: { goods: number; shipping: number; off: number; due: number };
}

export interface GiftSplit {
  /** Спишеться з сертифіката. */
  off: number;
  /** Доплатити карткою. */
  due: number;
  /** Лишиться на балансі. */
  after: number;
}

/** goods — товари після всіх знижок; shipping — доставка, яка
 *  входить у суму. Доставку сертифікат не покриває. */
export function giftSplit(goods: number, shipping: number, gift: Omit<GiftApplied, 'code'>): GiftSplit {
  const sum = giftMoney(goods);
  const ship = giftMoney(shipping);
  const left = giftMoney(gift.left);
  const q = gift.quote;
  const mine = q && q.goods === goods && q.shipping === shipping ? q : null;
  const off = mine ? mine.off : Math.min(sum, left);
  return { off, due: mine ? mine.due : sum - off + ship, after: Math.max(0, left - off) };
}

/* ---------- Номер, що переживає збій ----------
   Реєстр списує за номером замовлення: той самий номер удруге не
   спише нічого. Тому номер памʼятаємо, доки замовлення не
   записане, — і в сховищі вкладки теж: після обриву людина
   найперше оновлює сторінку. */

export interface GiftTry {
  /** Код → номер, під яким його вже пробували списати. */
  nums: Record<string, string>;
  /** Рахунки, які встигли виставитись, але покупця туди не повели. */
  previous: string[];
}

type Store = Pick<Storage, 'getItem' | 'setItem'>;

const TRY_KEY = 'reyter:gift-try';

function tabStorage(): Store | null {
  try {
    return typeof window === 'undefined' ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

export function giftTryRead(store: Store | null = tabStorage()): GiftTry {
  try {
    const raw = JSON.parse(store?.getItem(TRY_KEY) || '{}') as Partial<GiftTry> | null;
    const nums: Record<string, string> = {};
    for (const [code, num] of Object.entries(raw?.nums || {})) {
      if (giftNormalize(code) === code && typeof num === 'string' && num) nums[code] = num;
    }
    const previous = Array.isArray(raw?.previous) ? raw.previous.filter((x) => x && typeof x === 'string') : [];
    return { nums, previous };
  } catch {
    return { nums: {}, previous: [] };
  }
}

export function giftTrySave(memo: GiftTry, store: Store | null = tabStorage()): void {
  try {
    store?.setItem(TRY_KEY, JSON.stringify(memo));
  } catch {
    /* сховище закрите — лишається памʼять сторінки */
  }
}

/** Скільки ще можна заплатити кодом. Якщо він уже списався під
 *  нашим номером, а відповідь загубилась, ці гроші лишаються
 *  нашими: повтор із тим самим номером їх не спише вдруге.
 *
 *  spent — відповідь orderPaid за тим номером. Гроші карткою там
 *  означають, що замовлення вже живе своїм життям. */
export function giftUsable(
  left: number,
  spent: { ok: boolean; paid: boolean; amount: number; gift?: { off: number } } | null
): number {
  const mine = spent?.ok && spent.paid && !spent.amount ? giftMoney(spent.gift?.off) : 0;
  return giftMoney(left) + mine;
}

/* ---------- Відповідь воркера ---------- */

export type GiftVerdict =
  /** Усе збіглось: записати замовлення й вести далі. */
  | { do: 'write'; off: number; left: number }
  /** Суми розійшлись: показати нові й чекати згоди. */
  | { do: 'ask'; gift: GiftApplied }
  /** Сертифікат не приймають: зняти й пояснити. */
  | { do: 'drop' }
  /** Сертифікат справний, підвела техніка: лишити й повторити. */
  | { do: 'off' }
  /** Номер чужий: узяти новий. */
  | { do: 'num' }
  /** Під цим номером уже списано за інший кошик. */
  | { do: 'spent'; off: number }
  /** Воркер про сертифікати не знає: рахунок на повну суму. */
  | { do: 'old' }
  /** Немає звʼязку або рахунок не виставився. */
  | { do: 'fail' };

/** Що робити далі. goods і shipping — ті, з яких рахували екран. */
export function giftVerdict(
  bill: PayInvoice,
  seen: { goods: number; shipping: number; gift: GiftApplied }
): GiftVerdict {
  const { goods, shipping, gift } = seen;

  if (bill.giftError) {
    if (bill.reason === 'num') return { do: 'num' };
    return { do: REASONS.includes(bill.reason || '') ? 'drop' : 'off' };
  }
  /* Замовлення ще не записане, а за номером уже платили — отже,
     номер належить комусь іншому. Записати під ним своє означало
     б показати магазинові чужі гроші як свої. */
  if (bill.paidAlready) return { do: 'num' };
  if (!bill.ok) return { do: 'fail' };
  if (bill.gift?.code !== gift.code) return { do: 'old' };
  if (!bill.paid && !bill.pageUrl) return { do: 'fail' };

  const { off, left } = bill.gift;
  const due = bill.paid ? 0 : bill.amount;

  /* Списане вже не зміниться, а в кошику тепер дорожче: записати
     таке замовлення означало б віддати різницю задарма. */
  if (bill.paid && off < goods + shipping) return { do: 'spent', off };

  const now = giftSplit(goods, shipping, gift);
  if (off === now.off && due === now.due) return { do: 'write', off, left };

  const next: GiftApplied = { code: gift.code, left: off + left };
  const plain = giftSplit(goods, shipping, next);
  if (plain.off !== off || plain.due !== due) next.quote = { goods, shipping, off, due };
  return { do: 'ask', gift: next };
}

/** Рахунок на замовлення із сертифікатом: номер, повтори, пам'ять
 *  про виставлені рахунки. memo міняємо на місці. */
export async function giftBill(input: {
  goods: number;
  shipping: number;
  gift: GiftApplied;
  memo: GiftTry;
  save: (memo: GiftTry) => void;
  newNum: () => string;
  create: (num: string, previous: string[]) => Promise<PayInvoice>;
}): Promise<{ num: string; bill: PayInvoice; verdict: GiftVerdict }> {
  const { memo, gift } = input;
  for (let attempt = 1; ; attempt++) {
    // номер лягає у сховище ДО запиту: загубитись може саме відповідь
    const num = (memo.nums[gift.code] ||= input.newNum());
    input.save(memo);

    const bill = await input.create(num, [...memo.previous]);
    if (bill.ok && bill.invoiceId) {
      // воркер щойно погасив попередні — далі пильнуємо лише цей
      memo.previous = [bill.invoiceId];
      input.save(memo);
    }
    const verdict = giftVerdict(bill, input);
    if (verdict.do !== 'num') return { num, bill, verdict };

    delete memo.nums[gift.code];
    input.save(memo);
    if (attempt === 2) return { num, bill, verdict: { do: 'fail' } };
  }
}

/** Замовлення записане: далі цей номер — уже його, а не наш. */
export function giftTryDone(memo: GiftTry, code: string): void {
  delete memo.nums[code];
  memo.previous = [];
}

/** Вписати в замовлення сертифікат — словами воркера, а не з
 *  екрана. Текст для Telegram перескладаємо: у ньому є і номер, і
 *  сума до сплати. */
export function withGift(order: Order, num: string, gift: GiftPay, t: (k: string) => string): Order {
  const customer = { ...order.customer };
  if (gift.off > 0) customer.gift = { code: gift.code, off: gift.off };
  const out: Order = { ...order, num, customer };
  out.message = buildMessage(out, t);
  return out;
}

/* ---------- Оплатити ще раз ---------- */

/** Усе, що треба знати про записане замовлення, щоб виставити за
 *  нього рахунок на ТУ САМУ суму. */
export interface PayAgainOrder {
  num: string;
  items: PayLine[];
  promo: string;
  shipping: number;
  email: string;
  loyalty: boolean;
  gift: GiftPay | null;
  /** Купівля сертифіката: суму знає реєстр. */
  buy: boolean;
  total: number;
  /** Скільки карткою — стільки людина бачить у картці. */
  due: number;
}

export function payAgainOrder(o: Record<string, unknown>): PayAgainOrder {
  const items = Array.isArray(o.items) ? (o.items as { id?: unknown; size?: unknown; qty?: unknown }[]) : [];
  const customer = (o.customer || {}) as { email?: unknown };
  return {
    num: String(o.num ?? ''),
    items: items
      .filter((i) => i?.id)
      .map((i) => ({ id: String(i.id), size: String(i.size ?? ''), qty: Number(i.qty) || 1 })),
    promo: typeof o.promoCode === 'string' ? o.promoCode : '',
    shipping: Number(o.shipping) || 0,
    email: typeof customer.email === 'string' ? customer.email : '',
    /* Відмовився від знижки рівня в кошику — не нав'язуємо й тут */
    loyalty: Number(o.loyaltyOff) > 0,
    gift: giftPayOf(o),
    buy: isGiftBuy(o),
    total: giftMoney(o.total),
    due: dueOf(o)
  };
}

/** Тіло запиту на повторний рахунок. */
export function payAgainInput(
  o: PayAgainOrder,
  ctx: { lang: Lang; idToken: string; previous: string[]; skipGift?: boolean }
): Parameters<typeof payCreate>[1] {
  const { lang, idToken, previous } = ctx;
  if (o.buy) return { orderNum: o.num, items: [], lang, previous };
  return {
    orderNum: o.num,
    items: o.items,
    promo: o.promo,
    shipping: o.shipping,
    email: o.email,
    lang,
    previous,
    idToken,
    loyalty: o.loyalty,
    ...(o.gift && !ctx.skipGift ? { gift: o.gift.code } : {})
  };
}

export type PayAgainVerdict = 'paid' | 'go' | 'ask' | 'nogift' | 'old' | 'fail';

/** seen — сума, яку людина бачила перед натисканням; gift — чи
 *  просили сертифікат. */
export function payAgainVerdict(bill: PayInvoice, seen: number, gift: boolean): PayAgainVerdict {
  if (bill.paidAlready || (bill.ok && bill.paid)) return 'paid';
  if (bill.giftError) return [...REASONS, 'num'].includes(bill.reason || '') ? 'nogift' : 'fail';
  if (!bill.ok || !bill.pageUrl) return 'fail';
  if (gift && !bill.gift) return 'old';
  return bill.amount === seen ? 'go' : 'ask';
}
