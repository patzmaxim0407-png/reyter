import { BUYER, fillGift } from './steps.mjs';
import { sleep, spoil } from '../gift-steps.mjs';

/** Сторінка ожила: до того кнопка нічого не робить. */
const ALIVE = "Object.keys(document.querySelector('#giftAmount') || {}).some((k) => k.startsWith('__reactFiber'))";
const PAY = '.gift-form .btn--order';
/** Де фокус і що разом із полем прочитає читач екрана. */
const at = (page) => page.eval(`(() => {
  const e = document.activeElement;
  const says = (e.getAttribute('aria-describedby') || '').split(' ').filter(Boolean).map((x) => document.getElementById(x)?.innerText || '?').join(' ');
  return JSON.stringify({ id: e.id || e.tagName, pay: e.matches('${PAY}'), says, bad: e.getAttribute('aria-invalid') });
})()`).then(JSON.parse);
const enter = (page) => page.eval(`(() => { const e = document.querySelector('${PAY}'); e.focus(); e.click(); })()`);

export default {
  title: '/gift з клавіатури: помилки без хору оголошень, після відмови фокус на кнопці',
  size: 'phone',
  async run(s, t) {
    const { page, db } = s;
    await page.open('/gift');
    for (let i = 0; i < 100 && !(await page.eval(ALIVE)); i++) await sleep(100);
    await enter(page);
    await sleep(500);
    const first = await at(page);
    t.eq('порожня форма: фокус на сумі', first.id, 'giftAmount');
    t.ok('помилка читається разом із полем', first.bad === 'true' && first.says.length > 5, JSON.stringify(first));
    t.eq('оголошень немає', await page.eval("document.querySelectorAll('.gift-form [role=alert]').length"), 0);

    await fillGift(s, { amount: 1000, toName: 'Олена', buyer: BUYER, shipNow: false, address: false });
    await enter(page);
    await sleep(500);
    const city = await at(page);
    t.eq('без міста: фокус на місті', city.id, 'giftCity');
    t.ok('і чути чому', city.bad === 'true' && /міст/i.test(city.says), JSON.stringify(city));

    await page.pick('#giftCity', 'Льв', 'Львів');
    await enter(page);
    await sleep(500);
    const branch = await at(page);
    t.eq('без відділення: фокус на ньому', branch.id, 'giftBranch');
    t.ok('і чути чому саме', branch.bad === 'true' && /відділен/i.test(branch.says), JSON.stringify(branch));
    await page.pick('#giftBranch', '', 'Відділення №1');
    await page.waitText('94');

    await spoil(page, 'gift-create', 'cut', 1);
    await enter(page);
    await page.waitText('Не вдалося почати оплату');
    await sleep(500);
    const after = await at(page);
    t.ok('після відмови фокус на «Оплатити»', after.pay, JSON.stringify(after));
    t.eq('відмову оголошено раз', await page.eval("document.querySelectorAll('.gift-form [role=alert]').length"), 1);
    t.eq('замовлення немає', (await db.list('orders')).length, 0);
    // Enter одразу повторює — і веде в банк
    await page.eval('document.activeElement.click()');
    await page.waitUrl(s.bank.url, 30_000);
    t.ok('повтор з клавіатури веде в банк', true);
  }
};
