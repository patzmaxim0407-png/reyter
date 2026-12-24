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
  /** Форма, з якою пішли в банк: після оплати стираємо саме її, а
   *  наступний подарунок, який уже почали писати, лишаємо. */
  form?: GiftForm;
  /** Людині вже сказали, що за цю купівлю платили й правок вона не
   *  прийме: далі — нова купівля, а не заміна цієї. */
  told?: true;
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
    if (!v || !v.num || !v.stamp) return null;
    return { ...v, form: v.form ? giftDraft(JSON.stringify(v.form)) : undefined };
  } catch {
    return null;
  }
}

export const saveLast = (v: GiftLast | null) => write(LAST, v);

/** Купівлю оплачено. Лише ту, з якої ця чернетка: сторінку подяки
 *  за давню купівлю відкривають і тоді, коли вже пишуть нову. */
export function giftBought(num: string) {
  const last = lastBuy();
  if (!num || last?.num !== num) return;
  if (read(DRAFT)) saveDraft(giftForget(readDraft(), last.form));
  saveLast(null);
}
