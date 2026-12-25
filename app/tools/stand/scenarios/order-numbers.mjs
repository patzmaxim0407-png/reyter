import { NP_PRICE } from '../carriers.mjs';
import { press, ready, sleep, spoil } from '../gift-steps.mjs';
import { boss, office } from '../office.mjs';
import { until } from '../procs.mjs';
import { says } from './steps.mjs';

/* Номер складає браузер, і банк, реєстр, адмінка та відстеження звіряють
   гроші саме за ним. Тут у двох покупців випадкові числа збігаються в
   перших трьох знаках: досить, щоб колишній номер із трьома цифрами вийшов
   однаковий, і замало для нинішнього. */
const PLAIN = /^R-\d{6}-\d{8}$/;
const near = (page, n) => page.eval(`{ let i = 0; Math.random = () => ${n} + ++i * 1e-12; }`);

export default {
  title: 'двоє покупців за день: номери різні, і гроші не плутаються',
  size: 'phone',
  limit: 400_000,
  async run(s, t) {
    const { db, bank, product } = s;
    // четвертий платить і за доставку: його суму не сплутати з рештою
    const sum = product.price + NP_PRICE;
    await office(s);
    const paidBy = (num) => s.worker.ask({ type: 'pay-paid', orderNum: num });
    /** Нова людина оформлює замовлення й тисне «Онлайн оплата». */
    const buy = async (who, n, { shipNow = false, prep = async () => {} } = {}) => {
      const page = await s.person(who, 'phone');
      const buyer = { name: who, phone: '+38067' + String(Math.round(n * 1e7)).padStart(7, '0'), email: 'buyer' + Math.round(n * 1e7) + '@example.com' };
      await ready(s, { page, shipNow, buyer });
      await near(page, n);
      await prep(page);
      await press(page);
      const order = await until(who + ': замовлення в базі', async () => (await db.list('orders')).find((o) => o.customer?.name === who), { timeout: 20_000 });
      const atBank = await page.waitUrl(bank.url, 12_000).then(() => true, () => false);
      return { page, buyer, order, num: order.num, atBank };
    };

    /** Номер став довший — найвужчий екран він розпирати не має. */
    const narrow = async (page, name) => {
      await page.width(320);
      await sleep(300);
      const wide = await page.eval(`(() => {
        const out = [...document.querySelectorAll('main *')].filter((e) => e.children.length === 0 && /R-\\d{6}/.test(e.textContent) && (e.getBoundingClientRect().right > innerWidth + 1 || e.scrollWidth > e.clientWidth + 1 && e.clientWidth));
        return document.documentElement.scrollWidth > innerWidth ? 'сторінка ' + document.documentElement.scrollWidth : out.map((e) => e.className + ' ' + e.textContent).join(' | ');
      })()`);
      t.eq(`${name}, 320 px: номер уміщається`, wide, '');
      await page.shot(name + ', 320');
      await page.size('phone');
    };

    /* --- перша заплатила, друга оформлює після неї --- */
    const a = await buy('Анна Перша', 0.1234001);
    t.ok('номер — дата й вісім цифр', PLAIN.test(a.num), a.num);
    await a.page.click('Оплатити');
    await a.page.waitText('Оплату отримано');

    const b = await buy('Богдан Другий', 0.1234999);
    t.ok('номери різні', a.num !== b.num, `${a.num} і ${b.num}`);
    t.ok('другого повели в банк', b.atBank, await b.page.url());
    t.eq('до оплати його замовлення не «оплачене»', (await paidBy(b.num)).paid, false);
    if (!b.atBank) t.note('що він бачить: ' + (await b.page.text('.paybox').catch(() => '')).replace(/\s+/g, ' ').slice(0, 160));
    await b.page.shot('другий після «оплатити»');

    /* --- двоє водночас у банку, платить лише один --- */
    const c = await buy('Віра Третя', 0.5678001);
    const d = await buy('Гліб Четвертий', 0.5678999, { shipNow: true });
    t.ok('номери тих, хто в банку водночас, різні', c.num !== d.num, `${c.num} і ${d.num}`);
    await d.page.click('Оплатити');
    await d.page.waitText('Оплату отримано');
    await narrow(d.page, 'подяка');
    t.eq('хто не платив, той не «оплачений»', (await paidBy(c.num)).paid, false);
    const got = await paidBy(d.num);
    t.eq('за четвертим — рівно його гроші', [got.paid, got.amount].join(), 'true,' + sum);
    await t.until('Telegram: оплачено — з його номером', () => s.telegram.find((m) => says(m, `ОПЛАЧЕНО ${sum} грн`, d.num)));

    /* --- покупець вписує номер руками --- */
    await d.page.open('/track');
    await d.page.fill('#trkNum', ' ' + d.num.toLowerCase() + ' ');
    await d.page.fill('#trkPhone', '0' + d.buyer.phone.slice(4));
    await d.page.clickOn('form.form-grid button');
    await d.page.waitText('№' + d.num);
    t.ok('відстеження знайшло за номером і телефоном', true);
    await narrow(d.page, 'відстеження');

    /* --- менеджер --- */
    const m = await boss(s);
    for (const [name, who, paid] of [['оплачене', d, true], ['неоплачене', c, false], ['друге за день', b, false]]) {
      await m.card(who.num);
      t.eq(`адмінка: ${name} — під номером одне замовлення`, await m.eval(`document.body.innerText.split('№${who.num}').length - 1`), 1);
      t.eq(`адмінка: ${name} — мітка «Оплачено»`, (await m.eval('document.body.innerText')).includes('Оплачено'), paid);
      const map = (await s.worker.admin({ type: 'pay-map' })).map[who.num];
      t.eq(`адмінка: ${name} — гроші`, map?.paid ?? 0, paid ? sum : 0);
      t.eq(`адмінка: ${name} — статус`, (await db.list('orders')).find((o) => o.customer?.name === who.buyer.name).status, paid ? 'confirmed' : 'new');
      await m.shotBoth('адмінка, ' + name);
    }

    /* --- ручне замовлення: те саме правило --- */
    await m.open('/admin/orders');
    await sleep(4000);
    await m.click('+ Нове замовлення');
    await m.waitText('Створити замовлення');
    await m.fill('#noName', 'Дзвінок');
    await m.fill('#noPhone', '+380501234567');
    await m.pick('.a-norow__product input', '', product.name);
    await sleep(400);
    await m.select('.a-norow__size select', product.sizes[0]);
    await near(m, 0.5678555);
    await m.click('Створити замовлення');
    const hand = await until('ручне замовлення', async () => (await db.list('orders')).find((o) => o.customer?.name === 'Дзвінок'), { timeout: 20_000 });
    t.ok('ручне: дата й вісім цифр, номер свій', PLAIN.test(hand.num) && ![c.num, d.num].includes(hand.num), hand.num);

    /* --- обрив: відповідь на рахунок загубилась --- */
    const e = await buy('Євген Обрив', 0.9012001, { prep: (page) => spoil(page, 'pay-create', 'lost') });
    t.eq('обрив: замовлення одне', (await db.list('orders')).filter((o) => o.customer?.name === 'Євген Обрив').length, 1);
    await e.page.waitUrl('/thanks?num=' + e.num);
    await e.page.open('/checkout');
    await e.page.waitText(`№${e.num}`);
    await e.page.click('Оплатити замовлення');
    await e.page.waitUrl(bank.url);
    const again = bank.invoice((await e.page.url()).split('/').pop());
    t.eq('обрив: доплата — під тим самим номером', again.reference, e.num);
    await e.page.back();
    await e.page.waitUrl('/checkout');
    await e.page.open('/checkout');
    await e.page.waitText(`№${e.num}`);
    await narrow(e.page, 'порожнє оформлення');
    t.eq('«назад» і F5: замовлення досі одне', (await db.list('orders')).filter((o) => o.customer?.name === 'Євген Обрив').length, 1);
    t.eq('усіх замовлень рівно шість', (await db.list('orders')).length, 6);
    t.eq('і номерів шість', new Set((await db.list('orders')).map((o) => o.num)).size, 6);
  }
};
