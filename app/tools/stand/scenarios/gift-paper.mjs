import { BUYER, buyCard, buyNum, cert, flat, grn } from './steps.mjs';
import { sleep } from '../gift-steps.mjs';

/* Де стоять промокоди від першого кадру: рядок «видно, скільки згори». */
const WATCH = `{
  window.__stood = [];
  const look = () => {
    // скільки чекали список від появи вкладки
    if (document.querySelector('.wallet')) window.__from ??= performance.now();
    if (document.querySelector('.wallet-card__code') && !document.querySelector('.is-ghost')) window.__wait ??= Math.round(performance.now() - window.__from);
    const e = [...document.querySelectorAll('.mypromo')].find((x) => x.innerText.includes('OLENA10'));
    if (e && e.checkVisibility({ opacityProperty: true, visibilityProperty: true })) {
      const top = Math.round(e.getBoundingClientRect().top + scrollY - document.querySelector('.wallet').getBoundingClientRect().top - scrollY);
      if (Math.abs((window.__stood.at(-1) ?? -99) - top) > 1) window.__stood.push(top);
    }
    requestAnimationFrame(look);
  };
  look();
  const real = window.fetch;
  window.__mine = 0;
  window.fetch = (url, init) => {
    if (String(init?.body || '').includes('"gift-mine"')) window.__mine++;
    return real(url, init);
  };
}`;

export default {
  title: 'кабінет: подарунок на себе лише після запитання, промокоди не стрибають, /gift відповідає точно',
  size: 'phone',
  async run(s, t) {
    const { page, db } = s;
    const me = { email: 'olena@example.com', uid: 'uid-olena', name: 'Олена' };
    const buyer = { name: 'Олена', phone: '+380631112233', email: me.email };
    await db.set('promos/OLENA10', { active: true, type: 'percent', value: 10, scope: 'all', usageLimit: 0, usedCount: 0, startsAt: '', endsAt: '', email: me.email });
    const own = await buyCard(s, 1000, buyNum(), { toName: 'Олена', buyer });
    const gift = await buyCard(s, 1500, buyNum(), { toName: 'Андрій', buyer });
    await page.always(WATCH);
    await page.login(me);
    const still = async (name, asked) => {
      await sleep(2500);
      const [stood, mine] = JSON.parse(await page.eval('JSON.stringify([window.__stood, window.__mine])'));
      t.eq(`${name}: промокоди стоять на місці`, stood.length, 1);
      t.eq(`${name}: реєстр питали раз`, mine, asked);
      t.note(`${name}: список прийшов за ${await page.eval('window.__wait')} мс, промокоди на ${stood.join(', ')}`);
    };

    /* --- перша поява і другий захід --- */
    /* Довше за 1,5 с промокоди не ховаємо навмисно. На зайнятому
       компʼютері список буває й пізніше — тоді заходимо вперше ще раз. */
    for (let i = 0; i < 6; i++) {
      await page.eval("localStorage.removeItem('reyter:wallet')");
      await page.open('/account?tab=promos');
      await page.waitText(own);
      if ((await page.eval('window.__wait')) < 1300) break;
    }
    t.ok('перша поява: список встиг', (await page.eval('window.__wait')) < 1300);
    await still('перша поява', 1);
    await page.shotBoth('стос');
    await page.open('/account?tab=promos');
    await page.waitText(own);
    await still('другий захід', 1);
    const kept = await page.eval("localStorage.getItem('reyter:wallet')");
    t.eq('у браузері лишаємо самий вигляд', kept, 'mg');

    /* --- подарунок --- */
    await page.clickOn('.wallet-pile .is-gift button');
    await page.waitText(gift);
    const text = flat(await page.text('.wallet-card'));
    t.ok('подарунок: кому, залишок, «Застосувати» немає', text.includes('Андрій') && text.includes(grn(1500)) && !/застосувати/i.test(text), text);
    await sleep(500);
    await page.shotBoth('подарунок відкрито');
    const saved = () => page.eval("JSON.parse(localStorage.getItem('reyter:gift'))?.code ?? null");
    await page.click('Витратити на себе');
    await page.waitText('Витратити на своє замовлення?');
    t.eq('спершу запитання: код ще не чекає оформлення', await saved(), null);
    t.eq('фокус — на безпечній відповіді', await page.eval('document.activeElement?.innerText'), 'Лишити в подарунок');
    await page.shotBoth('запитання');
    await page.click('Лишити в подарунок');
    await page.waitGone('Витратити на своє замовлення?');
    t.eq('лишили в подарунок: нічого не сталось', await saved(), null);
    t.eq('фокус вернувся', await page.eval('document.activeElement?.innerText'), 'Витратити на себе');
    await page.click('Витратити на себе');
    await page.click('Так, на себе');
    await page.waitUrl('/#catalog');
    t.eq('погодились: код чекає оформлення', await saved(), gift);
    t.eq('гроші на місці', (await cert(s, gift)).left, 1500);
    await page.eval("localStorage.removeItem('reyter:gift')");

    /* --- телефон лише в хмарному профілі: підказка першою ж відповіддю --- */
    const nina = { email: 'nina@example.com', uid: 'uid-nina', name: 'Ніна' };
    await buyCard(s, 700, buyNum(), { toName: 'Ніна', buyer: { name: 'Ніна', phone: '+380501234567', email: 'insha@example.com' } });
    await db.set('users/uid-nina', { phone: '+380501234567', email: nina.email });
    await db.set('promos/OLENA10', { active: true, type: 'percent', value: 10, scope: 'all', usageLimit: 0, usedCount: 0, startsAt: '', endsAt: '', email: nina.email });
    await page.eval('localStorage.clear()');
    await page.login(nina);
    await page.open('/account?tab=promos');
    await page.waitText('На ваш номер є подарунковий сертифікат');
    await still('підказка за номером', 1);
    t.ok('ні суми', !(await page.has(grn(700))));
    await page.shotBoth('підказка за номером');

    /* --- /gift: що не так із кодом --- */
    await page.open('/gift');
    const check = async (value, want) => {
      await page.fill('#giftCode', value);
      await page.click('Перевірити');
      await page.waitText(want);
      t.ok(`/gift, «${value.slice(-20)}»: ${want}`, true);
    };
    await check('', 'Впишіть код сертифіката');
    await check('RG-7K2', 'набрано не повністю');
    await check('RG-7K2M0-Q94TD', 'У коді не буває 0');
    await check('OLENA10', 'Якщо це промокод');
    await page.shotBoth('перевірка коду');
    await page.fill('#giftCode', 'Вітаю зі святом! '.repeat(25) + own);
    await page.click('Перевірити');
    await page.waitText('На сертифікаті');
    t.ok('/gift: код у кінці довгого повідомлення', true);
  }
};
