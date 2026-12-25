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
/** Що оголосить читач екрана у формі: кожна поява чи зміна тексту в
 *  живій області, а не лише те, що видно наприкінці. */
const listen = (page) => page.eval(`(() => {
  const was = new Map(), heard = window.__heard = [];
  const look = (first) => {
    for (const e of document.querySelectorAll('.gift-form [role=alert], .gift-form [role=status]')) {
      const text = e.innerText.trim();
      if (!first && text && was.get(e) !== text) heard.push(text);
      was.set(e, text);
    }
  };
  look(true);
  new MutationObserver(() => look()).observe(document.querySelector('.gift-form'), { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['role'] });
})()`);
const heard = async (page) => JSON.parse(await page.eval('JSON.stringify(window.__heard)'));
const enter = (page) => page.eval(`(() => { const e = document.querySelector('${PAY}'); e.focus(); e.click(); })()`);

export default {
  title: '/gift з клавіатури: помилки без хору оголошень, після відмови фокус на кнопці',
  size: 'phone',
  async run(s, t) {
    const { page, db } = s;
    await page.open('/gift');
    for (let i = 0; i < 100 && !(await page.eval(ALIVE)); i++) await sleep(100);
    await listen(page);
    await enter(page);
    await sleep(500);
    const first = await at(page);
    t.eq('порожня форма: фокус на сумі', first.id, 'giftAmount');
    t.ok('помилка читається разом із полем', first.bad === 'true' && first.says.length > 5, JSON.stringify(first));
    t.eq('порожня форма: поля мовчать', (await heard(page)).join(' | '), '');

    // «300» — і далі: фокус уже в іншому полі, скаже лише оголошення
    await page.open('/gift');
    await listen(page);
    await page.fill('#giftAmount', '300');
    await page.eval("document.querySelector('#giftToName').focus()");
    await sleep(500);
    const low = await heard(page);
    t.ok('«300» і вихід із поля: рівно одне оголошення', low.length === 1 && low[0].includes('550'), JSON.stringify(low));
    await enter(page);
    await sleep(500);
    const more = (await heard(page)).slice(low.length);
    t.eq('далі кнопка: поля мовчать', more.join(' | '), '');
    t.eq('і фокус знову на сумі', (await at(page)).id, 'giftAmount');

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
    t.eq('замовлення немає', (await db.list('orders')).map((o) => `${o.num} ${o.customer?.name}`).join(), '');
    // Enter одразу повторює — і веде в банк
    await page.eval('document.activeElement.click()');
    await page.waitUrl(s.bank.url, 30_000);
    t.ok('повтор з клавіатури веде в банк', true);
  }
};
