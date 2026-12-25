/* ============================================================
   REYTER — оплата сертифікатом
   ------------------------------------------------------------
   Чисті правила для оформлення й повторної оплати: скільки
   спишеться, скільки доплатити, чи можна вести людину в банк.
   Без React і мережі — запити приходять функціями.

   Три правила, заради яких файл існує окремо:
   • у банк — лише на ту суму, яку людина щойно бачила;
   • у базу — рівно ті числа, з яких воркер порахував рахунок;
   • повтор того самого замовлення йде під тим самим номером:
     тоді й запис у базі, і списання — ті самі, а не другі.
   ============================================================ */

import { uah } from './catalog';
import { dueOf, giftBuyOf, giftLooksLike, giftMoney, giftNormalize, giftPayOf, isGiftBuy, type GiftPay } from './gift';
import { t as ui } from './i18n';
import { buildMessage, type Confirm, type Order } from './order';
import type { BillSums, payCreate, PayInvoice, PayLine, Replaces } from './pay';
import { promoNormalize } from './promo';
import type { Lang } from './types';

/* ---------- Що ввели в єдине поле ---------- */

/** code '' у сертифіката — набрано не повністю: серед промокодів
 *  такий шукати нема чого.
 *  maybe — вставили без «RG-»: якщо такого промокоду немає, це він. */
export type CodeInput = { kind: 'gift' | 'promo'; code: string; maybe?: string };

/* «RG» набирають і кирилицею, а вставляють разом із підписом:
   «Код: RG-… на 1000 грн». Шукаємо код усередині.
   Без (?<!…): Safari до 16.4 на такому виразі падає. */
const HEAD = /(?:^|[^\p{L}\p{N}])(?:[RР][GГ]|PГ)/iu;
const BODY = /^[^\p{L}\p{N}]*((?:[\p{L}\p{N}][^\p{L}\p{N}]*){9}[\p{L}\p{N}])(?:[^\p{L}\p{N}]|[RР][GГ]|$)/iu;

export function readCode(raw: string): CodeInput | null {
  const text = raw.slice(0, 300);
  for (let at = 0; ; ) {
    const head = HEAD.exec(text.slice(at));
    if (!head) break;
    const rest = text.slice(at + head.index + head[0].length);
    const code = giftNormalize('RG' + (BODY.exec(rest)?.[1] ?? ''));
    if (code) return { kind: 'gift', code };
    at = text.length - rest.length;
  }
  const head = HEAD.exec(text);
  if (head && giftLooksLike('RG' + text.slice(head.index + head[0].length))) return { kind: 'gift', code: '' };

  const code = promoNormalize(raw);
  if (!code) return null;
  const maybe = giftNormalize('RG' + raw);
  return { kind: 'promo', code, ...(maybe ? { maybe } : {}) };
}

/** Код у всьому, що вставили. readCode читає перші 300 знаків, а в
 *  пересланому повідомленні код буває й далі. */
export function findCode(raw: string): string {
  for (let at = 0; at < raw.length; at += 200) {
    const read = readCode(raw.slice(at, at + 300));
    const code = read?.kind === 'gift' ? read.code : at ? '' : read?.maybe;
    if (code) return code;
  }
  return '';
}

/** need — порожньо, chars — знаки, яких у коді не буває, promo — схоже
 *  на промокод, shape — решта. */
export type CodeWhy = 'need' | 'chars' | 'promo' | 'shape';

/** Чому це не код сертифіката. «Не повністю» у відповідь на десять
 *  знаків змушує їх рахувати, а річ в одній літері. */
export function whyNot(raw: string): CodeWhy {
  const text = raw.trim();
  if (!text) return 'need';
  const body = text.replace(/^(?:[RР][GГ]|PГ)/iu, '');
  const ours = body !== text || /^[\p{L}\p{N}]{5}-[\p{L}\p{N}]{5}$/u.test(text);
  if (!ours) return /^(?=.*\p{L})\S{3,24}$/u.test(text) ? 'promo' : 'shape';
  const signs = body.replace(/[^\p{L}\p{N}]/gu, '');
  // О й І — ще й кирилицею
  return signs.length === 10 && /[01ILOUОІ]/iu.test(signs) ? 'chars' : 'shape';
}

const REASONS = ['shape', 'missing', 'blocked', 'empty'];

/** Ключ тексту відмови. Незнайома причина — технічна: сказати про
 *  неї «такого немає» означало б збрехати про справжній код. */
export function giftReasonKey(reason: string | undefined): string {
  return 'giftpay.' + (REASONS.includes(reason || '') ? reason : 'offline');
}

/** Чому не списалось за вже записаним замовленням. */
export function giftTakeRefusal(r: { reason: string; error: string }, lang: Lang): string {
  if (lang === 'uk' && r.error) return r.error;
  return ui(REASONS.includes(r.reason) ? 'giftpay.' + r.reason : r.reason === 'off' ? 'giftpay.offline' : 'giftpay.notNow', lang);
}

/* Причину цих відмов воркер каже лише словами; що слова ті самі,
   стежить tools/gift-pay-check.ts. */
const HELD = /тримає інше замовлення/i;
const OFTEN = /вже виставляли кілька рахунків/i;
const MINUTE = /спробуйте (?:за (?:кілька )?хвилин|ще раз|трохи згодом)|зачекайте хвилину/i;
const NO_GOODS = /жодного товару/i;

/** Чому воркер відмовив — його словами: «нічого не лишилось» і
 *  «саме оплачують іншим замовленням» для сайту одна причина, а
 *  для людини різні речі. Слова ці українські, тож англійською
 *  кажемо своє.
 *
 *  «Не дочекались, натисніть ще раз» — лише коли відповіді й справді
 *  немає: на відмову тиснути ще раз марно. */
export function giftRefusal(bill: Pick<PayInvoice, 'reason' | 'error' | 'lost'>, lang: Lang): string {
  if (bill.lost || !bill.error || bill.reason === 'num') return ui('giftpay.retry', lang);
  if (lang === 'uk') return bill.error;
  const key = HELD.test(bill.error) ? 'giftpay.held'
    : REASONS.includes(bill.reason || '') ? giftReasonKey(bill.reason)
    : NO_GOODS.test(bill.error) ? 'giftpay.noGoods'
    : OFTEN.test(bill.error) ? 'giftpay.often'
    : MINUTE.test(bill.error) ? 'giftpay.minute'
    : 'giftpay.refused';
  return ui(key, lang);
}

/* ---------- Скільки спишеться ---------- */

/** Сертифікат, застосований на формі. */
export interface GiftApplied {
  code: string;
  /** Залишок — разом із тим, що тримають інші неоплачені замовлення. */
  left: number;
  /** Скільки з нього вільно просто зараз, якщо менше за left. */
  can?: number;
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
  const left = giftMoney(gift.left);
  const off = Math.min(sum, left, giftMoney(gift.can ?? left));
  return { off, due: sum - off + giftMoney(shipping), after: left - off };
}

/* ---------- Номер, що переживає збій ----------
   За номером реєстр тримає гроші, а база — документ. Той самий
   номер удруге нічого не додасть ні там, ні там, тож памʼятаємо
   його, доки замовлення не записане, — для всіх вкладок. */

export interface GiftTry {
  num: string;
  /** Відбиток замовлення. Змінилось хоч щось — номер новий. */
  print: string;
  /** Коли номер узято, мс. */
  at: number;
  /** Рахунки, які встигли виставитись, але покупця туди не повели. */
  previous: string[];
  /** Суми, з якими замовлення вже пробували записати. З іншими той
   *  самий документ був би неправдою. */
  wrote?: string;
  /** Лист чи Telegram про це замовлення вже дійшли. */
  told?: boolean;
  /** Код, яким платили: ним доводимо воркерові, що номер наш. */
  code?: string;
  /** Покинуті спроби після останнього прийнятого замовлення, новіші —
   *  перші. Називаємо їх усі й щоразу: заміну, про яку запит мовчить,
   *  воркер вважає новішою за нього. */
  olds?: GiftOld[];
}

export interface GiftOld extends Replaces {
  /** Пробували записати в базу: запис стоїть у черзі браузера й може
   *  зʼявитись у магазину сам. */
  wrote?: boolean;
}

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

const TRY_KEY = 'reyter:gift-try';
const TRY_LIFE = 24 * 3600_000;

function browserStore(): Store | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

/* Сховище буває закрите — тоді памʼятаємо, поки жива сторінка. */
let kept: GiftTry | null = null;

export function giftTryRead(store: Store | null = browserStore()): GiftTry {
  try {
    if (!store) return kept ?? { num: '', print: '', at: 0, previous: [] };
    const raw = JSON.parse(store.getItem(TRY_KEY) || '{}') as Partial<GiftTry> | null;
    const str = (v: unknown) => (typeof v === 'string' ? v : '');
    return {
      num: str(raw?.num),
      print: str(raw?.print),
      at: Number(raw?.at) || 0,
      previous: Array.isArray(raw?.previous) ? raw.previous.filter((x) => x && typeof x === 'string') : [],
      ...(raw?.wrote ? { wrote: str(raw.wrote) } : {}),
      ...(raw?.told === true ? { told: true } : {}),
      ...(raw?.code ? { code: str(raw.code) } : {}),
      ...(Array.isArray(raw?.olds) && raw.olds.length ? { olds: raw.olds.filter((x) => str(x?.orderNum)) } : {})
    };
  } catch {
    return kept ?? { num: '', print: '', at: 0, previous: [] };
  }
}

export function giftTrySave(memo: GiftTry, store: Store | null = browserStore()): void {
  kept = memo;
  try {
    store?.setItem(TRY_KEY, JSON.stringify(memo));
  } catch {
    /* лишається памʼять сторінки */
  }
}

/** Замовлення змінилось: наступне піде під новим номером, а цей
 *  лишається в переліку на скасування. */
export function giftTryLeave(memo: GiftTry): GiftTry {
  const { num, code, previous, wrote, olds = [] } = memo;
  const list = num && code ? [{ orderNum: num, code, ...(wrote ? { wrote: true } : {}) }, ...olds] : olds;
  return { num: '', print: '', at: 0, previous, ...(list.length ? { olds: list.slice(0, 10) } : {}) };
}

const replacesOf = (memo: GiftTry): Replaces[] =>
  (memo.olds ?? []).map(({ orderNum, code }) => ({ orderNum, ...(code ? { code } : {}) }));

/** Покинуті номери, які магазин ще може побачити. */
export const giftTryWritten = (store: Store | null = browserStore()): string[] =>
  (giftTryRead(store).olds ?? []).filter((x) => x.wrote).map((x) => x.orderNum);

/** База відхилила саме ці числа: під цим номером нічого не записано,
 *  тож виправлене замовлення йде під ним же. */
export function giftTryRefused(num: string, store: Store | null = browserStore()): void {
  const memo = giftTryRead(store);
  if (memo.num === num) giftTrySave({ ...memo, print: '', wrote: undefined }, store);
}

/** За цим номером заплачено: скасовувати його вже не треба. */
export function giftTryPaid(num: string, store: Store | null = browserStore()): void {
  const memo = giftTryRead(store);
  if (memo.num === num) giftTryDone(store);
  else if (memo.olds?.some((x) => x.orderNum === num)) giftTrySave({ ...memo, olds: memo.olds.filter((x) => x.orderNum !== num) }, store);
}

/** Замовлення записане: наступне — вже інше, навіть таке саме. */
export function giftTryDone(store: Store | null = browserStore()): void {
  kept = null;
  try {
    store?.removeItem(TRY_KEY);
  } catch {
    /* сховище закрите — там нічого й немає */
  }
}

/** Магазин про замовлення вже знає: повтор не має слати вдруге. */
export function giftTryTold(num: string, store: Store | null = browserStore()): void {
  const memo = giftTryRead(store);
  if (memo.num === num) giftTrySave({ ...memo, told: true }, store);
}

/** Відбиток замовлення: усе, що ляже в базу, — що, кому, куди й як
 *  звʼязатись. Повтор під тим самим номером документа вже не
 *  виправить, тож змінене мусить дістати новий. Грошей тут немає: подорожчав
 *  товар, а замовлення те саме, і рахунок за ним теж. */
export function giftPrint(o: {
  code: string;
  promo: string;
  loyalty: boolean;
  shipping: number;
  items: { id: string; size?: string | null; qty: number; parts?: { id: string; size?: string | null }[] | null }[];
  phone: string;
  email: string;
  address: string;
  name: string;
  comment?: string;
  confirm?: Confirm;
}): string {
  const by = o.confirm;
  return JSON.stringify([
    o.code, o.promo, o.loyalty, o.shipping,
    o.items.map((i) => [i.id, i.size || '', i.qty, (i.parts || []).map((x) => [x.id, x.size || ''])]),
    o.phone.replace(/\D/g, '').slice(-9), o.email.toLowerCase(), o.address,
    o.name, o.comment || '',
    by ? [by.method, by.messenger, by.phoneMode, by.altPhone, by.telegram || ''] : []
  ]);
}

/* ---------- Відповідь воркера ---------- */

export type GiftVerdict =
  /** Усе збіглось: записати замовлення й вести далі. */
  | { do: 'write'; off: number }
  /** Сертифікат покриває не стільки: показати нове й чекати згоди. */
  | { do: 'ask'; gift: GiftApplied }
  /** Товари, знижка чи доставка в рахунку інші, ніж на екрані.
   *  sums — які саме, gift — сертифікат за ними. */
  | { do: 'stale'; sums?: BillSums; gift: GiftApplied }
  /** Сертифікат не приймають: зняти й пояснити. */
  | { do: 'drop' }
  /** Це замовлення вже оформлено новішим — в іншій вкладці. */
  | { do: 'gone' }
  /** Гроші тимчасово тримає інше замовлення: лишити й повторити. */
  | { do: 'busy' }
  /** Попередня спроба вже оплачена (або саме оплачується): другого
   *  замовлення мовчки не оформлюємо. */
  | { do: 'before'; num: string; paid: boolean }
  /** Сертифікат справний, підвела техніка: лишити й повторити. */
  | { do: 'off' }
  /** Номер зайнятий: узяти новий. */
  | { do: 'num' }
  /** Воркер про сертифікати не знає: рахунок на повну суму. */
  | { do: 'old' }
  /** Немає звʼязку або рахунок не виставився. */
  | { do: 'fail' };

/** Числа, з яких рахували екран. */
export interface GiftSeen {
  subtotal: number;
  discount: number;
  shipping: number;
  gift: GiftApplied;
}

/** Що робити далі. */
export function giftVerdict(bill: PayInvoice, seen: GiftSeen): GiftVerdict {
  const { subtotal, discount, shipping, gift } = seen;

  if (bill.before) return { do: 'before', num: bill.before.orderNum, paid: bill.before.paid };
  if (bill.gone) return { do: 'gone' };
  if (bill.giftError) {
    if (bill.reason === 'num') return { do: 'num' };
    if (bill.reason === 'empty' && HELD.test(bill.error)) return { do: 'busy' };
    return { do: REASONS.includes(bill.reason || '') ? 'drop' : 'off' };
  }
  /* Замовлення ще не записане, а за номером уже платили — отже,
     номер належить комусь іншому. Записати під ним своє означало
     б показати магазинові чужі гроші як свої. */
  if (bill.paidAlready) return { do: 'num' };
  if (!bill.ok) return { do: 'fail' };
  if (bill.gift?.code !== gift.code) return { do: 'old' };
  const free = bill.paid || !!bill.covered;
  if (!free && !bill.pageUrl) return { do: 'fail' };

  const { off, left } = bill.gift;
  const due = free ? 0 : bill.amount;
  const goods = Math.max(0, subtotal - discount);

  /* За цим номером уже списано, і за інше: він не наш. */
  if (bill.paid && off !== goods + shipping) return { do: 'num' };

  const next: GiftApplied = { code: gift.code, left: off + left };
  const agree = (net: number) => {
    /* Решту тримає чуже неоплачене замовлення: на балансі вона є, а
       взяти її зараз не можна. */
    if (giftSplit(net, 0, next).off !== off) next.can = off;
    return next;
  };

  const sums = bill.sums;
  if (sums && (sums.goods !== subtotal || sums.discount !== discount || sums.shipping !== shipping)) {
    return { do: 'stale', sums, gift: agree(Math.max(0, sums.goods - sums.discount)) };
  }
  if (off + due !== goods + shipping) return { do: 'stale', gift: agree(goods) };

  if (off === giftSplit(goods, shipping, gift).off) return { do: 'write', off };
  return { do: 'ask', gift: agree(goods) };
}

type Create = (num: string, previous: string[], replaces: Replaces[]) => Promise<PayInvoice>;

/** Рахунок на замовлення із сертифікатом: номер, повтори, памʼять
 *  про виставлені рахунки. */
export async function giftBill(input: GiftSeen & {
  print: string;
  now?: number;
  store?: Store | null;
  newNum: () => string;
  create: Create;
}): Promise<{ num: string; bill: PayInvoice; verdict: GiftVerdict }> {
  const { print, now = Date.now(), store = browserStore() } = input;
  let memo = giftTryRead(store);
  const age = now - memo.at;
  const { subtotal, discount, shipping, gift } = input;
  const sums = [subtotal, discount, giftSplit(Math.max(0, subtotal - discount), shipping, gift).off].join();
  const other = (!!memo.print && memo.print !== print) || (!!memo.wrote && memo.wrote !== sums);
  if (other || age < 0 || age > TRY_LIFE) memo = giftTryLeave(memo);

  for (let attempt = 1; ; attempt++) {
    // номер лягає у сховище ДО запиту: загубитись може саме відповідь
    if (!memo.num) Object.assign(memo, { num: input.newNum(), at: now });
    Object.assign(memo, { print, code: gift.code });
    giftTrySave(memo, store);

    const { num } = memo;
    const bill = await input.create(num, [...memo.previous], replacesOf(memo));
    if (bill.ok) {
      // воркер щойно погасив попередні — далі пильнуємо лише цей
      memo.previous = bill.invoiceId ? [bill.invoiceId] : [];
      giftTrySave(memo, store);
    }
    const verdict = giftVerdict(bill, input);
    if (verdict.do === 'write') giftTrySave({ ...memo, wrote: sums }, store);
    // про оформлене сказали: наступне натискання — свідома нова покупка
    if (verdict.do === 'gone' || (verdict.do === 'before' && verdict.paid)) giftTryDone(store);
    if (verdict.do !== 'num') return { num, bill, verdict };

    memo = giftTryLeave(memo);
    giftTrySave(memo, store);
    if (attempt === 2) return { num, bill, verdict: { do: 'fail' } };
  }
}

/** Рахунок без сертифіката. Перед тим пробували з ним — воркер спершу
 *  скасовує ту спробу; без його слова другої оплати не починаємо. */
export async function cardBill(input: {
  num: string;
  store?: Store | null;
  create: Create;
}): Promise<{ bill: PayInvoice; stop: '' | 'gone' | 'before' | 'off' }> {
  const { num, store = browserStore(), create } = input;
  const memo = giftTryLeave(giftTryRead(store));
  const replaces = replacesOf(memo);
  if (!replaces.length) return { bill: await create(num, memo.previous, []), stop: '' };

  /* Відповідь може загубитись, а заміна — відбутись: наступна спроба
     мусить назвати й цей номер. */
  memo.olds = [{ orderNum: num }, ...memo.olds!].slice(0, 10);
  giftTrySave(memo, store);
  const bill = await create(num, [...memo.previous], replaces);
  if (bill.ok) giftTrySave({ ...memo, previous: bill.invoiceId ? [bill.invoiceId] : [] }, store);

  const stop = bill.gone ? 'gone' : bill.before ? 'before' : bill.lost || bill.reason === 'off' ? 'off' : '';
  if (stop === 'gone' || bill.before?.paid) giftTryDone(store);
  return { bill, stop };
}

/** Замовлення за числами воркера, на які людина погодилась: наші з
 *  ними не зійшлись навіть після перечитування цін. */
export function withSums(order: Order, sums: BillSums): Order {
  return {
    ...order,
    subtotal: sums.goods,
    discount: sums.discount,
    promoOff: sums.promoOff,
    loyaltyOff: sums.loyalty,
    shipping: sums.shipping,
    total: Math.max(0, sums.goods - sums.discount) + sums.shipping
  };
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
  phone: string;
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
  const customer = (o.customer || {}) as { email?: unknown; phone?: unknown };
  return {
    num: String(o.num ?? ''),
    items: items
      .filter((i) => i?.id)
      .map((i) => ({ id: String(i.id), size: String(i.size ?? ''), qty: Number(i.qty) || 1 })),
    promo: typeof o.promoCode === 'string' ? o.promoCode : '',
    shipping: Number(o.shipping) || 0,
    email: typeof customer.email === 'string' ? customer.email : '',
    phone: typeof customer.phone === 'string' ? customer.phone : '',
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
    /* За телефоном воркер упізнає, що відкладене із сертифіката
       відпускає та сама людина. */
    phone: o.phone,
    ...(o.gift && !ctx.skipGift ? { gift: o.gift.code } : {})
  };
}

/** take — закриває сертифікат, лишилось списати. */
export type PayAgainVerdict = 'gone' | 'paid' | 'take' | 'go' | 'ask' | 'nogift' | 'old' | 'fail';

/** seen — сума, яку людина бачила перед натисканням; gift — чи
 *  просили сертифікат. */
export function payAgainVerdict(bill: PayInvoice, seen: number, gift: boolean): PayAgainVerdict {
  if (bill.gone) return 'gone';
  if (bill.paidAlready || (bill.ok && bill.paid)) return 'paid';
  if (bill.giftError) return [...REASONS, 'num'].includes(bill.reason || '') ? 'nogift' : 'fail';
  if (bill.ok && bill.covered) return 'take';
  if (!bill.ok || !bill.pageUrl) return 'fail';
  if (gift && !bill.gift) return 'old';
  return bill.amount === seen ? 'go' : 'ask';
}

/* ---------- Доставка, яку платять у відділенні ---------- */

/** Рядок про доставку, яка не входить у сплачене, або ''. Без нього
 *  «До сплати 0 грн» обіцяє більше, ніж є.
 *
 *  shipLater оформлення пише лише тоді, коли доставка не безкоштовна:
 *  за самим shipping: 0 цього не видно. true — суми ще не знали. */
export function shipLaterLine(o: unknown, lang: Lang): string {
  const order = (o || {}) as { customer?: { shipLater?: unknown }; shipping?: unknown };
  if (giftMoney(order.shipping)) return '';
  const buy = isGiftBuy(order) ? giftBuyOf(order) : null;
  if (!giftPayOf(order) && !(buy?.kind === 'print' && buy.who === 'self')) return '';
  const sum = giftMoney(order.customer?.shipLater);
  if (sum) return ui('giftpay.atBranch', lang).replace('{sum}', '≈' + uah(sum, lang));
  return buy || order.customer?.shipLater ? ui('giftpay.atBranchPlain', lang) : '';
}

/* ---------- Дві вкладки й мовчання ---------- */

type Goods = { id?: unknown; size?: unknown; qty?: unknown }[] | null | undefined;

/** Чи це ті самі товари, хай і в іншому порядку. */
export function sameGoods(a: Goods, b: Goods): boolean {
  const list = (x: Goods) => (x ?? []).map((i) => [i.id, i.size || '', Number(i.qty) || 1].join('|')).sort().join('\n');
  return list(a) === list(b);
}

/** Дочекатись не довше, ніж ms. undefined — не дочекались. */
export function within<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise((done, fail) => {
    const timer = setTimeout(() => done(undefined), ms);
    work.then(done, fail).finally(() => clearTimeout(timer));
  });
}

/** Замовлення із сертифікатом у цьому браузері оформлюємо по черзі.
 *  Повертає, чим чергу звільнити. */
export function giftLock(): Promise<() => void> {
  return new Promise((got) => {
    if (typeof navigator === 'undefined' || !navigator.locks) return got(() => {});
    navigator.locks
      .request('reyter:gift-order', () => new Promise<void>((free) => got(free)))
      .catch(() => got(() => {}));
  });
}
