import { setTimeout as sleep } from 'node:timers/promises';
import { until } from '../procs.mjs';
import { BUYER, askCard, buyCard, cert, codesIn, fillGift, giftToBank, left, payCreate } from './steps.mjs';

export default {
  title: 'вебхук банку: кілька разів, загубився, запізнився',
  size: 'phone',
  async run(s, t) {
    const { page, bank, product } = s;
    const born = (num) => s.telegram.filter((m) => m.text.includes(num) && codesIn(m.text).length);
    const map = () => s.worker.admin({ type: 'pay-map' });

    /* --- той самий кілька разів --- */
    bank.knobs.twice = true;
    const many = await askCard(s, 1000);
    await bank.pay(many.invoiceId);
    const code = (await until('код', async () => (await cert(s, many.num)).code && cert(s, many.num))).code;
    await Promise.all([1, 2, 3].map(() => bank.hook(many.invoiceId, { force: true })));
    await until('усі пʼять дійшли', () => bank.hooks.filter((h) => h.invoiceId === many.invoiceId && h.http === 200).length === 5);
    await sleep(300);
    t.eq('кілька разів: код той самий', (await cert(s, many.num)).code, code);
    t.eq('кілька разів: повідомлення одне', born(many.num).length, 1);
    t.eq('кілька разів: на балансі номінал', await left(s, code), 1000);

    const extra = await payCreate(s, { gift: code, qty: 2 });
    await bank.pay(extra.invoiceId);
    await bank.hook(extra.invoiceId, { force: true });
    await until('доплату враховано', async () => (await cert(s, code)).spends[0].state === 'spent');
    await sleep(300);
    t.eq('кілька разів: доплату списано раз', await left(s, code), 0);
    t.eq('кілька разів: «ОПЛАЧЕНО» одне', s.telegram.filter((m) => m.text.includes(extra.num)).length, 1);
    bank.knobs.twice = false;

    /* --- загубився --- */
    bank.knobs.lose = true;
    const lost = await askCard(s, 700);
    await bank.pay(lost.invoiceId);
    await sleep(300);
    t.eq('загубився: коду ще немає', (await cert(s, lost.num)).code, '');
    const news = await map();
    t.eq('загубився: адмінка питає pay-map — код є', news.gifts?.certs[lost.num]?.state, 'active');
    const found = news.gifts?.certs[lost.num]?.code;
    await t.until('загубився: Telegram із цим кодом', () => born(lost.num).find((m) => m.text.includes(found)));
    t.eq('загубився: другий pay-map нічого не міняє', (await map()).gifts.certs[lost.num]?.code, found);
    await sleep(300);
    t.eq('загубився: повідомлення одне', born(lost.num).length, 1);
    t.eq('без ключа pay-map не відповідає', (await s.worker.ask({ type: 'pay-map' })).http, 403);

    const part = await payCreate(s, { gift: found });
    await bank.pay(part.invoiceId);
    t.eq('загубився за доплату: бронь стоїть', (await cert(s, found)).spends[0].state, 'held');
    const seen = (await map()).gifts.spends[part.num];
    t.eq('загубився за доплату: pay-map списав', [seen?.state, seen?.off, seen?.due].join(), `spent,700,${product.price - 700}`);
    await t.until('загубився за доплату: Telegram', () => s.telegram.find((m) => m.text.includes('ОПЛАЧЕНО') && m.text.includes(part.num)));
    bank.knobs.lose = 0;

    /* --- запізнився: людина на /thanks раніше за нього --- */
    bank.knobs.hookDelay = 4000;
    await page.open('/gift');
    await fillGift(s, { kind: 'online', amount: 600, toName: 'Марко', buyer: BUYER, via: 'Пошта' });
    const late = await giftToBank(s);
    await page.click('Оплатити');
    await page.waitUrl('/thanks?num=' + late.reference);
    await page.waitText('Оплату отримано');
    t.ok('запізнився: подяка його не чекала', !bank.hooks.some((h) => h.invoiceId === late.invoiceId));
    const early = (await cert(s, late.reference)).code;
    t.ok('запізнився: код уже є', !!early);
    await until('вебхук таки прийшов', () => bank.hooks.some((h) => h.invoiceId === late.invoiceId && h.http === 200));
    await sleep(300);
    t.eq('запізнився: код той самий', (await cert(s, late.reference)).code, early);
    t.eq('запізнився: повідомлення одне', born(late.reference).length, 1);

    /* --- запізнився так, що гроші вже повернули --- */
    const undone = await askCard(s, 600);
    bank.knobs.hookDelay = 800;
    void bank.pay(undone.invoiceId);
    bank.knobs.hookDelay = 0;
    bank.refund(undone.invoiceId);
    await until('обидва вебхуки дійшли', () => bank.hooks.filter((h) => h.invoiceId === undone.invoiceId && h.http === 200).length === 2);
    t.eq('оплата прийшла після повернення: коду немає', (await cert(s, undone.num)).code, '');
  }
};
