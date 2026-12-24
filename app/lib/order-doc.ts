/* ============================================================
   REYTER — документ замовлення для бази
   ------------------------------------------------------------
   Чисті функції без Firebase: що саме лягає в orders і що робити,
   коли база відмовила. Окремо від firebase.ts, щоб tools/order-check
   і tools/rules-check перевіряли СПРАВЖНІЙ документ, а не його
   копію, переписану руками.
   ============================================================ */

export interface NewOrder {
  num: string;
  date: string;
  items: unknown[];
  subtotal: number;
  discount: number;
  promoCode: string;
  /* Знижка, розкладена на дві частини: разом вони дорівнюють
     discount, і саме це звіряють правила бази. */
  promoOff?: number;
  loyaltyOff?: number;
  loyaltyLevel?: number;
  shipping?: number;
  total: number;
  customer: { email?: string; phone?: string; [k: string]: unknown };
  message?: string;
  /** Номер рахунку Monobank, якщо оплату вже почали. */
  payInvoiceId?: string;
}

export interface OrderDocWho {
  /** Акаунт покупця; гість — порожньо. */
  uid?: string | null;
  userEmail?: string | null;
  trackKey?: string;
  lang?: string;
}

/* База не приймає документ, у якому хоч одне значення undefined,
   і відмовляє всім документом одразу. Одне таке поле в глибині
   адреси — і замовлення зникає мовчки: покупець бачить «прийнято»,
   лист іде, а в адмінці порожньо. Тому перед записом чистимо. */
export function noHoles<T>(value: T): T {
  if (Array.isArray(value)) return value.map((x) => noHoles(x)) as unknown as T;
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) out[k] = noHoles(v);
    }
    return out as T;
  }
  return value;
}

/** Документ orders/{…} — усе, крім created: час ставить сервер.
 *
 *  Замовлення потрапляє в адмінку і від гостя без акаунта: тоді
 *  uid порожній, а правила бази дозволяють такий запис.
 *
 *  Поля перелічені поіменно, а не розсипані спредом: документ
 *  читає адмінка, і кожне з них їй потрібне. status без значення
 *  зламав би фільтри, uid — відрізав би замовлення від кабінету,
 *  trackKey — від відстеження. */
export function orderDoc(order: NewOrder, who: OrderDocWho = {}): Record<string, unknown> {
  return noHoles({
    num: order.num,
    date: order.date,
    items: order.items,
    subtotal: Number(order.subtotal) || Number(order.total) || 0,
    discount: Number(order.discount) || 0,
    promoCode: order.promoCode || '',
    /* Без цих трьох правила вважають замовлення старим і чекають
       за ВСІЄЮ знижкою промокод. Знижку рівня вони тоді
       відхиляють разом із замовленням — і воно зникає. */
    promoOff: order.promoOff,
    loyaltyOff: order.loyaltyOff,
    loyaltyLevel: order.loyaltyLevel,
    shipping: Number(order.shipping) || 0,
    total: order.total,
    customer: order.customer,
    message: order.message ?? '',
    status: 'new',
    uid: who.uid || null,
    email: order.customer.email || who.userEmail || '',
    source: 'Сайт',
    lang: who.lang || 'uk',
    trackKey: who.trackKey || '',
    /* Номер рахунку кладемо ОДРАЗУ при створенні: дописати поле
       потім покупець не має права, і це правильно — інакше
       будь-хто міг би привʼязати до чужого замовлення свій
       рахунок. Порожнього поля тут не буває: noHoles прибирає
       те, чого немає. */
    payInvoiceId: order.payInvoiceId || undefined
  });
}

/** Той самий документ у старій формі — без розкладеної знижки. */
export function withoutSplit(doc: Record<string, unknown>): Record<string, unknown> {
  const out = { ...doc };
  delete out.promoOff;
  delete out.loyaltyOff;
  delete out.loyaltyLevel;
  return out;
}

/** Записати документ; якщо база ВІДХИЛИЛА — одразу ще раз у старій
 *  формі.
 *
 *  Правила публікують руками, і які з них живі просто зараз, код
 *  знати не може. Старі не пускають незнайомих полів і відкинули б
 *  кожне замовлення. Повтор повертає рівно ту поведінку, що була
 *  до появи цих полів, — гірше не стане.
 *
 *  Повторюємо лише на відмову в правах: після обриву звʼязку запис
 *  міг і дійти, і другий дав би два замовлення замість одного. */
export async function writeOrderDoc<R>(
  add: (doc: Record<string, unknown>) => Promise<R>,
  doc: Record<string, unknown>
): Promise<R> {
  try {
    return await add(doc);
  } catch (e) {
    if ((e as { code?: string } | null)?.code !== 'permission-denied') throw e;
    return add(withoutSplit(doc));
  }
}
