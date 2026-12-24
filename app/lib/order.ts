/* ============================================================
   REYTER — складання замовлення
   ------------------------------------------------------------
   Чисті функції: з кошика й даних покупця роблять обʼєкт
   замовлення, який далі лягає в Firestore, у localStorage і
   в текст для Telegram.

   Ключове правило: у замовленні зберігаються НАЗВИ, а не лише
   артикули. Каталог живий — товар перейменують, категорію
   видалять, комплект переберуть, — а лист, повідомлення й картка
   в адмінці мусять показувати те, що покупець бачив на момент
   покупки.
   ============================================================ */

import { catTitle, getProduct, fmt, type Catalogue } from './catalog';
import { addressLine, type Address } from './address';
import type { CartLine, OrderItem, OrderPart } from './types';

export interface Confirm {
  method: 'call' | 'messenger' | 'none';
  messenger: string;
  phoneMode: 'main' | 'other';
  altPhone: string;
  telegram?: string;
}

export interface Customer extends Address {
  name: string;
  phone: string;
  email: string;
  comment?: string;
  confirm?: Confirm;
  /* Покупця записують у базу цілком, а поля йому дописували
     роками — закритий набір тут не витримав би першого ж
     нового поля в адмінці. */
  [key: string]: unknown;
}

export interface Order {
  num: string;
  date: string;
  items: OrderItem[];
  subtotal: number;
  discount: number;
  promoCode: string;
  /** Вартість доставки, яка входить у суму замовлення. Нуль, коли
   *  покупець платить перевізникові сам при отриманні. */
  shipping: number;
  total: number;
  customer: Customer;
  message?: string;
  /** Що менеджер мусить знати про це замовлення: лягає в поле
   *  «Нотатка менеджера», у текст, лист і Telegram. */
  note?: string;
  /** Скільки коштує доставка, коли її платить отримувач. Лише для
   *  тексту замовлення — у суму це не входить. */
  shippingNote?: string;
  /** Готовий перелік для митної декларації (тільки за кордон). */
  customs?: string;
  /** Номер рахунку Monobank. Сам по собі нічого не відкриває:
   *  стан оплати питають у банку, а не в нас. */
  payInvoiceId?: string;
  /* Знижка розкладена на дві частини: скільки дав промокод і
     скільки — рівень лояльності. Разом вони дорівнюють discount,
     і саме це звіряють правила бази. За однією цифрою не видно,
     за що магазин недоотримав, а менеджерові це знати треба. */
  promoOff?: number;
  loyaltyOff?: number;
  loyaltyLevel?: number;
}

export const MESSENGERS = [
  { id: 'telegram', title: 'Telegram' },
  { id: 'whatsapp', title: 'WhatsApp' },
  { id: 'viber', title: 'Viber' }
] as const;

/* ---------- Номер ----------
   Дата плюс три випадкові цифри. Наскрізного лічильника немає
   навмисно: він потребував би запису в базу до створення
   замовлення, а колізія в межах одного дня практично неможлива
   й нічому не заважає — ключ документа все одно інший. */
export function orderNumber(now: Date, rand: number = Math.random()): string {
  const two = (n: number) => String(n).padStart(2, '0');
  return (
    'R-' +
    String(now.getFullYear()).slice(2) +
    two(now.getMonth() + 1) +
    two(now.getDate()) +
    '-' +
    String(Math.floor(100 + rand * 900))
  );
}

/* ---------- Позиції ---------- */

export function orderItems(c: Catalogue, lines: CartLine[]): OrderItem[] {
  return lines.map((i) => {
    const p = getProduct(c, i.id)!;
    const item: OrderItem = {
      id: p.id,
      name: p.name,
      category: catTitle(c, p.category),
      size: i.size,
      qty: i.qty,
      price: p.price,
      volume: !!p.volume
    };
    if (i.parts?.length) {
      item.parts = i.parts.map<OrderPart>((x) => {
        const sp = getProduct(c, x.id);
        return {
          id: x.id,
          name: sp ? sp.name : x.id,
          category: sp ? catTitle(c, sp.category) : '',
          size: x.size || null,
          volume: !!sp?.volume
        };
      });
    }
    return item;
  });
}

/* ---------- Рядок підтвердження ----------
   Як саме зателефонувати покупцю: спосіб, номер і логін. Один
   рядок для листа, Telegram і адмінки. */
export function confirmLine(customer: Customer, t: (k: string) => string): string {
  const c = customer.confirm;
  if (!c) return '';

  /* Покупець може попросити не турбувати — і менеджер має це
     побачити першим рядком, а не здогадатись із порожнечі. */
  if (c.method === 'none') return t('co.noContact');

  const title = MESSENGERS.find((m) => m.id === c.messenger)?.title ?? '';
  const how = c.method === 'messenger' ? title || t('cart.byMessenger') : t('cart.byCall');

  const phone = c.phoneMode === 'other' && c.altPhone ? c.altPhone : customer.phone || '';
  const out = [how];
  if (phone) out.push(phone);
  if (c.telegram) out.push('@' + c.telegram);
  return out.join(' · ');
}

/* ---------- Текст для Telegram ----------
   Власник читає його з телефона, тому склад комплекту йде
   з відступом окремими рядками, а не в один рядок. */
export function buildMessage(order: Order, t: (k: string) => string): string {
  const lines: string[] = [];
  lines.push('🛍 Замовлення №' + order.num + ' — reyter.men');
  lines.push('');

  order.items.forEach((i, n) => {
    lines.push(n + 1 + '. ' + i.name + (i.category ? ' — ' + i.category : '') + ' (' + i.id + ')');
    lines.push(
      '   ' +
        (i.size ? (i.volume ? 'обʼєм ' : 'розмір ') + i.size + ' · ' : '') +
        i.qty +
        ' шт · ' +
        fmt(i.price * i.qty) +
        ' грн'
    );
    (i.parts || []).forEach((x) => {
      lines.push('      – ' + (x.category ? x.category + ' · ' : '') + x.name + (x.size ? ' · ' + x.size : ''));
    });
  });

  lines.push('');
  if (order.discount) {
    lines.push('Сума: ' + fmt(order.subtotal) + ' грн');
    lines.push('Промокод ' + order.promoCode + ': −' + fmt(order.discount) + ' грн');
  }
  if (order.shipping) lines.push('Доставка: ' + fmt(order.shipping) + ' грн');
  else if (order.shippingNote) lines.push('Доставка: ' + order.shippingNote);
  lines.push('Разом: ' + fmt(order.total) + ' грн');
  if (order.note) lines.push('⚠️ ' + order.note);
  lines.push('');
  lines.push('👤 ' + order.customer.name);
  lines.push('📞 ' + order.customer.phone);

  const delivery = addressLine(order.customer);
  if (delivery) lines.push('🚚 ' + delivery);

  const confirm = confirmLine(order.customer, t);
  if (confirm) lines.push('☎️ Підтвердження: ' + confirm);
  if (order.customer.comment) lines.push('💬 ' + order.customer.comment);

  /* Декларація потрібна лише за кордон — по Україні це зайвий
     шум у повідомленні, яке власник читає з телефона. */
  if (order.customs) {
    lines.push('');
    lines.push(order.customs);
  }

  return lines.join('\n');
}

export function buildOrder(input: {
  c: Catalogue;
  lines: CartLine[];
  customer: Customer;
  subtotal: number;
  /** Обидві знижки разом — те, що бачить покупець у підсумку. */
  discount: number;
  promoCode: string;
  /** Скільки з них дав промокод, а скільки — рівень лояльності.
   *  Порізно вони потрібні і правилам бази, і менеджерові: за
   *  однією цифрою не видно, за що саме магазин недоотримав. */
  promoOff?: number;
  loyaltyOff?: number;
  loyaltyLevel?: number;
  /** Доставка, яку покупець платить разом із замовленням. */
  shipping?: number;
  /** Довідковий рядок для тих, хто платить у відділенні. */
  shippingNote?: string;
  /** Перелік для митниці — коли посилка їде за кордон. */
  customs?: string;
  now: Date;
  t: (k: string) => string;
}): Order {
  const order: Order = {
    num: orderNumber(input.now),
    date: input.now.toISOString(),
    items: orderItems(input.c, input.lines),
    subtotal: input.subtotal,
    discount: input.discount,
    promoCode: input.promoCode,
    /* Пишемо завжди, навіть нулями: правила бази розрізняють
       стару форму замовлення й нову за наявністю поля, і
       «іноді є, іноді немає» перетворило б це на лотерею. */
    promoOff: Math.max(0, Math.round(input.promoOff ?? input.discount)),
    loyaltyOff: Math.max(0, Math.round(input.loyaltyOff ?? 0)),
    loyaltyLevel: Math.max(0, Math.round(input.loyaltyLevel ?? 0)),
    shipping: Math.max(0, Math.round(input.shipping ?? 0)),
    /* Сума — це те, що покупець має заплатити магазину. Коли він
       обрав платити доставку разом із замовленням, вона в суму
       ВХОДИТЬ; коли платить у відділенні — ні, і тоді shipping
       дорівнює нулю, а ціна лежить у shippingNote.

       Колись тут стояло «доставка в суму не входить ніколи» — це
       був обхід правил бази, які приймали лише «сума = товари −
       знижка». Правила давно приймають обидва вигляди, а обхід
       лишався: менеджер бачив у картці доставку 540 грн і «до
       сплати 2190», тобто рахунок, за яким магазин недоотримав
       би саме ці 540. */
    total: Math.max(0, input.subtotal - input.discount + Math.max(0, Math.round(input.shipping ?? 0))),
    customer: input.customer
  };
  if (input.shippingNote) order.shippingNote = input.shippingNote;
  if (input.customs) order.customs = input.customs;
  order.message = buildMessage(order, input.t);
  return order;
}

/** Те саме замовлення без знижки — для повторного запису, коли
 *  база відхилила перший.
 *
 *  Правила відхиляють замовлення саме через знижку: поки форма
 *  була відкрита, код вичерпався чи подешевшав, рівень понизили.
 *  Доставка тут ні до чого, і повтор без неї не рятував жодного —
 *  людина платила в банку, а в адмінці було порожньо.
 *
 *  Рахунок уже виставлено зі знижкою, тож сума в картці з ним не
 *  зійдеться. Про це каже нотатка, і читає її також покупець — у
 *  листі. billed = 0 — рахунку немає, і числа не вигадуємо; «уже з
 *  нею» — лише коли воркер порахував ту саму суму, що й екран. */
export function withoutDiscount(order: Order, billed: number, t: (k: string) => string): Order {
  const out: Order = {
    ...order,
    discount: 0,
    promoOff: 0,
    loyaltyOff: 0,
    loyaltyLevel: 0,
    promoCode: '',
    total: order.subtotal + order.shipping,
    note:
      `Знижка −${fmt(order.discount)} грн не записалась у замовлення.` +
      (billed > 0 ? ` Рахунок у банку — ${fmt(billed)} грн${billed === order.total ? ', уже з нею' : ''}.` : '')
  };
  out.message = buildMessage(out, t);
  return out;
}

/** Те саме замовлення без доставки в сумі — для повторного запису,
 *  коли база відхилила перший, а знижки в ньому не було.
 *
 *  Суму перераховуємо разом із полем: правила вимагають, щоб вона
 *  дорівнювала «товари − знижка» (або те саме плюс доставка), і
 *  сама лише shipping = 0 гарантовано давала б другу відмову. */
export function withoutShipping(order: Order, note: string, t: (k: string) => string): Order {
  const out: Order = {
    ...order,
    shipping: 0,
    shippingNote: note,
    total: Math.max(0, order.subtotal - order.discount)
  };
  out.message = buildMessage(out, t);
  return out;
}

/* ---------- Перевірка полів ---------- */

export const PHONE_RE = /^[+\d][\d\s()-]{8,}$/;
export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Пошта необовʼязкова, але якщо вписана — має бути схожою на
 *  пошту: без неї покупець просто не отримає підтвердження. */
export function checkCustomer(v: { name: string; phone: string; email: string }) {
  if (!v.name.trim()) return { field: 'name' as const, key: 'cart.fillNamePhone' };
  if (!PHONE_RE.test(v.phone.trim())) return { field: 'phone' as const, key: 'cart.fillNamePhone' };
  /* Пошта обовʼязкова: на неї йде підтвердження замовлення, лист
     «знову в наявності» і за нею ж покупець бачить свої замовлення
     в кабінеті. Без неї замовлення нікуди написати. */
  if (!EMAIL_RE.test(v.email.trim())) {
    return { field: 'email' as const, key: 'cart.checkEmail' };
  }
  return null;
}
