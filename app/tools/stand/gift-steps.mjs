/* Кроки для сценаріїв, де щось іде не так: обірваний звʼязок, закрита
   вкладка, дві вкладки, інша ціна. */
import { setTimeout as sleep } from 'node:timers/promises';
import { unwrap, wrap } from './firestore.mjs';
import { until } from './procs.mjs';
import { cert, enterCode, fillCheckout, settled } from './scenarios/steps.mjs';

export { sleep };

/** Кошик одразу у сховищі — і заповнене оформлення. */
export async function ready(s, { page = s.page, code = '', qty = 1, shipNow = false, buyer } = {}) {
  const on = { ...s, page };
  await page.open('/checkout');
  await page.eval(`localStorage.setItem('reyter:cart', ${JSON.stringify(JSON.stringify([{ id: s.product.id, size: s.product.sizes[0], qty }]))})`);
  await page.open('/checkout');
  await fillCheckout(on, { shipNow, ...(buyer ? { buyer } : {}) });
  if (!code) return null;
  await enterCode(on, code);
  await page.waitText('До сплати');
  return settled(on, { shipNow });
}

/** Нова вкладка після збою: код підставляється сам, адреса — наново. */
export async function resume(s, page, { shipNow = false } = {}) {
  await page.open('/checkout');
  if (!(await page.waitText('До сплати', 8000).then(() => true, () => false))) return false;
  await fillCheckout({ ...s, page }, { shipNow });
  return true;
}

export const press = (page) => page.clickOn('.btn--order');

/** Зіпсувати наступні n запитів до воркера цього типу:
 *  lost — запит дійшов, відповідь ні; hang — те саме, але тиша;
 *  late — дійшов, а відповідь прийшла, коли на неї вже не чекали;
 *  stuck — запит не вийшов із браузера, тиша; cut — одразу помилка. */
export const spoil = (page, type, how, n = 1) => page.eval(`(() => {
  const real = window.fetch;
  let rest = ${n};
  window.fetch = async (url, init) => {
    if (rest < 1 || !String(init?.body || '').includes('"${type}"')) return real(url, init);
    rest -= 1;
    const silence = () => new Promise((_, no) => init.signal?.addEventListener('abort', () => no(new DOMException('час', 'AbortError'))));
    if ('${how}' === 'cut') throw new TypeError('немає звʼязку');
    if ('${how}' === 'stuck') return silence();
    const res = await real(url, { ...init, signal: undefined });
    if ('${how}' === 'late') return new Promise((yes) => setTimeout(() => yes(res), 17_000));
    if ('${how}' === 'hang') return silence();
    throw new TypeError('звʼязок обірвався');
  };
})()`);

/** Гроші й замовлення одним рядком: «списано 1×820, замовлень 1». */
export async function books(s, code) {
  const c = await cert(s, code);
  const spent = c.spends.filter((x) => x.state === 'spent');
  const orders = (await s.db.list('orders')).filter((o) => o.customer?.gift?.code === code);
  return {
    spent: spent.length,
    sum: spent.reduce((n, x) => n + x.amount - x.returned, 0),
    held: c.held,
    left: c.left,
    orders: orders.length,
    order: orders[0] ?? null,
    text: `списано ${spent.length}×${spent.map((x) => x.amount).join('+') || 0}, відкладено ${c.held}, замовлень ${orders.length}`
  };
}

/** Скільки разів списано, яка сума й скільки замовлень — і чи це за тим
 *  самим номером. */
export async function tally(s, t, name, code, want) {
  const is = () => books(s, code).then((b) => ({ ...b, key: [b.spent, b.sum, b.orders].join() }));
  await until('рахунок зійдеться', async () => (await is()).key === want.join(), { timeout: 6000 }).catch(() => {});
  const b = await is();
  t.eq(`${name}: списань, сума, замовлень`, b.key, want.join());
  if (b.order && b.spent === 1) {
    const c = await cert(s, code);
    t.ok(`${name}: списано саме за це замовлення`, c.spends.some((x) => x.state === 'spent' && x.orderNum === b.order.num));
    t.eq(`${name}: off у замовленні = списаному`, b.order.customer.gift.off, b.sum);
  }
  return b;
}

/** Змінити ціну товару в опублікованому каталозі. */
export async function reprice(s, price) {
  const r = await (await fetch(`${s.db.base}/published/catalog`, { headers: { authorization: 'Bearer owner' } })).json();
  const products = unwrap(r.fields.products).map((x) => (x.id === s.product.id ? { ...x, price } : x));
  await s.db.setRaw('published/catalog', { ...r.fields, products: wrap(products) });
}
