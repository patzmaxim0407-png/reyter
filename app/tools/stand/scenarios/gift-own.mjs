import { BUYER, buyCard, buyNum, enterCode, settled } from './steps.mjs';
import { press, ready, sleep, tally } from '../gift-steps.mjs';

export default {
  title: 'свій сертифікат в оформленні, справжній реєстр: тап і оплата; подарунок іншій; гість із номером отримувача',
  size: 'phone',
  async run(s, t) {
    const { page } = s;
    const price = s.product.price;
    const mail = 'member@example.com';
    const me = { name: 'Петро Учасник', phone: '+380631112233', email: mail };
    const offered = () => page.eval("[...document.querySelectorAll('.gift-offer__cert .wallet-sum')].map((e) => e.innerText.replace(/\\D/g, '')).join()");
    const clean = () => page.eval("for (const k of ['cart', 'gift', 'orders', 'gift-try']) localStorage.removeItem('reyter:' + k)");

    /* --- гість: телефон із сертифіката, купленого «собі» --- */
    const guest = await buyCard(s, price * 2, buyNum(), { toName: 'Тест' });
    await ready(s);
    await page.waitText('На email із кроку 1 є подарунковий сертифікат');
    await page.shotBoth('підказка гостеві');
    await page.click('увійдіть із цією поштою');
    t.ok('гість: «увійдіть» веде до входу на цій самій сторінці', (await page.url()).includes('/checkout') && await page.eval("!!document.activeElement?.closest('.checkout-auth')"));
    t.ok('гість: ні коду, ні суми', !(await page.has(guest)) && !(await page.has('Ваш сертифікат')));
    await enterCode(s, guest);
    await page.waitText('До сплати');
    await press(page);
    await page.waitUrl('/thanks', 20_000);
    await tally(s, t, 'гість', guest, [1, price, 1]);
    await clean();

    /* --- увійшла людина: два своїх і один, куплений у подарунок --- */
    const big = await buyCard(s, price + 500, buyNum(), { toName: 'Петро', buyer: me });
    await buyCard(s, 600, buyNum(), { toName: 'Петро Учасник', buyer: me });
    await buyCard(s, 5000, buyNum(), { toName: 'Олена', buyer: me });
    await page.login({ email: mail });
    await ready(s, { buyer: { ...BUYER, email: mail } });
    await page.waitText('Ваш сертифікат');
    await page.shotBoth('два свої');
    t.eq('пропонуємо своє, подарунка Олені немає', await offered(), `${price + 500},600`);
    await page.clickOn('.gift-offer button');
    await page.waitText('До сплати');
    t.eq('тап: до сплати 0', (await settled(s, { shipNow: false })).due, 0);
    await press(page);
    await page.waitUrl('/thanks', 20_000);
    await tally(s, t, 'тап і оплата', big, [1, price, 1]);
    await clean();

    /* --- чужий код, вписаний руками, лягає в кабінет --- */
    const other = await buyCard(s, 700, buyNum(), { toName: 'Ірина' });
    await ready(s, { code: other, buyer: { ...BUYER, email: mail } });
    await sleep(1500);
    await page.clickOn('.promo__remove');
    await page.waitGone('До сплати');
    t.ok('код руками: тепер теж пропонуємо', (await offered()).includes('700'), await offered());
  }
};
