import { NP_PRICE } from '../carriers.mjs';
import { BUYER, cert, codesIn, fillGift, giftPurchase, giftToBank } from './steps.mjs';

const FRIEND = { name: 'Олена Коваль', phone: '+380501112233' };

export default {
  title: 'купівля: друкований іншій людині, повернення з банку, перевірка коду',
  size: 'phone',
  async run(s, t) {
    const { page, db } = s;
    await page.open('/gift');
    await fillGift(s, { amount: 1000, toName: 'Олена', buyer: BUYER, other: FRIEND });
    t.ok('доставку отримувачеві платити не пропонують', !(await page.has('Сплачу при отриманні')));

    // дійшов до банку, повернувся й натиснув ще раз — купівля та сама
    const first = await giftToBank(s);
    await page.back();
    await page.waitUrl('/gift');
    const { num, code, inv } = await giftPurchase(s, t, {
      name: 'іншій людині', nominal: 1000, fee: 100, shipping: NP_PRICE,
      tell: ['На імʼя: Олена', 'Львів', 'Відділення №1', `Отримувач: ${FRIEND.name}, ${FRIEND.phone}`, `Доставка: сплачено онлайн, ${NP_PRICE} грн`, 'Покупець: ' + BUYER.name]
    });
    t.eq('після «назад» номер той самий', num, first.reference);
    t.ok('перший рахунок погашено', first.invoiceId === inv.invoiceId || s.bank.invoice(first.invoiceId).status === 'expired');
    t.eq('замовлення одне', (await db.list('orders')).length, 1);

    // форма вже забула подарунок: друге натискання не продає вдруге
    await page.open('/gift');
    await page.clickOn('.gift-form .btn--order');
    await page.waitText('Впишіть суму');
    t.eq('рахунків не додалось', s.bank.byOrder(num).filter((x) => x.status === 'success').length, 1);
    t.eq('і замовлень теж', (await db.list('orders')).length, 1);

    await page.open('/gift');
    t.eq('суму у формі стерто', await page.eval("document.querySelector('#giftAmount').value"), '');
    await page.fill('#giftCode', code.toLowerCase().replace(/-/g, ' '));
    await page.click('Перевірити');
    await page.waitText('На сертифікаті 1 000 грн із 1 000');
    t.ok('перевірка коду показує залишок', true);
    await page.fill('#giftCode', 'RG-22222-22222');
    await page.click('Перевірити');
    await page.waitText('Такого сертифіката немає');
    t.eq('код досі один', codesIn(await cert(s, num)).length, 1);
  }
};
