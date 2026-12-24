import { NP_PRICE } from '../carriers.mjs';
import { buyCard, enterCode, fillCheckout, goToBank, left, putInCart, settled } from './steps.mjs';

export default {
  title: 'оплата сертифікатом: частина з нього, решта карткою',
  size: 'phone',
  async run(s, t) {
    const { page, db, product } = s;
    const off = Math.floor(product.price / 10);
    const due = product.price - off - 550 + NP_PRICE;
    const code = await buyCard(s, 550);

    await putInCart(s);
    await fillCheckout(s, { promo: 'TEN' });
    // код набрано як завгодно: малими літерами, з пробілами
    await enterCode(s, code.toLowerCase().replace(/-/g, ' '));
    await page.waitText('До сплати');
    const shown = await settled(s);
    t.eq('на екрані «Разом» — повна сума', shown.total, product.price - off + NP_PRICE);
    t.eq('на екрані доплата', shown.due, due);
    await page.shotBoth('частково');

    const inv = await goToBank(s);
    t.eq('рахунок рівно на доплату', inv.amount, due * 100);
    const one = await t.until('замовлення в базі', async () => (await db.find('orders', 'num', inv.reference))[0]);
    t.eq('total повний', one.total, shown.total);
    t.eq('сертифікат у замовленні', [one.customer.gift.code, one.customer.gift.off].join(), code + ',550');
    t.ok('номер — пʼять цифр', /^R-\d{6}-\d{5}$/.test(one.num), one.num);
    await t.until('промокод порахував використання', async () => (await db.get('promos/TEN')).usedCount === 1);
    await t.until('запис для відстеження', () => db.get('tracking/' + one.trackKey));
    t.ok('у відстеженні коду немає', !JSON.stringify(await db.get('tracking/' + one.trackKey)).includes(code));

    // передумав у банку, доплатив із порожнього кошика
    await page.open('/checkout');
    const again = await goToBank(s, 'Оплатити замовлення');
    t.eq('повторна оплата — та сама сума', again.amount, due * 100);
    await page.click('Оплатити');
    await page.waitUrl('/thanks');
    await page.waitText('Оплату отримано');
    await page.waitText('550 грн — сертифікатом');
    await page.shotBoth('подяка за доплату');
    await t.until('Telegram: доплата й списання', () => s.telegram.find((m) => m.text.includes(`ОПЛАЧЕНО ${due} грн`) && m.text.includes(code)));
    t.eq('на сертифікаті порожньо', await left(s, code), 0);
    t.eq('замовлення одне', (await db.list('orders')).length, 1);
  }
};
