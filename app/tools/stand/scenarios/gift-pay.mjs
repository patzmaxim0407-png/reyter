import { BUYER, fillCheckout, goToBank, putInCart } from './steps.mjs';
import { NP_PRICE } from '../carriers.mjs';

/** Купити сертифікат повз сторінку й дочекатись коду. */
async function buyCard(s, t, orderNum, nominal) {
  const made = await s.worker.ask({
    type: 'gift-create', orderNum, nominal, kind: 'online', toName: 'Олена', who: 'self', via: 'email',
    at: BUYER.email, shipping: 0, buyer: BUYER, delivery: '', comment: '', lang: 'uk', meta: {}
  });
  s.bank.pay(made.invoiceId);
  const said = await t.until('код народився', () => s.telegram.find((m) => /RG-\w{5}-\w{5}/.test(m.text) && m.text.includes(orderNum)));
  return said.text.match(/RG-\w{5}-\w{5}/)[0];
}

const left = async (s, code) => (await s.worker.ask({ type: 'gift-check', code })).left;

export default {
  title: 'оплата сертифікатом: частково, повтор, повністю',
  size: 'phone',
  async run(s, t) {
    if (!s.worker.ledger) return t.note('реєстру сертифікатів у воркері ще немає');
    const { page, db, product } = s;
    const price = product.price;

    /* --- частково, разом із промокодом і доставкою --- */
    const small = await buyCard(s, t, 'G-261224-10001', 550);
    const off10 = Math.floor(price / 10);
    const due = price - off10 - 550 + NP_PRICE;
    await putInCart(s);
    await fillCheckout(s, { promo: 'TEN' });
    await page.fill('.promo input', small.toLowerCase().replace(/-/g, ' '));
    await page.click('Застосувати');
    await page.waitText('До сплати');
    t.eq('на екрані: доплата', await page.money('.checkout-summary .sum'), due);
    await page.shotBoth('частково');
    const inv = await goToBank(s);
    t.eq('рахунок рівно на суму з екрана', inv.amount, due * 100);
    const one = await t.until('замовлення в базі', async () => (await db.find('orders', 'num', inv.reference))[0]);
    t.eq('total повний', one.total, price - off10 + NP_PRICE);
    t.eq('сертифікат у замовленні', [one.customer.gift.code, one.customer.gift.off].join(), small + ',550');
    t.ok('номер — пʼять цифр', /^R-\d{6}-\d{5}$/.test(one.num), one.num);
    await t.until('промокод порахував використання', async () => (await db.get('promos/TEN')).usedCount === 1);
    await t.until('запис для відстеження', () => db.get('tracking/' + one.trackKey));
    t.ok('у відстеженні коду немає', !JSON.stringify(await db.get('tracking/' + one.trackKey)).includes(small));

    /* --- передумав у банку, доплатив із порожнього кошика --- */
    await page.open('/checkout');
    await page.click('Оплатити замовлення');
    await page.waitUrl(s.bank.url);
    const again = s.bank.invoice((await page.url()).split('/').pop());
    t.eq('повторна оплата — та сама сума', again.amount, due * 100);
    await page.click('Оплатити');
    await page.waitUrl('/thanks');
    await page.waitText('Оплату отримано');
    await page.waitText('сертифікатом');
    await page.shotBoth('подяка за доплату');

    /* --- повністю, а відповідь воркера губиться --- */
    const big = await buyCard(s, t, 'G-261224-10002', price * 3);
    await putInCart(s);
    await fillCheckout(s, { shipNow: false });
    await page.fill('.promo input', big);
    await page.click('Застосувати');
    await page.waitText('Підтвердити замовлення');
    t.eq('до сплати нуль', await page.money('.checkout-summary .sum'), 0);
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
    const before = (await db.list('orders')).length;
    await page.click('Підтвердити замовлення');
    await page.waitText('двічі з сертифіката не спишеться');
    t.eq('без відповіді замовлення не пишемо', (await db.list('orders')).length, before);
    t.eq('а гроші вже списані', await left(s, big), price * 2);
    await page.shot('відповідь загубилась');
    await page.open('/checkout');
    await page.waitText('Підтвердити замовлення');
    await page.click('Інша адреса');
    await page.pick('#coCity', 'Льв', 'Львів');
    await page.pick('#coBranch', '', 'Відділення №1');
    await page.click('Підтвердити замовлення');
    await page.waitUrl('/thanks');
    await page.waitText('Сплачено сертифікатом');
    await page.waitText('лишилось');
    t.eq('списано рівно раз', await left(s, big), price * 2);
    t.eq('замовлень додалось одне', (await db.list('orders')).length, before + 1);
    await page.shotBoth('подяка без банку');
  }
};
