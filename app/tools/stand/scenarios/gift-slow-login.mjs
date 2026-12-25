import { buyCard, buyNum, cert, fillCheckout } from './steps.mjs';
import { press, sleep } from '../gift-steps.mjs';

/* Вхід мовчить довше, ніж людина заповнює форму. Доти не відомо, чий
   збережений сертифікат, і кнопка не має вести в банк на повну суму. */
const HOLD = `{
  const real = window.fetch;
  window.fetch = async (u, i) => {
    if (/identitytoolkit|securetoken/.test(String(u?.url || u)))
      while (sessionStorage.getItem('stand:auth') === 'hold') await new Promise((ok) => setTimeout(ok, 50));
    return real(u, i);
  };
}`;

export default {
  title: 'збережений сертифікат, а вхід мовчить: кнопка чекає, повної суми не просимо',
  size: 'phone',
  async run(s, t) {
    const { page, bank } = s;
    const price = s.product.price;
    const mail = 'slow@example.com';
    const me = { name: 'Петро Повільний', phone: '+380631112244', email: mail };
    const dead = () => page.eval("document.querySelector('.btn--order').disabled");
    const cart = JSON.stringify([{ id: s.product.id, size: s.product.sizes[0], qty: 1 }]);

    await page.always(HOLD);
    await page.login({ email: mail });

    const code = await buyCard(s, 550, buyNum(), { toName: 'Петро', buyer: me });
    await page.open('/checkout');
    await page.eval(`localStorage.setItem('reyter:cart', ${JSON.stringify(cart)})`);
    await page.open('/checkout');
    await page.waitText('Ваш сертифікат');
    await page.clickOn('.gift-offer button');
    await page.waitText('До сплати');

    await page.eval("sessionStorage.setItem('stand:auth', 'hold')");
    await page.open('/checkout');
    await fillCheckout(s, { shipNow: false, buyer: { ...me } });
    await sleep(10_000);
    t.ok('вхід мовчить понад 8 с: кнопка чекає', await dead());
    t.ok('і каже чому', await page.has('Перевіряємо сертифікат'));

    await page.eval("sessionStorage.setItem('stand:auth', '')");
    await page.waitText('До сплати', 20_000);
    t.ok('вхід відповів: кнопка жива', !(await dead()));
    await press(page);
    await page.waitUrl(bank.url, 20_000);
    const asked = bank.invoice((await page.url()).split('/').pop()).amount / 100;
    t.eq('банк просить лише доплату', asked, price - 550);
    await page.click('Оплатити');
    await page.waitUrl('/thanks', 30_000);
    await sleep(2000);
    t.eq('із сертифіката списано все', (await cert(s, code)).left, 0);
  }
};
