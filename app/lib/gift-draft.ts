/* ============================================================
   REYTER — памʼять форми купівлі сертифіката
   ------------------------------------------------------------
   Дві речі в сховищі вкладки: чернетка форми й остання купівля,
   за яку повели в банк. Поки не заплачено — форма чекає такою, як
   її лишили; щойно заплачено — подарунок забуваємо, інакше другий
   сертифікат поїхав би отримувачеві першого.
   ============================================================ */

import { giftDraft, giftForget, type GiftForm } from './gift-form';

const DRAFT = 'reyter:gift-form';
const LAST = 'reyter:gift-last';

export interface GiftLast {
  stamp: string;
  num: string;
  invoiceId: string;
  pageUrl: string;
  at: number;
}

function read(key: string): string | null {
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: unknown) {
  try {
    if (value === null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* приватний режим — тоді просто не памʼятаємо */
  }
}

export const readDraft = (base?: GiftForm): GiftForm => giftDraft(read(DRAFT), base);
export const saveDraft = (f: GiftForm) => write(DRAFT, f);

export function lastBuy(): GiftLast | null {
  try {
    const v = JSON.parse(read(LAST) || 'null') as GiftLast | null;
    return v && v.num && v.stamp ? v : null;
  } catch {
    return null;
  }
}

export const saveLast = (v: GiftLast | null) => write(LAST, v);

/** Купівлю оплачено. Лише ту, з якої ця чернетка: сторінку подяки
 *  за давню купівлю відкривають і тоді, коли вже пишуть нову. */
export function giftBought(num: string) {
  if (!num || lastBuy()?.num !== num) return;
  if (read(DRAFT)) saveDraft(giftForget(readDraft()));
  saveLast(null);
}
