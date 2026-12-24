import { setTimeout as sleep } from 'node:timers/promises';
import { buyCard, enterCode, fillCheckout, putInCart, says, settled } from './steps.mjs';

/* На телефоні із застосунком Monobank посилання на рахунок забирає
   застосунок, а вкладка магазину лишається під ним. Вона має казати
   правду: «чекає на оплату», а коли людина повернулась — «отримано». */
export default {
  title: 'рахунок відкрив застосунок банку, а вкладка лишилась',
  size: 'phone',
  async run(s, t) {
    const { page, bank, db } = s;
    const cases = [['звичайне', '']];
    if (s.worker.ledger) cases.push(['сертифікат і картка', await buyCard(s, 600)]);

    for (const [name, code] of cases) {
      await page.open('/track');
      await page.eval('localStorage.clear(); sessionStorage.clear()');
      await putInCart(s);
      await fillCheckout(s);
      if (code) {
        await enterCode(s, code);
        await settled(s);
      }
      const before = bank.opened.length;
      bank.knobs.app = true;
      await page.click('Онлайн оплата');
      await t.until(`${name}: застосунок забрав посилання`, () => bank.opened.length > before);
      const bill = bank.invoice(bank.opened.at(-1).invoiceId);

      await page.waitText('чекає на оплату', 8000).catch(() => {});
      const left = await page.text('main');
      t.ok(`${name}: вкладка каже, що чекає на оплату`, says({ text: left }, bill.reference, 'чекає на оплату'), left.slice(0, 160));
      t.ok(`${name}: «Надсилаємо…» не лишилось`, !left.includes('Надсилаємо'), left.slice(0, 160));
      const top = await page.eval(`Math.round(document.querySelector('.checkout-empty__pending')?.getBoundingClientRect().top ?? -9999)`);
      t.ok(`${name}: це видно на екрані, а не за його межами`, top >= 0 && top < 700, `верх на ${top}`);
      await page.shot(`${name}, до оплати`);

      // оплатили в застосунку й повернулись у браузер
      t.ok(`${name}: оплачено`, await bank.pay(bill.invoiceId));
      await sleep(400);
      await page.eval("document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('focus'))");
      await page.waitText('Оплату отримано');
      t.ok(`${name}: платити вдруге не пропонує`, !(await page.has('Оплатити')));
      await page.shot(`${name}, після оплати`);
      t.eq(`${name}: замовлення в базі одне`, (await db.find('orders', 'num', bill.reference)).length, 1);
      bank.knobs.app = false;
    }
  }
};
