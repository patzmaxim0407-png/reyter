import { NP_PRICE } from '../carriers.mjs';
import { BUYER, fillCheckout, goToBank, putInCart } from './steps.mjs';

export default {
  title: 'звичайне замовлення: промокод, доставка в сумі, оплата',
  size: 'phone',
  async run(s, t) {
    const { page, db, bank, product } = s;
    const off = Math.floor(product.price / 10);
    const want = product.price - off + NP_PRICE;

    await putInCart(s);
    await fillCheckout(s, { promo: 'TEN' });
    const shown = await page.money('.checkout-summary .sum');
    t.eq('на екрані: товар − 10% + доставка', shown, want);
    await page.shotBoth('оформлення');

    const inv = await goToBank(s);
    const num = inv.reference;
    t.eq('рахунок рівно на суму з екрана', inv.amount, shown * 100);
    t.eq('доставка — окремим рядком кошика', inv.basket.find((x) => x.code === 'SHIPPING')?.sum, NP_PRICE * 100);
    await page.shot('банк');

    await page.click('Оплатити');
    await page.waitUrl('/thanks?num=' + num);
    await page.waitText('Оплату отримано');
    t.ok('/thanks показує сплачену суму', await page.has(`${shown} грн`), await page.text('.paybox'));
    await page.shotBoth('подяка');

    const order = await t.until('замовлення в базі', async () => (await db.find('orders', 'num', num))[0]);
    t.eq('у замовленні номер рахунку', order.payInvoiceId, inv.invoiceId);
    t.eq('total у базі', order.total, shown);
    t.eq('знижка в базі', order.discount, off);
    t.eq('доставка в базі', order.shipping, NP_PRICE);
    t.eq('промокод у базі', order.promoCode, 'TEN');
    t.eq('замовлень рівно одне', (await db.list('orders')).length, 1);
    await t.until('промокод порахував використання', async () => (await db.get('promos/TEN')).usedCount === 1);
    await t.until('запис для відстеження', () => db.get('tracking/' + order.trackKey));

    const hook = await t.until('вебхук прийнято', () => bank.hooks.find((h) => h.status === 'success' && h.http === 200));
    t.eq('вебхук — про цей рахунок', hook.invoiceId, inv.invoiceId);
    await t.until('Telegram: нове замовлення', () => s.telegram.find((m) => m.text.includes('НОВЕ ЗАМОВЛЕННЯ №' + num)));
    await t.until('Telegram: оплачено', () => s.telegram.find((m) => m.text.includes(`ОПЛАЧЕНО ${shown} грн`) && m.text.includes(num)));
    t.eq('Telegram: рівно два повідомлення', s.telegram.length, 2);
    const mail = await t.until('лист покупцеві', () => s.mails.find((m) => m.to === BUYER.email && m.subject.includes(num)));
    t.ok('у листі та сама сума', mail.text.includes(`${shown} грн`), mail.text.slice(0, 300));
    await t.until('Meta: одна покупка', () => s.meta.length === 1 && s.meta[0].custom_data.value === shown);
  }
};
