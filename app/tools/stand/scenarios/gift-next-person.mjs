import { buyCard, buyNum, cert, enterCode, fillCheckout, flat, putInCart, settled } from './steps.mjs';
import { press, ready, sleep } from '../gift-steps.mjs';

/* Спільний ноутбук: код сертифіката, застосований однією людиною, не
   дістається наступній — ні платити, ні в кабінет. */
const OLENA = { email: 'olena@example.com', uid: 'uid-olena', name: 'Олена' };
const SECOND = { email: 'second@example.com', uid: 'uid-second', name: 'Друга Людина' };

export default {
  title: 'спільний компʼютер: застосований код не переходить наступній людині',
  size: 'phone',
  limit: 400_000,
  async run(s, t) {
    const { page, bank } = s;
    const price = s.product.price;
    const card = () => buyCard(s, price * 2, buyNum(), { toName: 'Олена', buyer: { name: 'Олена', phone: '+380631112233', email: OLENA.email } });
    const stored = () => page.eval("localStorage.getItem('reyter:gift')");
    const kept = async (code) => (await cert(s, code)).kept;
    const fresh = () => page.eval('localStorage.clear(); sessionStorage.clear()');
    const signOut = async (tab) => {
      await tab.open('/account');
      await tab.eval("localStorage.setItem('reyter:wallet', '2')");
      await tab.waitText('Вийти');
      // картки довантажуються, і кнопка може відʼїхати з-під пальця
      for (let i = 0; i < 4 && (await tab.has('Вийти')); i++) {
        await tab.click('Вийти');
        await tab.waitGone('Вийти', 2500).catch(() => {});
      }
      if (await tab.has('Вийти')) throw new Error('не вийшли');
      await tab.open('/');
    };
    const takeOffer = async () => {
      await putInCart(s);
      await page.waitText('Ваш сертифікат');
      await page.clickOn('.gift-offer button');
      await page.waitText('До сплати');
    };

    /* --- «Мої знижки» → «Застосувати» → «Вийти» → гість --- */
    let code = await card();
    await page.login(OLENA);
    await page.open('/account?tab=promos');
    await page.waitText(code);
    await page.click('Застосувати', { within: '.wallet-cert' });
    await page.waitUrl('/#catalog');
    t.ok('поки в кабінеті — код чекає', (await stored())?.includes('uid-olena'), await stored());
    await signOut(page);
    t.eq('вийшла: ні коду, ні сліду кабінету', [await stored(), await page.eval("localStorage.getItem('reyter:wallet')")].join(), ',');
    await putInCart(s);
    await sleep(2500);
    t.ok('гість не бачить чужого коду', !(await page.has(code)));
    await fillCheckout(s, { buyer: { name: 'Друга Людина', phone: '+380501234567', email: SECOND.email }, shipNow: false });
    t.eq('гість платить повну суму', (await settled(s, { shipNow: false })).due, price);
    await press(page);
    await page.waitUrl(bank.url, 30_000);
    t.eq('гроші Олени цілі', [(await cert(s, code)).left, (await cert(s, code)).held].join(), [price * 2, 0].join());

    /* --- тап в оформленні → «Вийти» → інша людина входить --- */
    await page.open('/');
    await fresh();
    await page.login(OLENA);
    await takeOffer();
    await signOut(page);
    await page.login(SECOND);
    await page.open('/checkout');
    await sleep(3500);
    t.ok('інша людина коду не бачить', !(await page.has(code)), flat(await page.text('.promo')));
    t.eq('і в кабінет він не ліг', await kept(code), 0);

    /* --- те саме в сусідній вкладці, сторінку не перевантажували --- */
    await fresh();
    await page.login(OLENA);
    await takeOffer();
    const two = await page.tab();
    await signOut(two);
    await page.waitText('кабінеті, з якого вже вийшли', 15_000).catch(() => {});
    t.ok('відкрита сторінка: код зник, людині сказано чому', !(await page.has(code)) && (await page.has('впишіть код ще раз')), flat(await page.text('.cosec .promo__hint')));
    await page.shotBoth('вийшли в сусідній вкладці');
    await two.login(SECOND);
    await sleep(4000);
    t.eq('увійшла інша: у її кабінеті коду немає', await kept(code), 0);
    await two.kill();

    /* --- вийшли, не натиснувши «Вийти»: сесія просто скінчилась --- */
    await fresh();
    await page.login(OLENA);
    await takeOffer();
    await page.login(SECOND);
    await page.open('/checkout');
    await page.waitText('кабінеті, з якого вже вийшли', 15_000).catch(() => {});
    t.ok('чужий запис забуто', !(await page.has(code)) && (await stored()) === null, String(await stored()));
    t.eq('і не в кабінеті', await kept(code), 0);

    /* --- гість лишив код давно, увійшла інша людина --- */
    await signOut(page);
    await page.open('/');
    await fresh();
    code = await card();
    await ready(s, { code });
    await page.open('/');
    const age = (min) => page.eval(`(() => { const x = JSON.parse(localStorage.getItem('reyter:gift')); x.at -= ${min} * 60000; localStorage.setItem('reyter:gift', JSON.stringify(x)); })()`);
    await age(31);
    await page.login(SECOND);
    await page.open('/checkout');
    await page.waitText('До сплати', 15_000);
    await sleep(2500);
    t.eq('31 хвилина: платити можна, у кабінет сам не ліг', await kept(code), 0);

    /* --- і за добу з гаком --- */
    await signOut(page);
    await page.open('/');
    await fresh();
    await ready(s);
    await enterCode(s, code);
    await page.waitText('До сплати');
    await page.open('/');
    await age(25 * 60);
    await page.open('/checkout');
    await page.waitText('понад добу тому', 15_000).catch(() => {});
    t.ok('25 годин: забуто, і сказано чому', !(await page.has(code)) && (await page.has('понад добу тому')) && (await stored()) === null);
    await page.shotBoth('за добу');
  }
};
