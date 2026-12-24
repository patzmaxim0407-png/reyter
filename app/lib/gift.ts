/* ============================================================
   REYTER — подарунковий сертифікат
   ------------------------------------------------------------
   Чистий модуль: без React, Firebase і мережі. Його беруть і
   магазин, і адмінка, і Node-перевірки.

   Правда про коди й залишки живе лише в реєстрі воркера. Те, що
   лежить у документі замовлення (customer.gift), — памʼять для
   показу, а не доказ оплати: документ пише браузер.

   Документи приходять із бази брудними — рядки замість чисел,
   відсутні поля, чужі типи. Читання тут мусить це терпіти:
   один кривий запис не має валити цілий список замовлень.
   ============================================================ */

import { t as ui } from './i18n';
import type { Lang, OrderItem } from './types';

/* ---------- Константи ----------
   Ті самі числа й алфавіт тримає worker/gifts.js: воркер
   викладають окремо, спільного файла в них немає. Однаковість
   стереже tools/gift-check.ts. */

/** Найменший номінал, грн. */
export const GIFT_MIN = 550;
/** Технічна межа: правила бази приймають суму до 1 000 000 разом
 *  із послугою й доставкою. */
export const GIFT_MAX = 900000;
/** Послуга: друк або оформлення електронного, грн. */
export const GIFT_FEE: Readonly<Record<GiftKind, number>> = { print: 100, online: 50 };
/** Оголошена вартість посилки: папір можна передрукувати, а
 *  номінал у ній не лежить. */
export const GIFT_DECLARED = 300;
export const GIFT_CARD_ID = 'GIFT-CARD';
export const GIFT_FEE_ID = 'GIFT-FEE';
/** Без 0/O, 1/I/L і без S, Z, B: на папері їх плутають із 5, 2, 8. */
export const GIFT_ALPHABET = '23456789ACDEFGHJKMNPQRTVWXY';

export type GiftKind = 'print' | 'online';
export type GiftWho = 'self' | 'other';
export type GiftVia = 'email' | 'telegram' | 'whatsapp' | 'viber';

/** Купівля сертифіката — лежить у customer.giftBuy. */
export interface GiftBuy {
  nominal: number;
  fee: number;
  kind: GiftKind;
  /** На чиє імʼя сертифікат. */
  toName: string;
  /** Кому надсилаємо: покупцеві чи одразу тому, кому дарують. */
  who: GiftWho;
  /** Друкований іншій людині: отримувач посилки. */
  receiver?: { name: string; phone: string };
  /** Електронний: чим надіслати. */
  via?: GiftVia;
  /** Електронний: пошта, телефон або логін. */
  at?: string;
}

/** Оплата сертифікатом — лежить у customer.gift. */
export interface GiftPay {
  code: string;
  off: number;
}

/** Те, що досить знати про замовлення. Поля unknown навмисно:
 *  сюди потрапляє документ із бази, а не наш обʼєкт. */
export interface GiftSource {
  num?: unknown;
  items?: unknown;
  customer?: unknown;
}

/* ---------- Код ---------- */

const TWINS: Readonly<Record<string, string>> = {
  А: 'A', В: 'B', Е: 'E', К: 'K', М: 'M', Н: 'H', О: 'O', Р: 'P',
  С: 'C', Т: 'T', Х: 'X', У: 'Y', І: 'I', З: '3'
};
const LOOKALIKE: Readonly<Record<string, string>> = { S: '5', Z: '2', B: '8' };
const BODY_RE = new RegExp('^[' + GIFT_ALPHABET + ']{10}$');

function giftClean(raw: unknown): string {
  if (typeof raw !== 'string' && typeof raw !== 'number') return '';
  return String(raw)
    .toUpperCase()
    .replace(/[^\p{L}\p{Nd}]/gu, '')
    .replace(/[АВЕКМНОРСТХУІЗ]/g, (ch) => TWINS[ch]);
}

/** Код до єдиного вигляду RG-XXXXX-XXXXX. Не вийшло — ''. */
export function giftNormalize(raw: unknown): string {
  const s = giftClean(raw);
  if (!s.startsWith('RG')) return '';
  const body = s.slice(2).replace(/[SZB]/g, (ch) => LOOKALIKE[ch]);
  return BODY_RE.test(body) ? 'RG-' + body.slice(0, 5) + '-' + body.slice(5) : '';
}

/** Схоже на код сертифіката, хай навіть недописаний: такий не
 *  шукаємо серед промокодів. */
export function giftLooksLike(raw: unknown): boolean {
  const s = giftClean(raw);
  return s.startsWith('RG') && s.length >= 6;
}

/* ---------- Гроші ---------- */

/** Сума з чужих рук: число або рядок («1 000», «700 грн»).
 *  Відʼємне й незрозуміле — нуль, а не NaN на екрані. */
export function giftMoney(raw: unknown): number {
  if (typeof raw === 'number') return Number.isFinite(raw) && raw > 0 ? raw : 0;
  if (typeof raw !== 'string') return 0;
  const s = raw.replace(/\s/g, '').replace(/грн\.?$/i, '').replace(',', '.');
  return /^\d+(\.\d+)?$/.test(s) ? giftMoney(Number(s)) : 0;
}

/** Номінал, який людина вписала сама. Приймаємо лише те, що
 *  читається однозначно: «5e3» чи «1000,50» не вгадуємо, а просимо
 *  вписати суму ще раз.
 *
 *  З 'min' і 'max' value — вписане число (його показує живий
 *  перегляд), тож придатність суми визначає error, а не value. */
export function giftNominal(raw: unknown): { value: number; error: '' | 'empty' | 'min' | 'max' } {
  const s = (typeof raw === 'string' || typeof raw === 'number' ? String(raw) : '')
    .replace(/\s/g, '')
    .replace(/^(?:₴|uah)/i, '')
    .replace(/(?:₴|uah|грн\.?|гривень|гривні)$/i, '');
  if (/^[-−–]\d+(?:[.,]\d+)?$/.test(s)) return { value: 0, error: 'min' };

  const whole = /^\d{1,3}(?:[.,]\d{3})+$/.test(s)
    ? s.replace(/[.,]/g, '') // «1,000» — так пишуть тисячі англійською
    : s.replace(/[.,]0{1,2}$/, ''); // «1000,00» — та сама ціла сума
  if (!/^\d+$/.test(whole)) return { value: 0, error: 'empty' };

  const value = Math.min(Number(whole), Number.MAX_SAFE_INTEGER);
  return { value, error: value < GIFT_MIN ? 'min' : value > GIFT_MAX ? 'max' : '' };
}

/* ---------- Позиції купівлі ----------
   Назви нейтральні: вони потрапляють у публічне відстеження. */

export function giftItems(nominal: number, kind: GiftKind, lang: Lang = 'uk'): OrderItem[] {
  const row = (id: string, name: string, price: number): OrderItem => ({
    id,
    name,
    category: '',
    size: null,
    qty: 1,
    price
  });
  return [
    row(GIFT_CARD_ID, ui('gift.itemCard', lang), nominal),
    row(GIFT_FEE_ID, ui(kind === 'online' ? 'gift.itemOnline' : 'gift.itemPrint', lang), GIFT_FEE[kind])
  ];
}

export function isGiftItem(id: unknown): boolean {
  return id === GIFT_CARD_ID || id === GIFT_FEE_ID;
}

/* ---------- Читання замовлення ---------- */

type Loose = Record<string, unknown>;

function obj(v: unknown): Loose | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Loose) : null;
}

function str(v: unknown): string {
  return typeof v === 'string' || typeof v === 'number' ? String(v).trim() : '';
}

function itemsOf(o: GiftSource | null | undefined): Loose[] {
  const list = o?.items;
  return Array.isArray(list) ? list.map(obj).filter((x): x is Loose => !!x) : [];
}

/** Чи це купівля сертифіката.
 *
 *  Номера досить: у відстеженні й повторній оплаті іншого немає.
 *  Далі вирішують позиції, і лише без них — поле покупця: воно
 *  не має перетворити замовлення зі звичайним товаром на купівлю. */
export function isGiftBuy(o: GiftSource | null | undefined): boolean {
  if (/^G-\d/.test(str(o?.num))) return true;
  const items = itemsOf(o);
  if (items.length) return items.some((i) => i.id === GIFT_CARD_ID);
  return !!giftBuyOf(o);
}

const VIA_TITLE: Readonly<Record<GiftVia, string>> = {
  email: '',
  telegram: 'Telegram',
  whatsapp: 'WhatsApp',
  viber: 'Viber'
};

function viaOf(v: unknown): GiftVia | undefined {
  return typeof v === 'string' && Object.keys(VIA_TITLE).includes(v) ? (v as GiftVia) : undefined;
}

export function giftBuyOf(o: GiftSource | null | undefined): GiftBuy | null {
  const b = obj(obj(o?.customer)?.giftBuy);
  if (!b) return null;

  const items = itemsOf(o);
  const price = (id: string) => giftMoney(items.find((i) => i.id === id)?.price);

  const nominal = giftMoney(b.nominal) || price(GIFT_CARD_ID);
  if (!nominal) return null;

  const via = viaOf(b.via);
  const kind: GiftKind =
    b.kind === 'online' || b.kind === 'print' ? b.kind : via ? 'online' : 'print';
  const out: GiftBuy = {
    nominal,
    fee: giftMoney(b.fee) || price(GIFT_FEE_ID) || GIFT_FEE[kind],
    kind,
    toName: str(b.toName),
    who: b.who === 'other' ? 'other' : 'self'
  };

  if (kind === 'print') {
    const r = obj(b.receiver);
    const receiver = { name: str(r?.name), phone: str(r?.phone) };
    if (receiver.name || receiver.phone) out.receiver = receiver;
  } else {
    const at = str(b.at);
    if (via) out.via = via;
    if (at) out.at = at;
  }
  return out;
}

export function giftPayOf(o: GiftSource | null | undefined): GiftPay | null {
  const g = obj(obj(o?.customer)?.gift);
  const code = giftNormalize(g?.code);
  const off = Math.round(giftMoney(g?.off));
  return code && off > 0 ? { code, off } : null;
}

/** Скільки платити грошима: сума замовлення мінус сертифікат. */
export function dueOf(o: { total?: unknown; customer?: unknown } | null | undefined): number {
  return Math.max(0, giftMoney(o?.total) - (giftPayOf(o)?.off ?? 0));
}

/** «Куди надіслати» одним рядком: для листа, Telegram і адмінки.
 *  delivery — готова адреса (addressLine), потрібна друкованому. */
export function giftSendLine(b: GiftBuy, delivery: string, t: (k: string) => string): string {
  if (b.kind === 'print') {
    const who = [b.receiver?.name, b.receiver?.phone].filter(Boolean).join(', ');
    return [delivery, who && t('gift.receiver') + ': ' + who].filter(Boolean).join(' · ');
  }
  const how = !b.via
    ? ''
    : b.via === 'email'
      ? t('gift.toEmail')
      : t('gift.toMessenger').replace('{via}', VIA_TITLE[b.via]);
  return [how, b.at].filter(Boolean).join(' ');
}
