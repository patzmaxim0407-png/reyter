import { NP_PRICE } from '../carriers.mjs';
import { buyCard, enterCode, fillCheckout, goToBank, settled } from './steps.mjs';
import { books, press, ready, resume, sleep, spoil, tally } from '../gift-steps.mjs';

export default {
  title: 'відповідь загубилась, а людина передумала: інший кошик, код, доставка, картка',
  size: 'phone',
  async run(stand, t) {
    // дві речі мають не дотягти до безкоштовної доставки
    const s = { ...stand, product: stand.products.find((x) => x.price > 300 && x.price * 2 < 1500 && x.status === 'in-stock' && x.sizes?.length && !x.set?.length && !x.hidden && !x.friendly && !x.sale) };
    const { page, db } = s;
    const price = s.product.price;
    const cart = (qty) => page.eval(`localStorage.setItem('reyter:cart', ${JSON.stringify(JSON.stringify([{ id: s.product.id, size: s.product.sizes[0], qty }]))})`);
    const fresh = () => page.eval('localStorage.clear(); sessionStorage.clear()');
    /** Натиснули, а відповідь на рахунок не прийшла. */
    const lose = async (opts, worth = price * 5) => {
      const code = await buyCard(s, worth);
      await ready(s, { code, ...opts });
      await spoil(page, 'pay-create', 'lost');
      await press(page);
      await page.waitText('двічі з сертифіката не спишеться');
      return code;
    };
    const finish = async (name, code, want) => {
      await press(page);
      await page.waitUrl('/thanks', 20_000).catch((e) => t.ok(`${name}: ${e.message.split('\n')[0]}`, false));
      const end = await tally(s, t, name, code, want);
      if (end.order) t.eq(`${name}: total у базі`, end.order.total, want[1]);
      await fresh();
    };

    let code = await lose({ qty: 2 });
    await cart(1);
    await resume(s, page);
    await finish('прибрали одну річ', code, [1, price, 1]);

    code = await lose();
    await enterCode(s, 'TEN');
    await page.waitText('застосовано');
    await settled(s, { shipNow: false });
    await finish('додали промокод', code, [1, price - Math.floor(price / 10), 1]);

    code = await lose();
    await cart(2);
    await resume(s, page);
    await finish('додали річ', code, [1, price * 2, 1]);

    /* --- доставку перемкнули в суму: сертифікат на товар, картка на доставку.
       Гроші ще тримає перша спроба, а більше на ньому немає --- */
    code = await lose({}, price);
    await page.click('Оплачу разом із замовленням');
    await settled(s);
    await press(page);
    const inv = await page.waitUrl(s.bank.url, 20_000).then(async () => s.bank.invoice((await page.url()).split('/').pop()), () => null);
    t.eq('перемкнули доставку: рахунок', inv?.amount, NP_PRICE * 100);
    const ship = await books(s, code);
    t.eq('перемкнули доставку: списань, замовлень, відкладено', [ship.spent, ship.orders, ship.held].join(), [0, 1, price].join());
    await page.open('/checkout');
    await fresh();

    /* --- прибрали сертифікат і платять карткою --- */
    code = await lose();
    await page.clickOn('.promo__remove');
    await page.waitGone('До сплати');
    await settled(s, { shipNow: false });
    const card = await goToBank(s);
    t.eq('прибрали сертифікат: карткою повна сума', card.amount, price * 100);
    await page.click('Оплатити');
    await page.waitText('Оплату отримано');
    const none = await books(s, code);
    t.eq('прибрали сертифікат: з нього нічого не взято', none.sum, 0);
    await fresh();

    /* --- база зникла після відповіді воркера, сторінку оновили --- */
    code = await buyCard(s, price * 3);
    await ready(s, { code });
    await page.mute(s.db.host);
    await press(page);
    await sleep(3000);
    await page.open('/checkout');
    await page.mute(s.db.host, false);
    await sleep(2500);
    await page.open('/checkout');
    if (await page.waitText('До сплати', 8000).then(() => true, () => false)) {
      await fillCheckout(s, { shipNow: false });
      await press(page);
    }
    await page.waitUrl('/thanks', 30_000).catch((e) => t.ok('база зникла: ' + e.message.split('\n')[0], false));
    await sleep(3000);
    await tally(s, t, 'база зникла, сторінку оновили', code, [1, price, 1]);
    t.eq('база зникла: усі номери в базі різні', new Set((await db.list('orders')).map((o) => o.num)).size, (await db.list('orders')).length);
  }
};
