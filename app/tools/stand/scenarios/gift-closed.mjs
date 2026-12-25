import { press, ready, sleep } from '../gift-steps.mjs';
import { boss, office } from '../office.mjs';
import { until } from '../procs.mjs';
import { BUYER, cert, fillGift, flat, giftToBank } from './steps.mjs';

/* Сертифікат закрили — повернули за нього гроші або заблокували руками, —
   а замовлення, за яке ним платили, ще в магазині. Само воно підтвердитись
   не має. А от коли повернули лише решту, гроші за товар є, і тривога
   навчила б менеджера не читати тривог. */
export default {
  title: 'сертифікат закрито, а ним уже платили',
  size: 'phone',
  limit: 600_000,
  async run(s, t) {
    const { page, bank, db } = s;
    await office(s);
    const a = await boss(s);
    const status = async (num) => (await db.find('orders', 'num', num))[0]?.status;
    const spendOf = async (code, num) => (await cert(s, code)).spends.find((x) => x.orderNum === num);
    const net = async (code, num) => { const x = await spendOf(code, num); return x.state === 'spent' ? x.amount - x.returned : 0; };
    const told = (num, ...parts) => s.telegram.find((m) => [num, ...parts].every((p) => flat(m.text).includes(p)));

    const buy = async (amount) => {
      await page.open('/gift');
      await page.eval('localStorage.clear(); sessionStorage.clear()');
      await page.open('/gift');
      await fillGift(s, { kind: 'online', toName: 'Марко', buyer: BUYER, amount, via: 'Пошта' });
      const { reference } = await giftToBank(s);
      await page.click('Оплатити');
      await page.waitUrl('/thanks', 20_000);
      return { g: reference, code: await until('код', async () => (await cert(s, reference))?.code, { timeout: 20_000 }) };
    };
    /** Покупець дійшов до банку, а як сертифіката досить — до подяки. */
    const order = async (code) => {
      await ready(s, { code });
      await press(page);
      const url = await until('банк чи подяка', async () => {
        const u = await page.url();
        return (u.startsWith(bank.url) || u.includes('/thanks')) && u;
      }, { timeout: 40_000 });
      const num = url.includes('/thanks') ? new URL(url).searchParams.get('num') : bank.invoice(url.split('/').pop()).reference;
      await until('замовлення в базі', () => status(num), { timeout: 20_000 });
      return num;
    };
    const payRest = async (code, num) => {
      await page.click('Оплатити');
      await until('доплата прийшла', async () => (await spendOf(code, num)).state === 'spent', { timeout: 20_000 });
    };
    /** Адмінка дивиться на замовлення: чи не підтвердить вона його сама. */
    const watch = async (num) => {
      await a.card(num);
      await sleep(4000);
      return status(num);
    };
    /** Історії незалежні: одна впала — решту однаково видно. */
    const story = async (name, run) => {
      try { await run(); } catch (e) { t.ok(name + ': ' + e.message, false); }
    };

    /* --- 1. Гроші повернули, поки покупець на сторінці банку --- */
    await story('гроші повернули', async () => {
      const { g, code } = await buy(550);
      const num = await order(code);
      await a.card(g);
      await a.click('Повернути кошти');
      let q = await a.answer('Повернути', { input: '', shot: 'повернути-кошти' });
      t.ok('«Повернути кошти»: відкладене названо відкладеним, із номером', !q.includes('отримав товаром') && q.includes('відкладено') && q.includes('№' + num) && q.includes('«Звільнити відкладене»'), q);
      await t.until('сертифікат закрито', async () => (await cert(s, g)).state === 'blocked');
      await t.until('Telegram про повернення називає замовлення', () => told(g, 'ПОВЕРНЕНО', '№' + num)).catch((e) => t.ok(e.message, false));
      await payRest(code, num);
      t.eq('гроші повернули: саме не підтверджується', await watch(num), 'new');
      t.ok('у картці — тривога із сумами', /повернуто покупцеві/.test(await a.alarm()) && (await a.alarm()).includes(code), await a.alarm());
      await a.shot('картка-з-тривогою');
      await a.status('cancelled');
      q = await a.answer('Повернути 550 грн');
      t.ok('скасування, як і досі, пропонує повернути на сертифікат', q.includes('на сертифікат ' + code), q);
      await t.until('скасовано', async () => (await status(num)) === 'cancelled');
      await t.until('550 грн повернуто на сертифікат', async () => (await net(code, num)) === 0);
      await sleep(3000);
      q = await a.whole();
      t.ok('скасоване: «До сплати» немає, про картку нагадано', !/До сплати/.test(q) && /карткою ще в магазині/.test(q), q);
      t.eq('тривоги вже немає', await a.alarm(), '');
      await a.shot('скасовано');
    });

    /* --- 2. Заблокували руками: код побачив чужий --- */
    await story('заблокували руками', async () => {
      const { g, code } = await buy(550);
      const num = await order(code);
      await a.certs(code);
      await a.press(code, 'Заблокувати');
      const q = await a.answer('Заблокувати', { input: 'код побачив хтось інший', shot: 'заблокувати' });
      t.ok('«Заблокувати»: названо відкладене, номер і пораду', q.includes('550') && q.includes('№' + num) && q.includes('«Звільнити»'), q);
      await t.until('заблоковано', async () => (await cert(s, g)).state === 'blocked');
      await payRest(code, num);
      t.eq('заблокували руками: саме не підтверджується', await watch(num), 'new');
      t.ok('у картці — причина', (await a.alarm()).includes('код побачив хтось інший'), await a.alarm());
      await a.certs(code);
      await a.press(code, 'Розблокувати');
      await a.answer(`Розблокувати ${(await cert(s, g)).left} грн`);
      await t.until('розблоковано', async () => (await cert(s, g)).state === 'active');
      await a.card(num);
      await t.until('розблокували — замовлення підтвердилось саме', async () => (await status(num)) === 'confirmed').catch((e) => t.ok(e.message, false));
      t.eq('і тривоги немає', await a.alarm(), '');
    });

    /* --- 3. Закрите сертифікатом повністю; гроші повернули з кабінету банку --- */
    await story('повернули з кабінету банку', async () => {
      await a.open('/');
      const { g, code } = await buy(2000);
      const num = await order(code);
      await until('списано', async () => (await spendOf(code, num)).state === 'spent', { timeout: 20_000 });
      bank.refund(bank.byOrder(g)[0].invoiceId);
      await until('закрито', async () => (await cert(s, g)).state === 'blocked', { timeout: 20_000 });
      await t.until('Telegram називає замовлення, яке спинити', () => told(g, 'ПОВЕРНЕНО', 'Ним платили: №' + num)).catch((e) => t.ok(e.message, false));
      t.eq('повернули з кабінету банку: саме не підтверджується', await watch(num), 'new');
      await a.open('/admin/orders');
      await sleep(4000);
      await a.shotBoth('черга');
      await a.card(num);
      await a.status('confirmed');
      await t.until('руками підтвердити можна', async () => (await status(num)) === 'confirmed').catch((e) => t.ok(e.message, false));
      await sleep(2000);
      t.ok('і тривога лишилась', /повернуто покупцеві/.test(await a.alarm()), await a.alarm());
    });

    /* --- 4. Чесно заплатили, а решту повернули --- */
    await story('решту повернули', async () => {
      await a.open('/');
      const { g, code } = await buy(2000);
      const num = await order(code);
      await until('списано', async () => (await spendOf(code, num)).state === 'spent', { timeout: 20_000 });
      bank.refund(bank.byOrder(g)[0].invoiceId, (2000 - (await net(code, num))) * 100);
      // про частину банк листа не шле — її приносить виписка
      await s.worker.admin({ type: 'pay-map' });
      await until('закрито', async () => (await cert(s, g)).state === 'blocked', { timeout: 20_000 });
      t.eq('решту повернули: підтверджується саме', await watch(num), 'confirmed');
      t.eq('і тривоги немає: гроші за товар у магазині', await a.alarm(), '');
      await a.shot('решту-повернули');

      /* А тепер повернули й решту грошей: замовлення вже «Підтверджено»,
         і небезпека триває до самої відправки. */
      bank.refund(bank.byOrder(g)[0].invoiceId);
      await s.worker.admin({ type: 'pay-map' });
      await a.card(num);
      await t.until('уже підтверджене теж дістає тривогу', async () => /повернуто покупцеві/.test(await a.alarm())).catch((e) => t.ok(e.message, false));
      await a.status('shipped');
      const q = await a.answer('Скасувати', { shot: 'відправити-під-питанням' });
      t.ok('«Відправлено» перепитує', q.includes('під питанням') && q.includes(code), q);
      t.eq('відмовились — статус той самий', await status(num), 'confirmed');
    });
  }
};
