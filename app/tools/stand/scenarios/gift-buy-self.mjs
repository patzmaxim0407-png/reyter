import { NP_PRICE } from '../carriers.mjs';
import { BUYER, fillGift, giftPurchase } from './steps.mjs';

export default {
  title: 'купівля: друкований собі, доставка при отриманні й одразу',
  size: 'phone',
  async run(s, t) {
    const { page } = s;
    const to = ['На імʼя: Олена', 'Друкований → ', 'Львів', 'Відділення №1', 'Покупець: ' + BUYER.name, BUYER.phone];

    await page.open('/gift');
    await fillGift(s, { amount: 1000, toName: 'Олена', buyer: BUYER, shipNow: false });
    await giftPurchase(s, t, { name: 'при отриманні', nominal: 1000, fee: 100, tell: [...to, 'Доставка: платить отримувач'] });

    // другий — тією самою людиною: контакти й адреса вже збережені
    await page.open('/gift');
    await fillGift(s, { amount: 2500, toName: 'Олена', shipNow: true, address: false });
    await giftPurchase(s, t, { name: 'одразу', nominal: 2500, fee: 100, shipping: NP_PRICE, tell: [...to, `Доставка: сплачено онлайн, ${NP_PRICE} грн`] });
    t.eq('замовлень два', (await s.db.list('orders')).length, 2);
  }
};
