import { NP_PRICE } from '../carriers.mjs';
import { BUYER, enterCode, fillCheckout, fillGift, goToBank, putInCart, settled } from './steps.mjs';

const CODE = 'RG-23456-7CDEF';

export default {
  title: 'сайт новий, воркер ще старий: мовчки повної суми не беремо, сертифікатів не продаємо',
  size: 'phone',
  worker: 'old',
  async run(s, t) {
    const { page, db, bank, product } = s;
    const full = product.price + NP_PRICE;
    t.ok('воркер справді без реєстру', !s.worker.ledger);

    /* --- купівля --- */
    await page.open('/gift');
    await fillGift(s, { kind: 'online', amount: 1000, toName: 'Олена', buyer: BUYER, via: 'Пошта' });
    await page.clickOn('.gift-form .btn--order');
    await page.waitText('Не вдалося почати оплату');
    t.ok('купівля: лишились на формі', (await page.url()).includes('/gift'), await page.url());
    t.eq('купівля: сума у формі ціла', (await page.eval("document.querySelector('#giftAmount').value")).replace(/\s/g, ''), '1000');
    t.eq('купівля: ні рахунку, ні замовлення', [bank.invoices.size, (await db.list('orders')).length].join(), '0,0');
    await page.shotBoth('купівля');

    /* --- код на оформленні --- */
    await putInCart(s);
    await fillCheckout(s);
    await enterCode(s, CODE);
    await page.waitText('Не вдалося перевірити сертифікат');
    t.eq('код не перевірився: сума повна, і це видно', (await settled(s)).due, full);
    await page.shot('код не перевірився');

    /* --- код уже на екрані, а воркер відкотили --- */
    await page.eval(`(() => {
      const real = window.fetch;
      window.fetch = (url, init) => String(init?.body || '').includes('"gift-check"')
        ? Promise.resolve(Response.json({ ok: true, valid: true, code: '${CODE}', nominal: 600, left: 600 }))
        : real(url, init);
    })()`);
    await enterCode(s, CODE);
    await page.waitText('До сплати');
    t.eq('на екрані доплата', (await settled(s)).due, full - 600);
    await page.click('Онлайн оплата');
    await page.waitText('оплату ми не відкрили');
    t.ok('у банк на повну суму не повели', (await page.url()).includes('/checkout'), await page.url());
    t.eq('замовлення не записано', (await db.list('orders')).length, 0);
    await page.shot('оплату не відкрито');

    // прибрав код — платить повну суму, знаючи про це
    await page.clickOn('.promo__remove');
    t.eq('без коду — повна сума', (await settled(s)).due, full);
    const inv = await goToBank(s);
    t.eq('рахунок = екран', inv.amount, full * 100);
    t.eq('живий рахунок один', [...bank.invoices.values()].filter((x) => x.status === 'created').length, 1);

    /* --- «Оплатити ще раз» за замовлення із сертифікатом --- */
    bank.expire(inv.invoiceId);
    await page.open('/');
    await page.eval(`(() => {
      const all = JSON.parse(localStorage.getItem('reyter:orders'));
      all[0].customer.gift = { code: '${CODE}', off: 600 };
      localStorage.setItem('reyter:orders', JSON.stringify(all));
    })()`);
    await page.open('/checkout');
    await page.click('Оплатити замовлення');
    await page.waitText('Сертифікат не вдалося застосувати');
    t.ok('повторна оплата: повної суми мовчки не беремо', (await page.url()).includes('/checkout'), await page.url());
    await page.shot('повторна оплата');
    const plain = await goToBank(s, 'Оплатити без сертифіката');
    t.eq('повна сума — лише кнопкою, де вона написана', plain.amount, full * 100);
    await page.click('Оплатити');
    await page.waitUrl('/thanks');
    await page.waitText('Оплату отримано');
  }
};
