import { buyCard, buyNum, cert, fillCheckout, flat, left, putInCart } from './steps.mjs';
import { press, sleep } from '../gift-steps.mjs';

/* Олена гостею платить своїм сертифікатом за подарунок другові й
   вписує його пошту. Замовлення лягає в його кабінет, а код — це ще
   й решта її грошей. */
export default {
  title: 'чужий код у «Моїх замовленнях»: видно й копіюється лише кінець, свій — повністю',
  size: 'phone',
  limit: 300_000,
  async run(s, t) {
    const { page, db } = s;
    const price = s.product.price;
    const olena = { name: 'Олена', phone: '+380631112233', email: 'olena@example.com' };
    const friend = { email: 'friend@example.com', uid: 'uid-friend', name: 'Андрій Друг' };
    const code = await buyCard(s, price * 3, buyNum(), { toName: 'Олена', buyer: olena });
    const short = 'RG-…' + code.slice(-3);

    await putInCart(s);
    await page.fill('.promo input', code);
    await page.clickOn('.promo input + button');
    await page.waitText('До сплати');
    await fillCheckout(s, { buyer: { name: friend.name, phone: '+380507776655', email: friend.email }, shipNow: false });
    await press(page);
    await page.waitUrl('/thanks', 20_000);
    await sleep(1500);
    t.ok('подяка: коду немає', !(await page.has(code)));
    t.eq('на сертифікаті лишилось', await left(s, code), price * 2);
    const order = (await db.list('orders')).find((o) => o.customer?.gift?.code === code);
    const { num } = order;

    await page.always(`{
      window.__copied = [];
      navigator.clipboard.writeText = async (x) => { window.__copied.push(x); };
      window.__rows = [];
      const look = () => {
        const e = document.querySelector('.order-card .checkout-code');
        if (e) { const r = e.closest('div').getBoundingClientRect(); const now = [e.innerText, Math.round(r.height), Math.round(r.width)].join('|'); if (window.__rows.at(-1) !== now) window.__rows.push(now); }
        requestAnimationFrame(look);
      };
      look();
    }`);
    const orders = async (who) => {
      await page.eval('localStorage.clear(); sessionStorage.clear()');
      await page.login(who);
      await page.open('/account?tab=orders');
      await page.waitText(num, 20_000);
      await sleep(3000);
    };
    const copied = async () => {
      await page.click('Скопіювати', { within: '.order-card' });
      return t.until('скопійовано', () => page.eval('window.__copied.at(-1)'));
    };

    await orders(friend);
    t.ok('друг: лише кінець коду', (await page.has(short)) && !(await page.has(code)), flat(await page.text('.order-card')));
    t.ok('друг: повного коду немає ніде в розмітці', !(await page.eval('document.documentElement.outerHTML')).includes(code));
    const his = await copied();
    t.ok('друг копіює: теж лише кінець', his.includes(short) && !his.includes(code), his);
    await page.shotBoth('чужий код');

    /* --- те саме замовлення, але сертифікат його: код повний, рядок не стрибнув --- */
    await db.set('orders/' + num, { ...order, uid: 'uid-olena', email: olena.email });
    await orders({ email: olena.email, uid: 'uid-olena', name: 'Олена' });
    await page.waitText(code);
    t.ok('свій: код повністю', true);
    t.ok('свій копіюється повністю', (await copied()).includes(code));
    const rows = JSON.parse(await page.eval('JSON.stringify(window.__rows)'));
    t.eq('поки список у дорозі, рядок тієї ж висоти', new Set(rows.map((x) => x.split('|').slice(1).join())).size, 1);
    t.note(rows.join(' → '));
    await page.width(320);
    await sleep(300);
    t.eq('320: номер замовлення в один рядок', await page.eval("document.querySelector('.order-card__num > span').getClientRects().length"), 1);
    t.ok('320: статус у межах картки', await page.eval("[...document.querySelectorAll('.order-card')].every((c) => c.querySelector('.order-card__status').getBoundingClientRect().right <= c.getBoundingClientRect().right - 8)"));
    await page.shot('свій код, 320');
    t.eq('гроші ніхто не чіпав', (await cert(s, code)).left, price * 2);
  }
};
