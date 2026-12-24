import { buyCard, flat } from './steps.mjs';
import { books, press, ready, resume, sleep, spoil } from '../gift-steps.mjs';

/* Що людина читає, коли сайт чогось не знає або воркер відмовив. */
export default {
  title: 'воркер мовчить про сплачене; той самий код удруге; відмови англійською',
  size: 'phone',
  limit: 300_000,
  async run(s, t) {
    const { page } = s;
    const price = s.product.price;
    const alerts = () => page.eval(`[...document.querySelectorAll('[role=alert]')].map((e) => e.innerText).join(' / ')`).then(flat);
    const watch = async (ms) => {
      const seen = new Set();
      for (const end = Date.now() + ms; Date.now() < end; await sleep(150)) seen.add(flat(await page.text('main')));
      return [...seen].join(' ¦ ');
    };
    const lies = /не списався|Списуємо|чекає на оплату/;

    await page.login({ email: 'member@example.com' });
    let code = await buyCard(s, price * 2);
    await ready(s, { code });
    await press(page);
    await page.waitUrl('/thanks', 30_000);
    await page.waitText('Сплачено сертифікатом');
    const { num } = (await books(s, code)).order;
    const host = new URL(s.worker.url).host;
    await page.mute(host);
    await page.open('/thanks?num=' + num);
    let text = await watch(9000);
    t.ok('подяка без воркера: не брешемо', !lies.test(text) && text.includes('Не вдалося перевірити оплату'), text.slice(0, 600));
    await page.shotBoth('подяка без воркера');
    await page.open('/account?tab=orders');
    await page.waitText(num, 15_000);
    text = await watch(6000);
    t.ok('кабінет без воркера: не брешемо', !lies.test(text) && text.includes('Не вдалося перевірити оплату'), text.slice(0, 600));
    await page.shotBoth('кабінет без воркера');
    await page.mute(host, false);
    await page.click('Спробувати ще раз');
    await page.waitText('Сплачено сертифікатом', 10_000);
    t.eq('списано раз', (await books(s, code)).spent, 1);
    await page.eval('localStorage.clear(); sessionStorage.clear()');

    /* --- той самий код удруге --- */
    code = await buyCard(s, price * 2);
    await ready(s, { code });
    await resume(s, page);
    await page.fill('.promo:not(.promo--on) input', code);
    await press(page);
    t.ok('той самий код не спиняє замовлення', await page.waitUrl('/thanks', 20_000).then(() => true, () => false), await alerts());
    await page.eval('localStorage.clear(); sessionStorage.clear()');

    code = await buyCard(s, price * 2);
    await ready(s, { code });
    await page.fill('.promo:not(.promo--on) input', code);
    await page.clickOn('.promo:not(.promo--on) input + button');
    await sleep(500);
    t.eq('той самий код: поле порожнє, докору немає', JSON.stringify([await page.eval(`document.querySelector('.promo:not(.promo--on) input').value`), await page.has('діє один сертифікат')]), '["",false]');

    /* --- відмови англійською: немає відповіді, забагато спроб --- */
    await page.eval('localStorage.clear(); sessionStorage.clear()');
    code = await buyCard(s, price * 2);
    await ready(s, { code });
    await page.open('/en/checkout');
    await page.waitText('To pay', 10_000);
    await page.fill('#coName', 'Test Stand');
    await page.fill('#coPhone', '+380671112233');
    await page.fill('#coEmail', 'buyer@example.com');
    await page.pick('#coCity', 'Льв', 'Львів');
    await page.pick('#coBranch', '', '№1');
    await sleep(2500);
    await spoil(page, 'pay-create', 'lost', 12);
    await press(page);
    await page.waitText('get a reply', 10_000).catch(() => {});
    t.ok('en: відповіді немає — «press again»', (await alerts()).includes('reply'), await alerts());
    for (const [name, error, want] of [
      ['забагато рахунків', 'Для цього замовлення вже виставляли кілька рахунків. Зачекайте десять хвилин або напишіть нам.', 'wait 10 minutes'],
      ['товар зняли', 'У замовленні немає жодного товару з каталогу', 'no longer available']
    ]) {
      await page.eval(`(() => { const real = window.fetch; window.fetch = (u, i) => String(i?.body || '').includes('"pay-create"') ? Promise.resolve(Response.json({ ok: false, giftError: true, reason: 'off', left: 0, error: ${JSON.stringify(error)} })) : real(u, i); })()`);
      await press(page);
      await sleep(1500);
      t.ok(`en: ${name}`, (await alerts()).includes(want), await alerts());
    }
  }
};
