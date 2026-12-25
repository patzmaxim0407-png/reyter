import { buyCard, enterCode, flat, settled } from './steps.mjs';
import { books, press, ready, sleep, spoil } from '../gift-steps.mjs';

/* Поки «Надсилаємо…», на екрані те, на що людина погодилась. */
export default {
  title: 'форма замкнена, поки замовлення надсилається; чужа вкладка; знижка, яку база відхилила',
  size: 'phone',
  limit: 300_000,
  async run(s, t) {
    const { page, db } = s;
    const price = s.product.price;
    const slow = (ms) => page.eval(`(() => { const real = window.fetch; window.fetch = async (u, i) => { const r = await real(u, i); if (String(i?.body || '').includes('"pay-create"')) await new Promise((ok) => setTimeout(ok, ${ms})); return r; }; })()`);
    const summary = () => page.text('.checkout-summary').then(flat);
    const alerts = () => page.eval(`[...document.querySelectorAll('[role=alert]')].map((e) => e.innerText).join(' / ')`).then(flat);
    const fresh = () => page.eval('localStorage.clear(); sessionStorage.clear()');

    /* --- хрестик і вхід у сусідній вкладці --- */
    const mail = 'buyer@example.com';
    await db.set('loyalty/' + mail, { who: mail, level: 3, points: 30000, number: 'FC-000042', instagram: 'x', friendlyAt: '2026-01-01', joinedAt: '2026-01-01', cycleStart: null });
    let code = await buyCard(s, price * 2);
    await ready(s, { code });
    const agreed = await summary();
    const two = await page.tab();
    await slow(8000);
    await press(page);
    await sleep(700);
    await page.clickOn('.promo__remove').catch(() => {});
    t.eq('вимкнено все', await page.eval(`[...document.querySelectorAll('.checkout-form input, .checkout-form button, .checkout-form textarea')].filter((e) => !e.matches(':disabled')).length`), 0);
    await two.login({ email: mail, uid: 'uid-buyer' });
    await sleep(3500);
    t.eq('поки надсилаємо, на екрані те саме', await summary(), agreed);
    await page.shotBoth('надсилаємо');
    await page.waitText('Відбувся вхід', 30_000);
    await settled(s, { shipNow: false });
    const b = await books(s, code);
    t.eq('акаунт змінився: нічого не списано й не записано', [b.spent, b.orders].join(), '0,0');
    const due = await page.eval(`Number([...document.querySelectorAll('.checkout-summary .is-off')].at(-1).lastElementChild.innerText.replace(/\\D/g, ''))`);
    t.ok('акаунт змінився: на екрані вже ціна зі знижкою рівня', due < price, String(due));
    await press(page);
    await page.waitUrl('/thanks', 30_000);
    await page.waitText('Сплачено сертифікатом');
    const after = await books(s, code);
    t.eq('після згоди: списано те, що на екрані', [after.spent, after.sum, after.orders, after.order.total].join(), [1, due, 1, due].join());
    await two.kill();
    await fresh();

    /* --- у сусідній вкладці річ прибрали руками --- */
    code = await buyCard(s, price * 4);
    await ready(s, { code });
    await press(page);
    await page.waitUrl('/thanks', 30_000);
    await page.waitText('Сплачено сертифікатом');
    const old = (await books(s, code)).order.num;
    await ready(s, { code });
    const other = await page.tab();
    await other.open('/');
    await other.clickOn('header [aria-label*="ошик"]');
    await other.waitText('Оформити замовлення');
    await other.clickOn('.cart-item__remove');
    await sleep(800);
    await press(page);
    await page.waitText('спорожнили в іншій вкладці', 10_000).catch(() => {});
    t.ok('чужа вкладка: кажемо, що кошик спорожнили', await page.has('спорожнили в іншій вкладці'), await page.text('main'));
    t.ok('чужа вкладка: не «дякуємо» за старе', !(await page.url()).includes(old), await page.url());
    await page.shotBoth('кошик спорожнили');
    await other.kill();
    await fresh();

    /* --- «до вмісту» лишило якір в адресі: «Надсилаємо…» однаково видно --- */
    code = await buyCard(s, price * 2);
    await ready(s, { code });
    await page.eval(`history.replaceState(history.state, '', '#main-content')`);
    await page.eval(`(() => { const see = () => { const e = document.querySelector('.checkout-leaving'); if (e) requestAnimationFrame(() => requestAnimationFrame(() => { if (e.isConnected) (window.__leaving ||= []).push(Math.round(e.getBoundingClientRect().top)); })); }; new MutationObserver(see).observe(document.body, { subtree: true, childList: true }); })()`);
    await spoil(page, 'gift-take', 'late');
    await press(page);
    await page.waitUrl('/thanks', 40_000);
    const leaving = JSON.parse(await page.eval('JSON.stringify(window.__leaving || [])'));
    t.ok('з якорем в адресі: «Надсилаємо…» на екрані', leaving.length > 0 && leaving.every((y) => y > 0 && y < 700), leaving.join());
    await fresh();

    /* --- останнє використання промокоду забрала інша людина --- */
    const promo = (usedCount) => db.set('promos/LAST', { active: true, type: 'percent', value: 10, scope: 'all', usageLimit: 1, usedCount, startsAt: '', endsAt: '' });
    await page.login({ email: 'member@example.com' });
    await promo(0);
    code = await buyCard(s, price * 2);
    await ready(s, { code });
    await enterCode(s, 'LAST');
    await page.waitText('застосовано');
    await sleep(2500);
    await slow(3000);
    await press(page);
    await sleep(1800);
    await page.eval(`(() => { const seen = window.__sums = []; new MutationObserver(() => { const x = [...document.querySelectorAll('[role=alert]')].map((e) => e.innerText).join(); if (x && seen.at(-1) !== x) seen.push(x); }).observe(document.body, { subtree: true, childList: true, characterData: true }); })()`);
    await promo(1);
    await page.waitText('натисніть ще раз', 25_000).catch(() => {});
    t.ok('знижку відхилено: нова сума й прохання погодитись', (await alerts()).includes(`закриває ${price} грн`), (await page.url()) + ' ' + (await alerts()));
    await sleep(500);
    t.eq('знижку відхилено: сума одразу остаточна, без миті зі старою', await page.eval('window.__sums.length'), 1);
    t.eq('знижку відхилено: ще нічого не записано й не списано', JSON.stringify([(await books(s, code)).orders, (await books(s, code)).spent]), '[0,0]');
    await page.shotBoth('знижку відхилено');
    await press(page).catch(() => {});
    await page.waitUrl('/thanks', 30_000);
    await sleep(3000);
    const end = await books(s, code);
    t.eq('після згоди: списано, замовлень, борг', [end.sum, end.orders, end.order.total - end.order.customer.gift.off].join(), [price, 1, 0].join());
  }
};
