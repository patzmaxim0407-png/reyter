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

/** База відмовляє в промокоді, поки замовлення летить, а доставку за
 *  новими цінами рахуємо повільно: кнопка каже, чого чекаємо, повідомлення
 *  одне й одразу з остаточною сумою. Форма вже заповнена. */
export async function refusedWhileCounting(s, t, name, { code, due, dearer = 10 }) {
  const { page, db } = s;
  const promo = (usedCount) => db.set('promos/LAST', { active: true, type: 'percent', value: 10, scope: 'all', usageLimit: 1, usedCount, startsAt: '', endsAt: '' });
  await promo(0);
  await enterCode(s, code);
  await page.waitText('До сплати');
  await enterCode(s, 'LAST');
  await page.waitText('застосовано');
  await until('доставку перераховано', () => page.eval("!document.querySelector('.checkout-ship')?.innerText.includes('Рахуємо') && !document.querySelector('.btn--order').disabled"), { timeout: 30_000 });
  await sleep(7500);
  await page.eval(`(() => {
    const real = window.fetch;
    window.fetch = async (u, i) => { const r = await real(u, i); if (String(i?.body || '').includes('"pay-create"')) await new Promise((ok) => setTimeout(ok, 3000)); return r; };
    const log = window.__said = [];
    const see = () => {
      const x = [document.querySelector('.btn--order')?.innerText, document.querySelector('.btn--order')?.disabled, [...document.querySelectorAll('.checkout-form [role=alert]')].map((e) => e.innerText).join()];
      if (JSON.stringify(log.at(-1)?.slice(1)) !== JSON.stringify(x)) log.push([Math.round(performance.now()), ...x]);
    };
    new MutationObserver(see).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
  })()`);
  await press(page);
  await sleep(1800);
  // dearer: на нову ціну перевізника ще не питали; 0 — тариф уже відомий
  await promo(1);
  await reprice(s, s.product.price + dearer);
  await page.waitText('натисніть ще раз', 40_000);
  await sleep(500);
  await reprice(s, s.product.price);
  const log = await page.eval('window.__said');
  log.forEach((x, i) => t.note(`${(log[i + 1]?.[0] ?? x[0]) - x[0]} мс: «${x[1]}»${x[2] ? ', вимкнена' : ''} · «${x[3]}»`));
  const sending = log.findIndex((x) => /Надсилаємо/.test(x[1]));
  const told = log.findIndex((x) => x[3]);
  t.ok(`${name}: поки рахуємо, кнопка це каже й вимкнена`, told > sending && log.slice(sending + 1, told).some((x) => /Рахуємо доставку/.test(x[1])) && log.slice(sending, told).every((x) => x[2]));
  t.eq(`${name}: повідомлення одне`, new Set(log.map((x) => x[3]).filter(Boolean)).size, 1);
  t.ok(`${name}: сума остаточна`, log[told][3].replace(/\s/g, '').includes(`досплати${due}грн`), log[told][3]);
  t.ok(`${name}: фокус на кнопці`, await page.eval("document.activeElement?.matches('.btn--order')"), await page.eval("document.activeElement?.outerHTML.slice(0, 120)"));
}
