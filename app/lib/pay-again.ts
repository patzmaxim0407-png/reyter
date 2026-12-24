/* ============================================================
   REYTER — «Оплатити» ще раз на ту саму суму
   ------------------------------------------------------------
   Кнопка стоїть у двох місцях — на порожньому оформленні й у
   кабінеті, — і кожне збирало запит по-своєму: кабінет губив код і
   доставку, обидва губили знижку рівня. На картці 1801, банк
   просив 1940. Тому шлях «записане замовлення → запит на рахунок»
   один на всіх, і чистий: його перевіряє tools/pay-again-check.
   ============================================================ */

import type { payCreate, PayLine } from './pay';
import type { Lang } from './types';

/** Усе, що треба знати про записане замовлення, щоб виставити за
 *  нього рахунок на ТУ САМУ суму. */
export interface PayAgainOrder {
  num: string;
  items: PayLine[];
  promo: string;
  shipping: number;
  email: string;
  loyalty: boolean;
}

/** Замовлення з бази або з памʼяті браузера — форма в них одна. */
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
    // відмовився від знижки рівня в кошику — не навʼязуємо й тут
    loyalty: Number(o.loyaltyOff) > 0
  };
}

/** Тіло запиту на повторний рахунок. */
export function payAgainInput(
  o: PayAgainOrder,
  ctx: { lang: Lang; idToken: string; previous: string[] }
): Parameters<typeof payCreate>[1] {
  return {
    orderNum: o.num,
    items: o.items,
    promo: o.promo,
    shipping: o.shipping,
    email: o.email,
    loyalty: o.loyalty,
    lang: ctx.lang,
    idToken: ctx.idToken,
    previous: ctx.previous
  };
}
