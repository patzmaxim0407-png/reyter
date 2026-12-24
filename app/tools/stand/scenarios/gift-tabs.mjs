import { buyCard } from './steps.mjs';
import { press, ready, sleep, tally } from '../gift-steps.mjs';

/** Відповідь на pay-create іде до сторінки стільки мс. */
const slow = (page, ms) => page.eval(`(() => {
  const real = window.fetch;
  window.fetch = async (url, init) => {
    const r = await real(url, init);
    if (String(init?.body || '').includes('"pay-create"')) await new Promise((ok) => setTimeout(ok, ${ms}));
    return r;
  };
})()`);

export default {
  title: 'дві вкладки водночас і повернення посеред відправлення',
  size: 'phone',
  async run(s, t) {
    const { page } = s;
    const price = s.product.price;
    const told = () => s.telegram.filter((m) => m.text.includes('НОВЕ ЗАМОВЛЕННЯ')).length;

    let code = await buyCard(s, price * 3);
    await ready(s, { code });
    const two = await page.tab();
    await two.open('/checkout');
    await ready(s, { page: two });
    await two.waitText('До сплати');
    await slow(page, 700);
    await slow(two, 700);
    await Promise.all([press(page), press(two)]);
    await page.waitUrl('/thanks', 20_000);
    await two.waitUrl('/thanks', 20_000).catch((e) => t.ok('друга вкладка: ' + e.message, false));
    await tally(s, t, 'дві вкладки', code, [1, price, 1]);
    t.eq('дві вкладки: Telegram про нове замовлення — один', told(), 1);
    await two.shot('друга вкладка');
    await two.kill();
    await page.eval('localStorage.clear(); sessionStorage.clear()');

    /* --- натиснула, пішла на головну, повернулась, натиснула ще раз --- */
    code = await buyCard(s, price * 3);
    const was = told();
    await ready(s, { code });
    await slow(page, 6000);
    await press(page);
    await sleep(800);
    await page.eval(`[...document.querySelectorAll('header a')].find((a) => a.getAttribute('href') === '/').click()`);
    await page.waitGone('Отримувач');
    await page.back();
    await page.waitText('До сплати');
    await page.click('Інша адреса');
    await page.pick('#coCity', 'Льв', 'Львів');
    await page.pick('#coBranch', '', 'Відділення №1');
    await press(page).catch((e) => t.note('не натиснулось: ' + e.message.split('\n')[0]));
    await page.waitUrl('/thanks', 30_000);
    await sleep(2500);
    await tally(s, t, 'пішла й повернулась', code, [1, price, 1]);
    t.eq('пішла й повернулась: Telegram один', told() - was, 1);
  }
};
