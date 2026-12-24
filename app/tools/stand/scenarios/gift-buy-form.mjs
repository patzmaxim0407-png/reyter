import { BUYER, fillGift, giftToBank } from './steps.mjs';

/* Те, як люди справді заповнюють: номер із Контактів, кома в сумі,
   поспіх, поки сторінка ще не ожила. */

const FRIEND = { name: 'Олена Коваль', phone: '\u202d+380 50 111 2233\u202c' };
const ALIVE = "Object.keys(document.querySelector('#giftAmount') || {}).some((k) => k.startsWith('__reactFiber'))";

export default {
  title: 'форма купівлі: номер із Контактів, сума з комою, раннє введення, база відмовила',
  size: 'phone',
  async run(s, t) {
    const { page, db } = s;
    const errs = () => page.eval("JSON.stringify([...document.querySelectorAll('.gift-err')].map((e) => e.id).filter(Boolean))");

    /* --- сума клавіша за клавішею --- */
    await page.open('/gift');
    for (const [text, want] of [['1,000', '1 000'], ['1500,00', '1 500'], ['600.00', '600']]) {
      await page.fill('#giftAmount', '');
      const got = await page.eval(`(async () => {
        const e = document.querySelector('#giftAmount'); e.focus();
        for (const ch of ${JSON.stringify(text)}) { document.execCommand('insertText', false, ch); await new Promise((r) => setTimeout(r, 30)); }
        e.blur(); await new Promise((r) => setTimeout(r, 100));
        return e.value.replace(/\\s/g, ' ');
      })()`);
      t.eq(`набрали «${text}»`, got, want);
    }

    /* --- телефони --- */
    await fillGift(s, { amount: 1000, toName: 'Олена', buyer: { ...BUYER, phone: '050-111-2' }, other: { ...FRIEND, phone: '067 111 22' } });
    await page.waitText('Оплатити 1 194');
    await page.clickOn('.gift-form .btn--order');
    await t.until('неповні номери — кожен під своїм полем', async () => (await errs()) === '["giftPhoneErr","giftReceiverPhoneErr"]').catch(async () => t.ok('неповні номери — кожен під своїм полем', false, await errs()));
    await page.shotBoth('неповні номери');
    if (!(await page.url()).includes('/gift')) await page.open('/gift');
    await page.fill('#giftPhone', '(067) 111-22-33');
    await page.fill('#giftReceiverPhone', FRIEND.phone);
    const inv = await giftToBank(s);
    const order = (await db.find('orders', 'num', inv.reference))[0];
    t.eq('у базу пішли зведені номери', [order?.customer?.phone, order?.customer?.giftBuy?.receiver?.phone].join(), '+380671112233,+380501112233');

    /* --- база відмовила: людина платить, магазин знає --- */
    await page.open('/gift');
    await page.eval('sessionStorage.clear()');
    await page.open('/gift');
    await fillGift(s, { kind: 'online', amount: 700, toName: 'Ігор', buyer: BUYER, via: 'Пошта' });
    await page.fill('#giftEmail', 'a'.repeat(110) + '@example.com');
    await page.clickOn('.gift-form .btn--order');
    await page.waitText('до 119 знаків').then(() => t.ok('задовгу пошту пояснено', true), () => t.ok('задовгу пошту пояснено', false));
    if (!(await page.url()).includes('/gift')) await page.open('/gift');
    await page.shot('задовга пошта');
    await page.fill('#giftEmail', BUYER.email);

    // послуга на мільйон у відповіді воркера — такої суми правила бази не приймають
    await page.eval(`(() => {
      const real = window.fetch;
      window.fetch = async (url, init) => {
        const res = await real(url, init);
        return String(init?.body || '').includes('"type":"gift-create"') ? new Response(JSON.stringify({ ...(await res.json()), fee: 1e6 })) : res;
      };
    })()`);
    const lost = await giftToBank(s);
    t.eq('база замовлення не прийняла', (await db.find('orders', 'num', lost.reference)).length, 0);
    await t.until('Telegram магазину все одно є', () => s.telegram.find((m) => m.text.includes(lost.reference)));
    await t.until('і лист покупцеві', () => s.mails.find((m) => JSON.stringify(m).includes(lost.reference)));
    await page.click('Оплатити');
    await page.waitUrl('/thanks?num=' + lost.reference);
    await page.waitText('Магазин уже знає про вашу купівлю');
    t.ok('на подяці видно номер', (await page.text('.order-done')).includes(lost.reference));

    /* --- поспішив: вписав, поки скрипт ще не ожив --- */
    await page.open('/');
    await page.eval('sessionStorage.clear()');
    await page.eval("setTimeout(() => location.assign('/gift'), 0)");
    let early = '';
    for (let i = 0; i < 1500 && !early; i++) {
      early = await page.eval(`(() => {
        if (location.pathname !== '/gift' || !document.querySelector('#giftComment')) return '';
        if (${ALIVE}) return 'пізно';
        document.querySelectorAll('[name=gift-kind]')[1].click();
        for (const [id, v] of [['giftAmount', '1500'], ['giftToName', 'Олена'], ['giftName', 'Тарас']]) { document.getElementById(id).focus(); document.execCommand('insertText', false, v); }
        return document.querySelector('.gift-form .btn--order').disabled ? 'вчасно' : 'вчасно, але кнопка жива';
      })()`).catch(() => '');
    }
    t.eq('устигли до скрипта, кнопка ще спить', early, 'вчасно');
    await page.ready();
    await page.waitText('Оплатити 1 550').catch(() => {});
    t.eq('вписане не зникло', await page.eval(`[...document.querySelectorAll('[name=gift-kind]')].findIndex((e) => e.checked) + '|' + ['giftAmount', 'giftToName', 'giftName'].map((id) => document.getElementById(id).value.replace(/\\s/g, ' ')).join('|')`), '1|1 500|Олена|Тарас');
  }
};
