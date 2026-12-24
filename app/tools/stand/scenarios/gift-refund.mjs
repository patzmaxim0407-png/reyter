import { until } from '../procs.mjs';
import { askCard, buyCard, buyNum, cert, flat, left, payCreate } from './steps.mjs';

export default {
  title: 'повернення грошей: за сертифікат — код блокується, за доплату — ні',
  size: 'phone',
  async run(s, t) {
    const { page, bank, product } = s;
    const invoiceOf = (num) => bank.byOrder(num).find((x) => x.paidAt).invoiceId;
    const check = (code) => s.worker.ask({ type: 'gift-check', code });
    const said = (num, ...parts) => s.telegram.find((m) => [num, ...parts].every((p) => flat(m.text).includes(p)));

    /* --- у кабінеті банку: звістку приносить вебхук --- */
    const a = buyNum();
    const codeA = await buyCard(s, 1000, a);
    bank.refund(invoiceOf(a));
    await t.until('банк повернув: код заблоковано', async () => (await cert(s, a)).state === 'blocked');
    t.eq('банк повернув: перевірка коду', [(await check(codeA)).valid, (await check(codeA)).reason].join(), 'false,blocked');
    t.eq('банк повернув: платити ним не можна', (await payCreate(s, { gift: codeA })).reason, 'blocked');
    await t.until('банк повернув: Telegram', () => said(a, 'ПОВЕРНЕНО', codeA, 'заблоковано'));

    /* --- з адмінки: вебхука не чекаємо; код уже частково витрачено --- */
    const b = buyNum();
    const codeB = await buyCard(s, 1000, b);
    const used = await payCreate(s, { gift: codeB });
    const took = await s.worker.ask({ type: 'gift-take', orderNum: used.num, code: codeB });
    t.eq('перед поверненням ним заплатили', [used.covered, took.ok].join(), 'true,true');
    bank.knobs.lose = true;
    const back = await s.worker.admin({ type: 'pay-refund', invoiceId: invoiceOf(b) });
    t.ok('адмінка повернула', back.ok, back.error);
    const locked = await cert(s, b);
    t.eq('адмінка повернула: заблоковано тієї ж миті', locked.state, 'blocked');
    t.ok('адмінка повернула: видно, скільки вже витратили', flat(locked.note).includes(`${product.price} грн`), locked.note);
    bank.knobs.lose = 0;
    await bank.hook(invoiceOf(b), { force: true });
    t.eq('вебхук після неї нічого не міняє', (await cert(s, b)).state, 'blocked');

    /* --- повернули лише послугу: номінал оплачено, код діє --- */
    const c = buyNum();
    const codeC = await buyCard(s, 1000, c);
    await s.worker.admin({ type: 'pay-refund', invoiceId: invoiceOf(c), amount: 50 });
    t.eq('повернули 50 грн за оформлення: код діє', [(await cert(s, c)).state, (await check(codeC)).left].join(), 'active,1000');
    await s.worker.admin({ type: 'pay-refund', invoiceId: invoiceOf(c), amount: 1 });
    t.eq('ще гривня — номінал неповний: заблоковано', (await cert(s, c)).state, 'blocked');

    /* --- доплата за товар --- */
    const codeD = await buyCard(s, 600);
    const order = await payCreate(s, { gift: codeD });
    await bank.pay(order.invoiceId);
    await until('доплату враховано', async () => (await cert(s, codeD)).spends[0].state === 'spent');
    t.ok('доплату повернули', (await s.worker.admin({ type: 'pay-refund', invoiceId: order.invoiceId })).ok);
    const spend = (await cert(s, codeD)).spends[0];
    t.eq('доплата: сертифікат діє, списане стоїть', [(await cert(s, codeD)).state, spend.state, spend.amount, spend.got].join(), 'active,spent,600,0');
    await t.until('доплата: Telegram нагадує про сертифікат', () => said(order.num, 'ПОВЕРНЕНО', 'списано 600 грн'));
    const map = await s.worker.admin({ type: 'pay-map' });
    t.eq('доплата: адмінка бачить повернене', map.map[order.num]?.refunded, product.price - 600);
    await page.open('/thanks?num=' + order.num);
    await page.waitText('Кошти за цим замовленням повернуто');
    t.ok('доплата: покупець бачить, що повернуто', true);

    const undo = await s.worker.admin({ type: 'gift-set', op: 'back', orderNum: order.num });
    t.ok('адмінка повернула гроші на сертифікат', undo.ok, undo.error);
    t.eq('на ньому знову весь номінал', await left(s, codeD), 600);
    t.eq('і ним знову платять', (await payCreate(s, { gift: codeD })).gift?.off, 600);

    const never = await askCard(s, 600);
    t.eq('неоплачене не повертають', (await s.worker.admin({ type: 'pay-refund', invoiceId: never.invoiceId })).ok, false);
  }
};
