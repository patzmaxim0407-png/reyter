import { NP_PRICE } from '../carriers.mjs';
import { buyCard, cert, enterCode, fillCheckout, goToBank, left, putInCart, settled } from './steps.mjs';

export default {
  title: 'сертифікат на все: без банку, відповідь загубилась, решта — на другу покупку, далі порожньо',
  size: 'phone',
  async run(s, t) {
    const { page, db, product } = s;
    const price = product.price;
    const code = await buyCard(s, price * 2);
    const banked = s.bank.calls.filter((c) => c.path === '/invoice/create').length;

    /* --- повністю, а відповідь воркера губиться --- */
    await putInCart(s);
    await fillCheckout(s, { shipNow: false });
    await enterCode(s, code);
    await page.waitText('Підтвердити замовлення');
    t.eq('до сплати нуль', (await settled(s, { shipNow: false })).due, 0);
    await page.shotBoth('повністю');
    await page.eval(`(() => {
      const real = window.fetch;
      window.fetch = async (url, init) => {
        const res = await real(url, init);
        if (!String(init?.body || '').includes('"pay-create"')) return res;
        window.fetch = real;
        throw new TypeError('звʼязок обірвався');
      };
    })()`);
    await page.click('Підтвердити замовлення');
    await page.waitText('двічі з сертифіката не спишеться');
    t.eq('без відповіді замовлення не пишемо', (await db.list('orders')).length, 0);
    const held = await cert(s, code);
    t.eq('гроші лише відкладено, не списано', [held.held, held.spends.filter((x) => x.state === 'spent').length].join(), `${price},0`);
    await page.shot('відповідь загубилась');

    // людина оновлює сторінку й пробує ще раз
    await page.open('/checkout');
    await page.waitText('Підтвердити замовлення');
    await page.click('Інша адреса');
    await page.pick('#coCity', 'Льв', 'Львів');
    await page.pick('#coBranch', '', 'Відділення №1');
    await settled(s, { shipNow: false });
    await page.click('Підтвердити замовлення');
    await page.waitUrl('/thanks');
    await page.waitText('Сплачено сертифікатом');
    await page.waitText('На балансі сертифіката лишилось ' + price + ' грн');
    t.eq('списано рівно раз', await left(s, code), price);
    t.eq('замовлення одне', (await db.list('orders')).length, 1);
    t.eq('банк про це не чув', s.bank.calls.filter((c) => c.path === '/invoice/create').length, banked);
    await t.until('Telegram: сплачено сертифікатом', () => s.telegram.find((m) => m.text.includes('СПЛАЧЕНО СЕРТИФІКАТОМ')));
    t.eq('і рівно раз', s.telegram.filter((m) => m.text.includes('СПЛАЧЕНО СЕРТИФІКАТОМ')).length, 1);
    await page.shotBoth('подяка без банку');

    /* --- друга покупка тим самим кодом: товар із нього, доставка карткою --- */
    await putInCart(s);
    await fillCheckout(s);
    await enterCode(s, code);
    await page.waitText('До сплати');
    t.eq('друга покупка: карткою лише доставка', (await settled(s)).due, NP_PRICE);
    const inv = await goToBank(s);
    t.eq('друга покупка: рахунок', inv.amount, NP_PRICE * 100);
    await page.click('Оплатити');
    await page.waitUrl('/thanks');
    await page.waitText('Сертифікат використано повністю');
    t.eq('друга покупка: на сертифікаті порожньо', await left(s, code), 0);
    t.eq('замовлень два', (await db.list('orders')).length, 2);

    /* --- код закінчився --- */
    await putInCart(s);
    await fillCheckout(s);
    await enterCode(s, code);
    await page.waitText('вже нічого не лишилось');
    const sum = await settled(s);
    t.eq('порожній код: платити повну суму, і це видно', sum.due, price + NP_PRICE);
    t.ok('порожній код: рядка «До сплати» з ним немає', !(await page.has('До сплати')));
    await page.shot('код закінчився');
  }
};
