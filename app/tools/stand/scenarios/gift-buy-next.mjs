import { BUYER, codesIn, fillGift, giftToBank } from './steps.mjs';
import { sleep } from '../gift-steps.mjs';
import { until } from '../procs.mjs';

/* Форму змінили, а попередню купівлю тим часом оплатили: нічого з
   вписаного не губимо, на чужу подяку не ведемо, другий купити можна. */

const val = (page, id) => page.eval(`(document.querySelector('#${id}')?.value ?? '').replace(/\\s/g, ' ')`);
const PAY = '.gift-form .btn--order';

export default {
  title: 'купівля: другий подарунок, коли перший щойно оплатили; Delete; база мовчить',
  size: 'phone',
  limit: 240_000,
  async run(s, t) {
    const { page, db, bank } = s;
    const code = (inv) => until('код', () => s.telegram.find((m) => m.text.includes(inv.reference) && codesIn(m.text).length));
    await page.open('/gift');
    await fillGift(s, { kind: 'online', amount: 1000, toName: 'Олена', buyer: BUYER, other: true, via: 'Telegram', at: '@olena_k' });
    const first = await giftToBank(s);
    await page.back();
    await page.waitUrl('/gift');
    await page.waitText('Оплатити 1 050');
    await sleep(1500);

    /* --- Delete перед пробілом тисяч --- */
    await page.fill('#giftAmount', '1500');
    const del = (at) => page.eval(`(() => {
      const el = document.querySelector('#giftAmount');
      el.focus();
      el.setSelectionRange(${at}, ${at});
      document.execCommand('forwardDelete');
    })()`);
    await del(1);
    t.eq('Delete перед пробілом стирає цифру', await val(page, 'giftAmount'), '100');

    /* --- перший оплатили з телефона, а тут уже другий --- */
    await bank.pay(first.invoiceId);
    await code(first);
    const second = { giftAmount: '2 000', giftToName: 'Ігор', giftAtPhone: '@ihor_k', giftComment: 'запакуйте окремо' };
    for (const [id, v] of Object.entries(second)) await page.fill('#' + id, v);
    await page.waitText('Оплатити 2 050');
    const bills = bank.invoices.size;
    await page.clickOn(PAY);
    await page.waitText(`(№${first.reference}) уже оплачено`);
    t.ok('лишились на формі', (await page.url()).includes('/gift'), await page.url());
    t.eq('рахунку ще немає', bank.invoices.size, bills);
    for (const [id, v] of Object.entries(second)) t.eq(`вписане на місці: ${id}`, await val(page, id), v);
    await page.shotBoth('попередній оплачено');
    const next = await giftToBank(s);
    t.eq('друге натискання: нова купівля', next.amount, 205000);
    t.ok('з новим номером', next.reference !== first.reference);
    await page.click('Оплатити');
    await page.waitUrl('/thanks?num=' + next.reference);
    await page.waitText('Оплату отримано');
    await code(next);
    t.eq('замовлень два', (await db.list('orders')).length, 2);

    /* --- перший ще обробляється --- */
    await page.open('/gift');
    await fillGift(s, { kind: 'online', amount: 700, toName: 'Марта', other: true, via: 'Telegram', at: '@marta_k' });
    const third = await giftToBank(s);
    await page.back();
    await page.waitUrl('/gift');
    await page.waitText('Оплатити 750');
    bank.knobs.settle = 25_000;
    const paying = bank.pay(third.invoiceId);
    await page.fill('#giftToName', 'Соломія');
    await page.fill('#giftAmount', '900');
    await page.waitText('Оплатити 950');
    await page.clickOn(PAY);
    await page.waitText(`(№${third.reference}) уже оплачено або оплата ще обробляється`);
    t.ok('без «за цей сертифікат»', !(await page.has('За цей сертифікат')));
    t.eq('вписане на місці', await val(page, 'giftToName'), 'Соломія');
    t.eq('і тепер купити можна', (await giftToBank(s)).amount, 95000);
    bank.knobs.settle = 0;
    await paying;

    /* --- /thanks першого не стирає другого --- */
    await page.open('/gift');
    await page.waitText('Оплатити 950');
    const fourth = await giftToBank(s);
    await page.back();
    await page.waitUrl('/gift');
    await page.fill('#giftToName', 'Дарина');
    await page.fill('#giftAmount', '1200');
    await page.waitText('Оплатити 1 250');
    await bank.pay(fourth.invoiceId);
    await code(fourth);
    await page.open('/thanks?num=' + fourth.reference);
    await page.waitText('Робимо його вручну');
    await page.open('/gift');
    await page.waitText('Оплатити 1 250');
    t.eq('подяка першого другого не стерла', await val(page, 'giftToName'), 'Дарина');

    /* --- повернув форму, як була: другого рахунку за той самий немає --- */
    const fifthBill = await giftToBank(s);
    await page.back();
    await page.waitUrl('/gift');
    await page.waitText('Оплатити 1 250');
    await sleep(1500);
    await bank.pay(fifthBill.invoiceId);
    await code(fifthBill);
    await page.fill('#giftToName', 'Дарія');
    await page.clickOn(PAY);
    await page.waitText(`(№${fifthBill.reference}) уже оплачено`);
    const count = bank.invoices.size;
    await page.fill('#giftToName', 'Дарина');
    await page.clickOn(PAY);
    await page.waitUrl('/thanks?num=' + fifthBill.reference);
    t.eq('та сама форма — подяка, без нового рахунку', bank.invoices.size, count);

    /* --- база мовчить: і замовлення, і відстеження доходять потім --- */
    await page.eval('sessionStorage.clear()');
    await page.open('/gift');
    await fillGift(s, { amount: 1000, toName: 'Олена', buyer: BUYER, shipNow: false });
    await page.waitText('94 грн');
    await page.mute(db.host);
    await page.clickOn(PAY);
    await page.waitUrl(bank.url, 40_000);
    const fifth = bank.invoice((await page.url()).split('/').pop());
    await page.mute(db.host, false);
    await page.click('Оплатити');
    await page.waitUrl('/thanks');
    await t.until('замовлення дійшло', async () => (await db.find('orders', 'num', fifth.reference)).length === 1, 40_000);
    await t.until('і відстеження теж', async () => (await db.find('tracking', 'num', fifth.reference)).length === 1, 15_000);
  }
};
