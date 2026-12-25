import { NP_PRICE } from '../carriers.mjs';
import { askCard, buyCard, cert, BUYER, flat, goToBank, grn, payCreate } from './steps.mjs';
import { press, ready, sleep, spoil, tally } from '../gift-steps.mjs';

export default {
  limit: 300_000,
  title: 'кабінет: числа після повторної оплати, доставка у відділенні, списання з кабінету',
  size: 'phone',
  async run(s, t) {
    const { page, db } = s;
    const price = s.product.price;
    const mail = 'member@example.com';
    await page.login({ email: mail });
    const card = (num) => page.eval(`[...document.querySelectorAll('.order-card')].find((e) => e.innerText.includes(${JSON.stringify(num)}))?.innerText.replace(/\\s+/g, ' ') || ''`);
    const cabinet = async (num) => {
      for (let i = 0; i < 4; i++) {
        await page.open('/account?tab=orders');
        if (await page.waitText(num, 7000).then(() => true, () => false)) return;
      }
      throw new Error('у кабінеті немає ' + num);
    };
    const orderOf = async (code) => (await db.list('orders')).find((o) => o.customer?.gift?.code === code);

    /* --- доставка у відділенні: «до сплати 0», але платити ще є за що --- */
    let code = await buyCard(s, price);
    await ready(s, { code });
    await press(page);
    await page.waitUrl('/thanks', 20_000);
    await page.waitText('Сплачено сертифікатом');
    const later = `Доставку (≈${NP_PRICE} грн) оплатите у відділенні при отриманні`;
    t.ok('подяка: про доставку сказано', await page.has(later), await page.text('main'));
    await page.shotBoth('подяка, доставка у відділенні');
    const first = await orderOf(code);
    await tally(s, t, 'з акаунта', code, [1, price, 1]);
    await cabinet(first.num);
    t.ok('кабінет: про доставку сказано', (await card(first.num)).includes(later), await card(first.num));

    /* --- гроші сертифіката пішли на інше, доплатили карткою --- */
    code = await buyCard(s, 1000);
    await ready(s, { code, shipNow: true });
    const inv = await goToBank(s);
    const num = inv.reference;
    const other = await payCreate(s, { gift: code });
    const took = await s.worker.ask({ type: 'gift-take', orderNum: other.num, code });
    t.eq('інше замовлення забрало гроші', took.gift?.off, price);
    const off = 1000 - price;
    const due = price + NP_PRICE - off;
    await cabinet(num);
    await page.waitText('До сплати: ');
    t.ok('не сплачено: «До сплати»', !(await card(num)).includes('Сплачено карткою'), await card(num));
    await page.click('Оплатити замовлення');
    await page.waitText(`до сплати ${due} грн`);
    await goToBank(s, `Оплатити ${due} грн`);
    await page.click('Оплатити');
    await page.waitUrl('/thanks');
    await page.waitText('Оплату отримано');
    const thanks = flat(await page.text('.paybox'));
    t.ok('подяка: справжні числа', thanks.includes(grn(due)) && thanks.includes(grn(off)), thanks);
    await cabinet(num);
    await page.waitText('Оплату отримано');
    await sleep(600);
    const text = flat(await card(num));
    t.ok('картка: ті самі числа, що на подяці', text.includes('−' + grn(off)) && text.includes('Сплачено карткою: ' + grn(due)), text);
    t.ok('оплачене не просить доплатити', !text.includes('До сплати'), text);
    t.eq('шапка: сплачене карткою', await page.eval(`[...document.querySelectorAll('.account__stat dd')][1]?.innerText.replace(/\\D/g, '') || ''`), String(due));
    const steps = () => page.eval("[...document.querySelector('.tracker').querySelectorAll('.tracker__label')].filter((e) => e.getBoundingClientRect().width > 2).length");
    t.eq('крокомір на телефоні: видно один підпис', await steps(), 1);
    await page.size('wide');
    t.eq('на компʼютері — усі', await steps(), 5);
    await page.size('phone');
    await page.shotBoth('кабінет після доплати');
    await page.open('/en/account?tab=orders');
    await page.waitText('Paid by card');
    const en = flat(await card(num));
    t.ok('англійською так само', !en.includes('To pay') && en.includes('Payment received'), en);
    await page.shotBoth('кабінет після доплати, англійською');

    /* --- списання не пройшло, а сертифікат заблокували: платимо карткою --- */
    code = await buyCard(s, price);
    const bought = (await s.worker.admin({ type: 'gift-list' })).certs.find((c) => c.code === code).orderNum;
    await ready(s, { code });
    await spoil(page, 'gift-take', 'stuck', 9);
    await press(page);
    for (let i = 0; i < 500 && !(await orderOf(code)); i++) await sleep(50);
    t.ok('адмінка заблокувала', (await s.worker.admin({ type: 'gift-set', op: 'block', orderNum: bought, note: 'перевірка' })).ok);
    const last = await orderOf(code);
    await page.open('/thanks?num=' + last.num);
    await page.waitText('сертифікат не списався');
    t.ok('відмова: сказано чому', await page.has('Цей сертифікат не діє'), await page.text('main'));
    await page.shotBoth('сертифікат не списався');
    const pay = await goToBank(s, 'Оплатити без сертифіката');
    t.eq('відмова: карткою повна сума', pay.amount, price * 100);
    await page.click('Оплатити');
    await page.waitText('Оплату отримано');
    await cabinet(last.num);
    await page.waitText('Оплату отримано');
    await sleep(600);
    const whole = flat(await card(last.num));
    t.ok('усе карткою: рядка сертифіката в кабінеті немає', !whole.includes('−' + grn(price)) && whole.includes(grn(price)), whole);
    await page.shotBoth('кабінет, усе карткою');

    /* --- куплений електронний сертифікат: сплачено, але ще не готовий --- */
    const gift = await askCard(s, 700);
    await s.bank.pay(gift.invoiceId);
    await db.set('orders/' + gift.num, {
      num: gift.num, date: new Date().toISOString(), status: 'new', uid: 'uid-member', email: mail, subtotal: 750, discount: 0, shipping: 0, total: 750,
      items: [{ id: 'GIFT-CARD', name: 'Подарунковий сертифікат', qty: 1, price: 700 }, { id: 'GIFT-FEE', name: 'Оформлення електронного сертифіката', qty: 1, price: 50 }],
      customer: { ...BUYER, email: mail, giftBuy: { nominal: 700, fee: 50, kind: 'online', toName: 'Олена', who: 'self', via: 'email', at: mail } }
    });
    await cabinet(gift.num);
    await page.waitText('Готуємо ваш сертифікат');
    t.ok('сплачена купівля: не «після оплати»', !(await card(gift.num)).includes('після оплати'), await card(gift.num));

    const unpaid = await askCard(s, 700);
    const was = (await db.list('orders')).find((o) => o.num === gift.num);
    await db.set('orders/' + unpaid.num, { ...was, num: unpaid.num, status: 'confirmed' });
    await cabinet(unpaid.num);
    await t.until('кабінет, підтверджена й не сплачена: «після оплати»', async () => (await card(unpaid.num)).includes('Сертифікат оформимо після оплати'));

    /* --- відстеження електронного: три кроки, а не шлях посилки --- */
    const phone = BUYER.phone;
    const keyOf = (num) => page.eval(`(async () => {
      const raw = ${JSON.stringify(num)} + '|' + ${JSON.stringify(phone.replace(/\D/g, '').slice(-9))};
      const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw));
      return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('').slice(0, 40);
    })()`);
    const key = await keyOf(gift.num);
    const track = (status, num = gift.num, at = key) => db.set('tracking/' + at, {
      num, date: new Date().toISOString(), status, total: 750, ttn: '', carrier: '', city: '', log: [],
      items: [{ name: 'Подарунковий сертифікат', size: '', qty: 1 }]
    });
    const find = async (en = false) => {
      await page.open((en ? '/en' : '') + '/track?num=' + gift.num);
      await page.fill('#trkPhone', phone);
      await page.clickOn('form.form-grid button');
      await page.waitText(gift.num);
    };
    const hint = () => page.eval("document.querySelector('.tracker__hint')?.innerText || ''");
    const said = async (what, status, words) => {
      await track(status);
      for (const en of [false, true]) {
        await find(en);
        await t.until(`${what}, ${en ? 'en' : 'uk'}`, async () => (await hint()) === words[en ? 1 : 0]);
        await page.shotBoth(`відстеження, ${what}, ${en ? 'en' : 'uk'}`);
      }
    };
    await page.eval('localStorage.clear()');
    const quiet = () => [s.telegram.length, s.mails.length, s.meta.length].join();
    const before = quiet();
    await said('сплачено, нове', 'new', ['Оплату отримано. Готуємо ваш сертифікат.', 'Payment received. We are preparing your gift card.']);
    await said('сплачено, підтверджено', 'confirmed', ['Готуємо сертифікат — скоро надішлемо', 'We are preparing the gift card and will send it soon']);
    t.eq('чотири пошуки: Telegram, листи й Meta мовчать', quiet(), before);
    t.ok('коду на сторінці немає', !(await page.eval('document.documentElement.innerHTML')).includes((await cert(s, gift.num)).code));
    const host = new URL((await db.get('settings/public')).workerUrl).host;
    const unsure = ['Якщо ви вже оплатили — готуємо сертифікат. Якщо ще ні — почнемо після оплати', 'If you have already paid, we are preparing your gift card. If not, we will start after payment'];
    await page.mute(host);
    await said('воркер мовчить', 'confirmed', unsure);
    await page.mute(host, false);
    await s.worker.admin({ type: 'pay-refund', invoiceId: gift.invoiceId });
    await said('повернуто', 'confirmed', ['Кошти за цим замовленням повернуто.', 'This order has been refunded.']);
    const owed = await askCard(s, 700);
    const oweKey = await keyOf(owed.num);
    await track('confirmed', owed.num, oweKey);
    for (const [L, words] of [['', 'Сертифікат оформимо після оплати'], ['/en', 'We prepare the gift card after payment']]) {
      await page.open(L + '/track?num=' + owed.num);
      await page.fill('#trkPhone', phone);
      await page.clickOn('form.form-grid button');
      await t.until(`не сплачено, підтверджено${L}`, async () => (await hint()) === words);
      await page.shotBoth('відстеження, не сплачено' + (L ? ', en' : ', uk'));
    }
    await track('done');
    await page.open('/track?num=' + gift.num);
    await page.fill('#trkPhone', phone);
    await page.clickOn('form.form-grid button');
    await page.waitText('Сертифікат надіслано');
    t.eq('відстеження: три кроки', await page.eval("document.querySelectorAll('.tracker__step').length"), 3);
    await page.shotBoth('відстеження електронного');
  }
};
