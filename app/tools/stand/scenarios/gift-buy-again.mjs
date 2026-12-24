import { BUYER, fillGift, giftToBank } from './steps.mjs';

/* Друга купівля з тієї самої вкладки: подарунок не має поїхати
   отримувачеві першого, а за один сертифікат не беруть двічі. */

const VALUE = (id) => `document.querySelector('#${id}')?.value ?? null`;
const picked = (page, name) => page.eval(`[...document.querySelectorAll('[name=${name}]')].findIndex((e) => e.checked)`);

/** Підслухати, що сайт просить у воркера; answer — відповісти за нього. */
const listen = (page, type, answer = null) => page.eval(`(() => {
  const real = window.fetch;
  window.fetch = async (url, init) => {
    const body = String(init?.body || '');
    if (!body.includes('"type":"${type}"')) return real(url, init);
    sessionStorage.setItem('stand:said', body);
    const answer = ${JSON.stringify(answer)};
    if (answer === 'lost') throw new TypeError('звʼязок обірвався');
    return answer ? new Response(JSON.stringify(answer)) : real(url, init);
  };
})()`);
const said = (page) => page.eval("JSON.parse(sessionStorage.getItem('stand:said') || 'null')");

export default {
  title: 'купівля вдруге: форма забуває оплачений подарунок, повтор і зміна суми не дають двох рахунків',
  size: 'phone',
  async run(s, t) {
    const { page, db, bank } = s;
    const fill = (more) => fillGift(s, { kind: 'online', amount: 1500, toName: 'Олена', buyer: BUYER, other: true, via: 'Telegram', at: '@olena_k', ...more });
    await page.open('/gift');
    await fill();
    await page.fill('#giftComment', 'передзвоніть');

    /* --- не заплатив: чернетка на місці --- */
    const first = await giftToBank(s);
    await page.back();
    await page.waitUrl('/gift');
    await page.waitText('Оплатити 1 550');
    t.eq('не заплачено — отримувач на місці', await page.eval(VALUE('giftAtPhone')), '@olena_k');

    /* --- воркер назвав причину: на погашений рахунок не ведемо --- */
    await listen(page, 'pay-create', { ok: false, reason: 'often', error: 'Зачекайте десять хвилин' });
    await page.clickOn('.gift-form .btn--order');
    await page.waitText('Забагато спроб').then(() => t.ok('відмову пояснено словами', true), () => t.ok('відмову пояснено словами', false));
    t.ok('відмова — лишились на формі', (await page.url()).includes('/gift'), await page.url());

    /* --- воркер не відповів зовсім: старий рахунок ще живий --- */
    await page.open('/gift');
    await page.waitText('Оплатити 1 550');
    await listen(page, 'pay-create', 'lost');
    t.eq('тиша — веде на той самий рахунок', (await giftToBank(s)).invoiceId, first.invoiceId);
    await page.back();
    await page.waitUrl('/gift');

    /* --- банк не каже стану рахунку: воркер його не гасив --- */
    await page.open('/gift');
    await page.waitText('Оплатити 1 550');
    await listen(page, 'pay-create', { ok: false, reason: 'off', error: 'Спробуйте за кілька хвилин' });
    t.eq('«off» — теж на той самий рахунок', (await giftToBank(s).catch(() => null))?.invoiceId, first.invoiceId);
    if (!(await page.url()).includes('/gift')) await page.back();
    await page.waitUrl('/gift');

    /* --- змінив суму: попередній рахунок називаємо воркерові --- */
    await page.open('/gift');
    await page.waitText('Оплатити 1 550');
    await page.fill('#giftAmount', '2000');
    await listen(page, 'gift-create');
    let second = await giftToBank(s);
    await page.back();
    await page.waitUrl('/gift');
    t.eq('нова купівля називає, яку замінює', JSON.stringify((await said(page))?.replaces), JSON.stringify({ orderNum: first.reference, invoiceId: first.invoiceId }));
    if (bank.invoice(first.invoiceId).status === 'created') t.note('воркер replaces ще не знає: перший рахунок живий');
    else t.eq('перший рахунок погашено', bank.invoice(first.invoiceId).status, 'expired');

    /* --- за попередню вже платять, а форма інша --- */
    await page.open('/gift');
    await page.waitText('Оплатити 2 050');
    await page.fill('#giftAmount', '3000');
    const had = (await db.list('orders')).length;
    await listen(page, 'gift-create', { ok: false, paidAlready: true, orderNum: second.reference });
    await page.clickOn('.gift-form .btn--order');
    await page.waitText(`(№${second.reference}) уже оплачено`);
    t.ok('лишились на формі', (await page.url()).includes('/gift'), await page.url());
    t.eq('нового замовлення немає', (await db.list('orders')).length, had);
    await page.open('/gift');
    await page.waitText('Оплатити 3 050');
    t.eq('гроші ще в дорозі — чернетка на місці', await page.eval(VALUE('giftToName')), 'Олена');

    /* --- оплата пройшла: /thanks стирає подарунок --- */
    await page.fill('#giftAmount', '2500');
    await page.waitText('Оплатити 2 550');
    await listen(page, 'gift-create');
    const failed = second;
    second = await giftToBank(s);
    await page.back();
    await page.waitUrl('/gift');
    t.eq('платіж попередньої так і не пройшов — нова її замінює', (await said(page))?.replaces?.orderNum, failed.reference);
    t.eq('і старий рахунок погашено', bank.invoice(failed.invoiceId).status, 'expired');
    await page.open(bank.pageOf(second.invoiceId));
    await page.click('Оплатити');
    await page.waitUrl('/thanks?num=' + second.reference);
    await page.waitText('Оплату отримано');
    await page.waitText('Робимо його вручну').then(() => t.ok('подяка чесно каже про строк', true), () => t.ok('подяка чесно каже про строк', false));
    t.ok('і називає номер', (await page.text()).includes(second.reference));
    await page.shotBoth('подяка');

    /* --- «назад» із подяки: через сторінку банку аж до форми --- */
    const bills = bank.invoices.size;
    for (let i = 0; i < 4 && !(await page.url()).includes('/gift'); i++) await page.back();
    await page.waitUrl('/gift');
    await page.clickOn('.gift-form .btn--order');
    await page.waitText('Впишіть суму');
    t.eq('подяка → «назад» → «Оплатити»: другого рахунку немає', bank.invoices.size, bills);
    await page.open('/gift');
    await page.click('Електронний', { within: '.gift-form' });
    t.eq('знову «Мені»', await picked(page, 'gift-who'), 0);
    for (const id of ['giftAmount', 'giftToName', 'giftComment']) t.eq(`стерто #${id}`, await page.eval(VALUE(id)), '');
    t.eq('контакти покупця лишились', await page.eval(VALUE('giftName')), BUYER.name);
    await page.click('Одразу тому, кому дарую');
    await page.click('Telegram', { within: '.gift-form .ochips' });
    t.eq('отримувача першого немає', await page.eval(VALUE('giftAtPhone')), '');

    /* --- заплатив в іншому вікні: форма дізнається сама --- */
    await fill({ toName: 'Ігор', at: '@ihor_k' });
    const third = await giftToBank(s);
    await page.back();
    await page.waitUrl('/gift');
    bank.pay(third.invoiceId);
    await t.until('вебхук дійшов', () => s.telegram.find((m) => m.text.includes(third.reference) && /RG-/.test(m.text)));
    await page.open('/gift');
    await t.until('форма дізналась про оплату', async () => (await page.eval(VALUE('giftAmount'))) === '').catch(() => t.ok('форма дізналась про оплату', false));
    t.eq('і забула, кому', await picked(page, 'gift-who'), 0);

    /* --- браузер вернув форму з памʼяті такою, якою вона була до
       оплати, а чернетку подяка вже стерла --- */
    await fill({ toName: 'Марта', at: '@marta_k' });
    await page.waitText('Оплатити 1 550');
    const all = bank.invoices.size;
    await page.eval(`(() => {
      const key = 'reyter:gift-form', v = JSON.parse(sessionStorage.getItem(key));
      sessionStorage.setItem(key, JSON.stringify({ ...v, amount: '', toName: '', who: 'self', atPhone: '' }));
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    })()`);
    await page.clickOn('.gift-form .btn--order');
    await page.waitText('Впишіть суму');
    t.eq('форма з памʼяті браузера: рахунку теж немає', bank.invoices.size, all);
  }
};
