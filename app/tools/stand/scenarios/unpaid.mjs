import { fillCheckout, goToBank, putInCart, says } from './steps.mjs';

export default {
  title: 'не оплатив, повернувся на порожнє оформлення, оплатив новим рахунком',
  size: 'wide',
  async run(s, t) {
    const { page, db, bank } = s;
    await putInCart(s);
    await fillCheckout(s, { promo: 'TEN' });
    const shown = await page.money('.checkout-summary .sum');
    const first = await goToBank(s);
    const num = first.reference;

    // кнопкою «назад» зі сторінки банку — так сюди й потрапляють
    await page.back();
    await page.waitUrl('/checkout');
    await page.waitText(`Замовлення №${num} чекає на оплату`);
    await page.shotBoth('порожнє оформлення');

    const same = await goToBank(s, 'Оплатити замовлення');
    t.eq('живий рахунок відкривається той самий', same.invoiceId, first.invoiceId);

    await page.click('Закрити');
    await page.waitUrl('/thanks?num=' + num);
    bank.expire(first.invoiceId);

    await page.open('/checkout');
    await page.waitText(`Замовлення №${num} чекає на оплату`);
    const second = await goToBank(s, 'Оплатити замовлення');
    t.ok('після строку рахунок новий', second.invoiceId !== first.invoiceId);
    t.eq('за те саме замовлення', second.reference, num);
    t.eq('на ту саму суму', second.amount, shown * 100);
    t.eq('старий рахунок оплатити вже не можна', await bank.pay(first.invoiceId), false);

    await page.click('Оплатити');
    await page.waitUrl('/thanks?num=' + num);
    await page.waitText('Оплату отримано');
    await page.shot('подяка');

    await t.until('Telegram: оплачено', () => s.telegram.find((m) => says(m, `ОПЛАЧЕНО ${shown} грн`, num)));
    t.eq('замовлення в базі одне', (await db.find('orders', 'num', num)).length, 1);
    const paid = await s.worker.ask({ type: 'pay-paid', orderNum: num });
    t.eq('банк знає рівно одну оплату', paid.amount, shown);

    await page.open('/checkout');
    await page.waitText('Оплату отримано');
    t.ok('видно, яке замовлення оплачено', await page.has('Оплату отримано №' + num), await page.text('.checkout-empty__pending'));
    t.ok('платити вдруге не пропонує', !(await page.has('Оплатити замовлення')));
  }
};
