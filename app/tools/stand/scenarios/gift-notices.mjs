import { press, ready, sleep, spoil } from '../gift-steps.mjs';
import { NP_PRICE } from '../carriers.mjs';
import { buyCard, enterCode, flat, settled } from './steps.mjs';

/* Повідомлення біля кнопки не переживає того, про що воно; «Надсилаємо…»
   видно на екрані телефона; фокус після відмови й хрестика не губиться. */
export default {
  title: 'застаріле повідомлення, екран «Надсилаємо…», фокус із клавіатури',
  size: 'phone',
  limit: 300_000,
  async run(s, t) {
    const { page, bank } = s;
    const price = s.product.price;
    const near = () => page.eval(`[...document.querySelectorAll('.checkout-form [role=alert]')].map((e) => e.innerText).join(' / ')`).then(flat);
    const focus = () => page.eval(`(() => { const e = document.activeElement; return e.matches('.btn--order') ? 'кнопка' : e.matches('.promo input') ? 'код' : e.tagName; })()`);
    const live = () => page.eval(`[...document.querySelectorAll('[role=status]')].map((e) => e.textContent).join(' / ')`).then(flat);
    const fresh = () => page.eval('localStorage.clear(); sessionStorage.clear()');
    const less = (code, want) => s.worker.admin({ type: 'gift-set', op: 'apply', orderNum: 'R-261224-00001', code, want });

    /* --- сума в повідомленні --- */
    let code = await buyCard(s, price - 220);
    await ready(s, { code });
    await less(code, 400);
    await press(page);
    await page.waitText('Сума змінилась');
    const due = (await settled(s, { shipNow: false })).due;
    t.ok('відмова: сума в повідомленні — з екрана', (await near()).includes(`${due} грн`), await near());
    t.eq('після відмови фокус на кнопці', await focus(), 'кнопка');
    await page.shotBoth('сума змінилась');
    await page.click('Оплачу разом із замовленням');
    const now = await settled(s, { shipNow: true });
    t.eq('перемкнули доставку: до сплати більше', now.due, due + NP_PRICE);
    t.ok('перемкнули доставку: старої суми біля кнопки немає', !(await near()).includes(`${due} грн`), await near());
    await press(page);
    await page.waitUrl(bank.url);
    t.eq('у банку сума з підсумку', bank.invoice((await page.url()).split('/').pop()).amount, now.due * 100);
    await page.open('/');
    await fresh();

    /* --- вписаний код і хрестик --- */
    code = await buyCard(s, price * 3);
    await ready(s);
    await page.fill('.promo input', code);
    await press(page);
    await page.waitText('Код застосовано');
    t.eq('код спитала кнопка: фокус на ній', await focus(), 'кнопка');
    await page.shotBoth('код застосовано кнопкою');
    await page.eval(`document.querySelector('.promo__remove').focus()`);
    await page.enter();
    await sleep(500);
    t.eq('✕: повідомлення «код застосовано» зникло', await near(), '');
    t.eq('✕ з клавіатури: фокус у полі коду', await focus(), 'код');
    t.ok('✕: зняття й суму озвучено', (await live()).includes(`Сертифікат знято. Разом ${price} грн`), await live());
    await enterCode(s, code);
    await page.waitText('Підтвердити замовлення');
    await sleep(500);
    await page.clickOn('.promo__remove');
    await sleep(500);
    t.ok('✕ дотиком: поле клавіатури не відкриває', (await focus()) !== 'код', await focus());

    /* --- відмова вписаного коду: раз біля кнопки, раз видно під полем --- */
    await page.fill('.promo input', 'RG-22222-22222');
    await press(page);
    await page.waitGone('Перевіряємо').catch(() => {});
    await sleep(700);
    const no = await near();
    t.ok('хибний код: відмова біля кнопки', !!no, no);
    t.ok('хибний код: під полем її видно, але вдруге не озвучено', flat(await page.text('.cosec .promo__hint')) === no && !(await live()).includes(no), await live());
    t.eq('хибний код: фокус на кнопці', await focus(), 'кнопка');
    await page.shotBoth('хибний код');
    await page.fill('.promo input', 'RG-22222-2222');
    await sleep(200);
    t.eq('код правлять: старої відмови біля кнопки немає', await near(), '');

    /* --- «Надсилаємо…» на телефоні --- */
    const look = () => page.eval(`(() => {
      const p = document.querySelector('.checkout-leaving'), r = document.createRange();
      if (!p) return '';
      r.selectNodeContents(p);
      const b = r.getBoundingClientRect(), at = document.elementFromPoint((b.left + b.right) / 2, (b.top + b.bottom) / 2);
      const f = document.querySelector('footer').getBoundingClientRect();
      return JSON.stringify({ seen: at === p, footer: Math.round(Math.max(0, innerHeight - f.top)), scroll: Math.round(scrollY) });
    })()`);
    await fresh();
    await ready(s, { code });
    await spoil(page, 'gift-take', 'hang');
    await press(page);
    await t.until('форми вже немає', look);
    await sleep(300);
    for (const [w, h] of [[375, 553], [390, 664], [412, 785], [390, 844]]) {
      await page.width(w, h);
      await sleep(200);
      const v = JSON.parse((await look()) || '{}');
      t.ok(`${w}×${h}: «Надсилаємо…» на екрані, підвалу немає`, v.seen && v.footer === 0, JSON.stringify(v));
      await page.shot(`надсилаємо ${w}x${h}`);
    }
    await page.width(390, 844);
    await page.waitUrl('/thanks', 40_000);
    await sleep(1200);
    t.eq('/thanks згори', await page.eval('Math.round(scrollY)'), 0);

    /* --- «назад» із банку --- */
    await fresh();
    await ready(s);
    await press(page);
    await page.waitUrl(bank.url);
    await page.back();
    await page.waitUrl('/checkout');
    await sleep(2500);
    const back = JSON.parse(await page.eval(`JSON.stringify({ scroll: Math.round(scrollY), text: document.querySelector('main').innerText.slice(0, 200), left: !!document.querySelector('.checkout-leaving') })`));
    t.ok('назад із банку: згори, і не «Надсилаємо…»', back.scroll === 0 && !back.left && !!back.text.trim(), JSON.stringify(back));
    await page.shotBoth('назад із банку');
  }
};
