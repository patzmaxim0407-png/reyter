import { buyCard, buyNum, cert, enterCode, flat, grn } from './steps.mjs';
import { ready, sleep } from '../gift-steps.mjs';

/* Чесні шляхи: код не зникає з-під рук; куплений у подарунок — названо;
   фокус після застосування. */
const ME = { email: 'member@example.com', uid: 'uid-member', name: 'Петро Учасник' };

export default {
  title: 'гість застосував і ввійшов; зі сторінки сертифіката в оформлення; подарунок для іншого; фокус на застосованому коді',
  size: 'phone',
  limit: 300_000,
  async run(s, t) {
    const { page } = s;
    const price = s.product.price;
    const kept = async (code) => (await cert(s, code)).kept;
    const focus = () => page.eval("document.activeElement.matches('.promo--on') ? document.activeElement.getAttribute('aria-label') : document.activeElement.tagName").then(flat);
    const stored = () => page.eval("JSON.parse(localStorage.getItem('reyter:gift') || 'null')");
    const foreign = () => buyCard(s, price * 2, buyNum(), { at: 'olena@example.com', buyer: { name: 'Олена', phone: '+380631112233', email: 'olena@example.com' } });

    /* --- гість вписав код, увійшов у сусідній вкладці --- */
    let code = await foreign();
    await ready(s, { code });
    t.ok('вписали код: фокус на його рядку', (await focus()).startsWith(code), await focus());
    const two = await page.tab();
    await two.login(ME);
    await t.until('гість увійшов: код у його кабінеті', async () => (await kept(code)) === 1);
    t.ok('і на екрані лишився', await page.has(code));
    t.eq('запис тепер його', (await stored()).uid, ME.uid);
    await two.kill();
    await page.open('/checkout');
    await page.waitText('До сплати', 15_000);
    t.ok('перезавантажив: код діє далі', await page.has(code));
    await page.clickOn('.promo__remove');

    /* --- /gift → «Використати» → вхід → оформлення --- */
    await page.open('/account');
    await page.click('Вийти');
    await page.waitText('Увійти');
    code = await foreign();
    await page.open('/gift');
    await page.fill('#giftCode', code);
    await page.click('Перевірити');
    await page.waitText(grn(price * 2), 10_000);
    await page.clickOn('.gift-check__found button');
    await page.waitUrl('/#catalog');
    t.eq('запис гостьовий', (await stored()).uid, '');
    await page.login(ME);
    await page.open('/checkout');
    await page.waitText('До сплати', 15_000);
    await t.until('зі сторінки сертифіката: код у кабінеті', async () => (await kept(code)) === 1);

    /* --- куплений у подарунок --- */
    await page.clickOn('.promo__remove');
    const gift = await buyCard(s, price * 3, buyNum(), { toName: 'Андрій', buyer: { name: 'Петро Учасник', phone: '+380631112233', email: ME.email } });
    await page.open('/checkout');
    await page.waitText('Ваш сертифікат');
    await enterCode(s, gift);
    await page.waitText('До сплати');
    await sleep(1500);
    t.ok('названо подарунком', flat(await page.text('.promo--on')).includes('подарунок, кому: Андрій'), flat(await page.text('.promo--on')));
    t.eq('він уже в кабінеті: удруге не додаємо', await kept(gift), 0);
    await page.shotBoth('подарунок застосовано');
    await page.clickOn('.promo__remove');

    /* --- рядок пропозиції --- */
    await page.open('/checkout');
    await page.waitText('Ваш сертифікат');
    await page.clickOn('.gift-offer button');
    await page.waitText('До сплати');
    await sleep(300);
    t.ok('узяли свій: фокус на його рядку', (await focus()).startsWith('RG-'), await focus());
  }
};
