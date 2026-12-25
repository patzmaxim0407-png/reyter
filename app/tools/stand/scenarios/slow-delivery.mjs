import { NP_PRICE } from '../carriers.mjs';
import { buyCard, fillCheckout, putInCart } from './steps.mjs';
import { refusedWhileCounting } from '../gift-steps.mjs';

/** Тариф приходить із затримкою, решта Нової Пошти — як завжди. */
const slow = (page, ms, cost) => page.eval(`(() => {
  window.__np = { ms: ${ms}, cost: ${cost} };
  if (window.__npSlow) return;
  window.__npSlow = true;
  const real = window.fetch;
  window.fetch = async (url, init) => {
    if (!String(init?.body || '').includes('getDocumentPrice')) return real(url, init);
    const { ms, cost } = window.__np;
    await new Promise((r) => setTimeout(r, ms));
    return new Response(JSON.stringify({ success: true, data: [{ Cost: cost }] }));
  };
})()`);

export default {
  title: 'перевізник відповідає повільно, а людина тисне одразу',
  size: 'phone',
  limit: 300_000,
  async run(s, t) {
    const { page, db, bank, product } = s;
    const sum = () => page.money('.checkout-summary .sum');

    /** Банк відкрився: екран, рахунок і база мусять казати одне. */
    const sameEverywhere = async (what, want) => {
      await page.waitUrl(bank.url);
      const inv = bank.invoice((await page.url()).split('/').pop());
      t.eq(`${what}: рахунок`, inv.amount, want * 100);
      const order = await t.until(`${what}: замовлення в базі`, async () => (await db.find('orders', 'num', inv.reference))[0]);
      t.eq(`${what}: total у базі`, order.total, want);
      return order;
    };

    /* --- ціна та сама: дочекались і поїхали --- */
    await putInCart(s);
    await fillCheckout(s);
    await slow(page, 3000, 93.4);
    await page.fill('.promo input', 'TEN');
    await page.click('Застосувати');
    await page.waitText('застосовано');
    const due = product.price - Math.floor(product.price / 10) + NP_PRICE;
    t.eq('поки рахуємо, сума не падає на доставку', await sum(), due);
    await page.clickOn('.checkout-go button[type=submit]');
    t.ok('видно, чого чекаємо', await page.has('Рахуємо доставку'), await page.text('.checkout-go'));
    await page.shot('чекаємо на перевізника');
    const order = await sameEverywhere('та сама ціна', due);
    t.eq('доставка в базі', order.shipping, NP_PRICE);

    /* --- ціна змінилась: спершу показуємо --- */
    await putInCart(s);
    await fillCheckout(s);
    await slow(page, 3000, 140);
    await page.pick('#coBranch', 'Поштомат', 'Поштомат №2101');
    const count = (await db.list('orders')).length;
    await page.clickOn('.checkout-go button[type=submit]');
    await page.waitText('Перевірте й натисніть ще раз');
    t.eq('нова ціна: замовлення ще немає', (await db.list('orders')).length, count);
    t.eq('нова ціна: на екрані', await sum(), product.price + 140);
    await page.shotBoth('ціна змінилась');
    await page.clickOn('.checkout-go button[type=submit]');
    await sameEverywhere('нова ціна', product.price + 140);

    /* --- мовчить: таблиця за кілька секунд --- */
    await putInCart(s);
    await fillCheckout(s);
    await slow(page, 60_000, 500);
    await page.pick('#coBranch', 'Поштомат', 'Поштомат №2101');
    await page.clickOn('.checkout-go button[type=submit]');
    await page.waitText('Перевірте й натисніть ще раз', 9000);
    t.ok('мовчить: позначено «орієнтовно»', await page.has('орієнтовно'), await page.text('.checkout-ship'));
    const guess = await sum();
    t.ok('мовчить: доставка за таблицею', guess > product.price && guess < product.price + 130, String(guess));
    await page.clickOn('.checkout-go button[type=submit]');
    await sameEverywhere('мовчить', guess);

    /* --- при отриманні: чекати нема на що --- */
    await putInCart(s);
    await fillCheckout(s, { shipNow: false });
    await slow(page, 60_000, 500);
    await page.pick('#coBranch', 'Поштомат', 'Поштомат №2101');
    const at = Date.now();
    await page.clickOn('.checkout-go button[type=submit]');
    const later = await sameEverywhere('при отриманні', product.price);
    t.eq('при отриманні: доставки в сумі немає', later.shipping, 0);
    t.ok('при отриманні: перевізника не чекали', Date.now() - at < 4500, `${Date.now() - at} мс`);

    /* --- знижку відхилено, а доставку ще рахуємо --- */
    await page.login({ email: 'member@example.com' });
    await putInCart(s);
    await fillCheckout(s);
    await slow(page, 3000, 140);
    await refusedWhileCounting(s, t, 'знижку відхилено', { code: await buyCard(s, product.price * 2), due: 140 });
    await page.shotBoth('знижку відхилено, доставку перераховано');
    await page.eval('localStorage.clear()');
    await putInCart(s);
    await fillCheckout(s);
    await refusedWhileCounting(s, t, 'знижку відхилено, тариф відомий', { code: await buyCard(s, product.price * 2), due: NP_PRICE, dearer: 0 });
  }
};
