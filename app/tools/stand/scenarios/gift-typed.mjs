import { buyCard, enterCode } from './steps.mjs';
import { press, ready, sleep, spoil, tally } from '../gift-steps.mjs';

export default {
  title: 'код у полі, «Застосувати» не натиснуто; код вставлено з підписом',
  size: 'phone',
  async run(s, t) {
    const { page, db } = s;
    const price = s.product.price;
    const field = (text) => page.fill('.promo input', text);

    const code = await buyCard(s, price * 2);
    await ready(s);
    await field(`Код: ${code} на ${price * 2} грн`);
    await press(page);
    await page.waitText('натисніть ще раз');
    t.ok('сертифікат: у банк на повну суму не повели', (await page.url()).includes('/checkout'), await page.url());
    t.ok('сертифікат: застосовано, видно «До сплати»', await page.has('До сплати'));
    t.eq('сертифікат: замовлення ще немає', (await db.list('orders')).length, 0);
    await page.shotBoth('код застосовано самим');
    await press(page);
    await page.waitUrl('/thanks', 20_000);
    await tally(s, t, 'сертифікат у полі', code, [1, price, 1]);
    await page.eval('localStorage.clear(); sessionStorage.clear()');

    /* --- неіснуючий сертифікат: далі не пускаємо --- */
    await ready(s);
    await field('RG-22222-22222');
    for (const n of [1, 2]) {
      await press(page);
      await page.waitText('Такого сертифіката немає');
      t.eq(`хибний сертифікат, натискання ${n}: замовлень не додалось`, (await db.list('orders')).length, 1);
    }
    await page.shot('хибний сертифікат');

    /* --- промокод з опискою: спиняємо один раз --- */
    await field('');
    await field('TENN');
    await press(page);
    await page.waitText('Промокод не знайдено');
    t.eq('описка в промокоді: перше натискання спиняє', (await db.list('orders')).length, 1);
    await page.shot('описка в промокоді');
    await press(page);
    await page.waitUrl(s.bank.url, 20_000);
    t.eq('описка в промокоді: друге натискання — замовлення є', (await db.list('orders')).length, 2);

    /* --- десять знаків без RG --- */
    await page.open('/checkout');
    await page.eval('localStorage.clear(); sessionStorage.clear()');
    await ready(s);
    await field(code.slice(3).replace('-', ''));
    await page.click('Застосувати');
    await page.waitText('До сплати');
    t.ok('без RG: код упізнано', await page.has(code));

    /* --- «Уже маєте сертифікат?» читає код так само --- */
    for (const [name, text] of [['з підписом', `REYTER, подарунковий сертифікат. Код: ${code} на ${price * 2} грн`], ['без RG', code.slice(3).replace('-', '')]]) {
      await page.open('/gift');
      await page.fill('#giftCode', text);
      await page.clickOn('.gift-check button[type=submit]');
      await page.waitText('На сертифікаті').catch(() => {});
      t.ok(`перевірка коду ${name}`, await page.has('На сертифікаті'));
    }
    await page.eval('localStorage.clear(); sessionStorage.clear()');

    /* --- воркер мовчить на перевірці коду --- */
    await ready(s);
    await spoil(page, 'gift-check', 'stuck');
    await enterCode(s, code);
    await page.waitText('Перевіряємо сертифікат');
    await page.waitText('Не вдалося перевірити сертифікат', 20_000);
    t.ok('перевірка зависла: кнопка оплати знову жива', !(await page.eval("document.querySelector('.btn--order').disabled")));
    await page.shot('перевірка зависла');

    /* --- не дочекались і стерли код --- */
    const alive = () => page.eval("!document.querySelector('.btn--order').disabled");
    await spoil(page, 'gift-check', 'stuck');
    await page.click('Застосувати');
    await page.waitText('Перевіряємо сертифікат');
    await page.fill('.promo input', '');
    await sleep(300);
    t.ok('стерли код: кнопка ожила одразу', await alive());
    await sleep(16_000);
    t.ok('стерли код: запізніла відмова не зʼявилась', !(await page.has('Не вдалося перевірити сертифікат')) && (await alive()));
  }
};
