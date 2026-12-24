import { buyCard } from './steps.mjs';
import { books, press, ready, sleep, spoil, tally } from '../gift-steps.mjs';

export default {
  title: 'сертифікат на все, а база чи воркер мовчать',
  size: 'phone',
  async run(s, t) {
    const { page } = s;
    const price = s.product.price;
    const orders = (code) => s.telegram.filter((m) => m.text.includes('НОВЕ ЗАМОВЛЕННЯ') && m.text.includes(code)).length;

    /* --- база мовчить, Telegram і лист працюють --- */
    let code = await buyCard(s, price * 2);
    await ready(s, { code });
    await page.mute(s.db.host);
    await press(page);
    await page.waitUrl('/thanks', 30_000);
    await page.waitText('Сплачено сертифікатом');
    t.eq('база мовчить: магазин дістав замовлення в Telegram', orders(code), 1);
    t.eq('база мовчить: списано раз', (await books(s, code)).spent, 1);
    await page.mute(s.db.host, false);
    await page.open('/checkout');
    await sleep(2500);
    await tally(s, t, 'база мовчить, потім ожила', code, [1, price, 1]);
    await page.eval('localStorage.clear(); sessionStorage.clear()');

    /* --- не вийшло нічого: ні база, ні лист, ні Telegram --- */
    code = await buyCard(s, price * 2);
    await ready(s, { code });
    await page.mute(s.db.host);
    await spoil(page, 'order', 'cut', 9);
    await press(page);
    await page.waitText('Гроші на сертифікаті цілі', 30_000);
    await page.shot('нічого не дійшло');
    t.eq('нічого не дійшло: нічого не списано', (await books(s, code)).spent, 0);
    t.ok('нічого не дійшло: кошик на місці', (await page.url()).includes('/checkout') && (await page.has('До сплати')));
    await page.mute(s.db.host, false);
    await sleep(1500);
    await press(page);
    await page.waitUrl('/thanks', 30_000);
    await tally(s, t, 'нічого не дійшло, натиснули ще раз', code, [1, price, 1]);
    await page.eval('localStorage.clear(); sessionStorage.clear()');

    /* --- лист і Telegram дійшли, а відповідь спізнилась: вдруге не шлемо --- */
    code = await buyCard(s, price * 2);
    await ready(s, { code });
    await page.mute(s.db.host);
    await spoil(page, 'order', 'late', 9);
    await press(page);
    await page.waitText('Гроші на сертифікаті цілі', 40_000);
    await sleep(4000);
    await press(page);
    await page.waitUrl('/thanks', 40_000);
    await sleep(1500);
    t.eq('відповідь спізнилась: Telegram про замовлення один', orders(code), 1);
    await page.mute(s.db.host, false);
    await page.open('/checkout');
    await sleep(2500);
    await tally(s, t, 'відповідь спізнилась', code, [1, price, 1]);
    await page.eval('localStorage.clear(); sessionStorage.clear()');

    /* --- воркер мовчить на списанні: далі добирає сторінка подяки --- */
    code = await buyCard(s, price * 2);
    await ready(s, { code });
    await spoil(page, 'gift-take', 'cut', 3);
    await press(page);
    await page.waitUrl('/thanks', 30_000);
    await page.waitText('Сплачено сертифікатом');
    await tally(s, t, 'списання загубилось', code, [1, price, 1]);
    await page.eval('localStorage.clear(); sessionStorage.clear()');
  }
};
