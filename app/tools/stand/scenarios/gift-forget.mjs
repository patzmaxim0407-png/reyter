import { sleep, spoil } from '../gift-steps.mjs';
import { boss, office } from '../office.mjs';
import { until } from '../procs.mjs';
import { BUYER, askCard, cert, fillGift, giftToBank, putInCart, fillCheckout, goToBank } from './steps.mjs';

/* «Видалив неоплачене замовлення, а воно не видалилось із сертифікатів»:
   видалення прибирає купівлю звідусіль, а де є чи йдуть гроші — нізвідки. */
export default {
  title: 'адмінка: неоплачену купівлю видалили — зникла й із сертифікатів',
  size: 'phone',
  limit: 500_000,
  async run(s, t) {
    const { page, bank, db } = s;
    await office(s);
    const a = await boss(s);
    const orderOf = async (num) => (await db.find('orders', 'num', num))[0];
    const story = async (name, run) => {
      try { await run(); } catch (e) { t.ok(name + ': ' + e.message, false); }
    };
    const start = async (amount, toName) => {
      await page.open('/gift');
      await page.eval('localStorage.clear(); sessionStorage.clear()');
      await page.open('/gift');
      await fillGift(s, { kind: 'online', amount, toName, buyer: BUYER, via: 'Пошта' });
      const { reference } = await giftToBank(s);
      await until('купівля в базі', () => orderOf(reference), { timeout: 20_000 });
      return reference;
    };
    const remove = async (num) => {
      await a.card(num);
      await a.eval(`[...document.querySelectorAll('.ao-card__actions button')].find((b) => b.innerText.trim() === 'Видалити').click()`);
    };
    const cards = (num) => a.eval(`[...document.querySelectorAll('article.gf-card')].filter((e) => e.innerText.includes(${JSON.stringify(num)})).length`);
    const button = (num) => a.eval(`[...([...document.querySelectorAll('article.gf-card')].find((e) => e.innerText.includes(${JSON.stringify(num)}))?.querySelectorAll('button') ?? [])].some((b) => b.innerText.trim() === 'Прибрати')`);
    const idle = () => a.eval(`Number([...document.querySelectorAll('.ao-stat')].find((e) => e.innerText.includes('не оплачено')).querySelector('b').innerText)`);
    const state = (num) => bank.byOrder(num).map((x) => x.status).join();
    const gone = async (num) => {
      const r = await s.worker.admin({ type: 'gift-list' });
      return r.ok === true && !r.certs.some((c) => c.orderNum === num);
    };

    /* --- 1. Точнісінько як у власника --- */
    let stays;
    await story('видалили', async () => {
      stays = await start(700, 'Марко');
      const num = await start(1000, 'Олена');
      await a.certs(num);
      t.eq('спершу не оплачено двоє', await idle(), 2);
      t.ok('замовлення є — окремої кнопки немає', !(await button(num)));

      await remove(num);
      const q = await a.answer('Видалити', { shot: 'питання' });
      t.ok('питання каже про сертифікат', q.includes('він зникне й зі списку сертифікатів') && q.includes('рахунок у банку погасне'), q);
      await t.until('замовлення зникло', async () => !(await orderOf(num)), 20_000);
      t.ok('і з реєстру теж', await gone(num));
      t.eq('рахунок погас', state(num), 'expired');
      await a.certs(stays);
      t.eq('у «Сертифікатах» його немає', await cards(num), 0);
      t.eq('сусідній лишився', [await cards(stays), await idle(), state(stays)].join(), '1,1,created');
    });

    /* --- 2. Гроші в дорозі або вже тут --- */
    await story('гроші', async () => {
      bank.invoice(stays).status = 'processing';
      await remove(stays);
      await a.answer('Видалити');
      await until('відмова', async () => (await a.asked()).includes('не видалено'), { timeout: 30_000 });
      const said = await a.answer('Зрозуміло', { shot: 'саме-платять' });
      t.ok('саме платять — сказано', said.includes('Покупець саме оплачує цей сертифікат'), said);
      t.ok('нічого не зникло', !!(await orderOf(stays)) && !(await gone(stays)));

      // заплатили, а вебхук загубився, і виписка відстає
      Object.assign(bank.knobs, { lose: true, lag: 600_000 });
      bank.invoice(stays).status = 'created';
      await bank.pay(stays);
      await remove(stays);
      await a.answer('Видалити');
      await until('відмова', async () => (await a.asked()).includes('не видалено'), { timeout: 30_000 });
      const paid = await a.answer('Зрозуміло', { shot: 'уже-оплачено' });
      t.ok('уже оплачено — сказано', paid.includes('Цей сертифікат уже оплачено'), paid);
      t.eq('код народився, замовлення на місці', [(await cert(s, stays)).state, !!(await orderOf(stays))].join(), 'active,true');
      Object.assign(bank.knobs, { lose: 0, lag: 0 });

      // оплачене видаляється, як і досі: сам сертифікат діє далі
      await remove(stays);
      const q = await a.answer('Видалити');
      t.ok('оплачене: питання те саме', q.includes('діятиме й далі') && !q.includes('рахунок у банку погасне'), q);
      await t.until('оплачене замовлення видалено', async () => !(await orderOf(stays)), 20_000);
      t.eq('а сертифікат діє', (await cert(s, stays)).state, 'active');
    });

    /* --- 3. Воркер ще старий або мовчить; звичайні замовлення --- */
    await story('старий воркер', async () => {
      const num = await start(800, 'Ніна');
      await a.card(num);
      await a.eval(`(() => { const real = window.fetch; window.fetch = (u, i) => /"forget"/.test(String(i?.body)) ? Promise.resolve(Response.json({ ok: false, error: 'Невідома дія' })) : real(u, i); })()`);
      const press = () => a.eval(`[...document.querySelectorAll('.ao-card__actions button')].find((b) => b.innerText.trim() === 'Видалити').click()`);
      await press();
      await a.answer('Видалити');
      await until('відмова', async () => (await a.asked()).includes('не видалено'), { timeout: 30_000 });
      const old = await a.answer('Зрозуміло', { shot: 'старий-воркер' });
      t.ok('старий воркер: що зробити', old.includes('Воркер старий') && old.includes('npx wrangler deploy'), old);
      t.ok('і нічого не зникло', !!(await orderOf(num)) && !(await gone(num)));

      await a.card(num);
      await spoil(a, 'gift-list', 'cut');
      await press();
      const mute = await a.answer('Зрозуміло', { shot: 'реєстр-мовчить' });
      t.ok('реєстр мовчить: не видаляємо', mute.includes('невідомо, чи оплачено') && !!(await orderOf(num)), mute);

      // відповідь загубилась: прибрано, а замовлення ще є — друга спроба доводить до кінця
      await a.card(num);
      await spoil(a, 'gift-set', 'lost');
      await press();
      await a.answer('Видалити');
      await until('відмова', async () => (await a.asked()).includes('не видалено'), { timeout: 30_000 });
      await a.answer('Зрозуміло');
      await remove(num);
      await a.answer('Видалити');
      await t.until('друга спроба видалила', async () => !(await orderOf(num)), 20_000);
      t.ok('у реєстрі теж немає', await gone(num));

      await page.eval('localStorage.clear(); sessionStorage.clear()');
      await putInCart(s);
      await fillCheckout(s);
      const inv = await goToBank(s);
      const plain = inv.reference;
      await until('звичайне в базі', () => orderOf(plain), { timeout: 20_000 });
      const asked = [];
      await remove(plain);
      asked.push(await a.answer('Видалити'));
      await t.until('звичайне видалено', async () => !(await orderOf(plain)), 20_000);
      t.ok('про сертифікат ані слова', !/сертифікат/i.test(asked[0]), asked[0]);
    });

    /* --- 4. Замовлення вже видалено, лишився рядок у «Сертифікатах» --- */
    await story('сирота', async () => {
      const lone = await askCard(s, 1500);
      const paying = await askCard(s, 1600);
      const back = await start(900, 'Ганна');
      await a.always(`{ const D = Date, off = 12 * 60000; class F extends D { constructor(...x) { x.length ? super(...x) : super(D.now() + off); } static now() { return D.now() + off; } } window.Date = F; }`);
      await a.certs(lone.num);
      await until('кнопка', () => button(lone.num), { timeout: 20_000 });
      t.eq('де замовлення є — без кнопки', await button(back), false);
      const was = await idle();
      await a.shotBoth('сирота');
      await a.press(lone.num, 'Прибрати');
      const q = await a.answer('Прибрати', { shot: 'прибрати' });
      t.ok('питання з номером і сумою', q.includes('№' + lone.num) && q.replace(/\s/g, '').includes('1500грн'), q);
      await t.until('рядок зник без перезавантаження', async () => !(await cards(lone.num)));
      t.eq('лічильник оновився', await idle(), was - 1);
      t.eq('у банку погашено', [state(lone.num), await gone(lone.num)].join(), 'expired,true');

      bank.invoice(paying.num).status = 'processing';
      await a.press(paying.num, 'Прибрати');
      await a.answer('Прибрати');
      await t.until('саме платять — сказано', () => a.has('Покупець саме оплачує цей сертифікат'));
      t.eq('рядок лишився', [await cards(paying.num), await gone(paying.num)].join(), '1,false');
      await sleep(500);
    });
  }
};
