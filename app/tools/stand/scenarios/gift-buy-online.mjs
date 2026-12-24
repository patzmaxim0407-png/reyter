import { BUYER, codesIn, fillGift, giftPurchase, giftToBank } from './steps.mjs';

export default {
  title: 'купівля: електронний на пошту й у месенджер, англійською',
  size: 'phone',
  async run(s, t) {
    const { page, db } = s;
    const base = { kind: 'online', toName: 'Марко', buyer: BUYER };

    await page.open('/gift');
    await fillGift(s, { ...base, amount: 550, via: 'Пошта' });
    await giftPurchase(s, t, { name: 'собі на пошту', nominal: 550, fee: 50, tell: ['На імʼя: Марко', 'надіслати на пошту ' + BUYER.email] });

    await page.open('/gift');
    await fillGift(s, { ...base, amount: 700, via: 'Пошта', other: true, at: 'friend@example.com' });
    await giftPurchase(s, t, { name: 'на чужу пошту', nominal: 700, fee: 50, tell: ['надіслати на пошту friend@example.com', 'Покупець: ' + BUYER.name] });

    await page.open('/gift');
    await fillGift(s, { ...base, amount: 800, via: 'Telegram', other: true, at: '@friend_stand' });
    await giftPurchase(s, t, { name: 'у Telegram', nominal: 800, fee: 50, tell: ['надіслати у Telegram @friend_stand'] });

    // те саме англійською: форма памʼятає вибір, банк повертає на /en
    await page.open('/en/gift');
    await page.fill('#giftAmount', '900');
    await page.fill('#giftToName', 'Max');
    await page.waitText('Pay UAH 950');
    const inv = await giftToBank(s);
    t.eq('англійською: у рахунку', inv.amount, 95000);
    t.eq('англійською: у базі', (await db.find('orders', 'num', inv.reference))[0]?.total, 950);
    await page.click('Оплатити');
    await page.waitUrl('/en/thanks');
    await page.waitText('Payment received');
    await t.until('англійською: код у Telegram', () => s.telegram.find((m) => m.text.includes(inv.reference) && codesIn(m.text).length === 1));
  }
};
