import { boss, office } from '../office.mjs';
import { until } from '../procs.mjs';
import { books, press, ready, sleep } from '../gift-steps.mjs';
import { buyCard, enterCode, fillCheckout, flat, settled } from './steps.mjs';

/* «Вийти» стирає кеш бази з диска, і SDK зупиняє базу в усіх вкладках.
   Відкриті сторінки мають і далі писати й читати — у нову базу. */
const OLENA = { email: 'olena@example.com', uid: 'uid-olena', name: 'Олена' };
const DISK = "indexedDB.databases().then((l) => l.map((x) => x.name).filter((x) => x.startsWith('firestore')).join())";

export const signOut = async (tab) => {
  await tab.waitText('Вийти');
  // картки довантажуються, і кнопка може відʼїхати з-під пальця
  for (let i = 0; i < 4 && (await tab.has('Вийти')); i++) {
    await tab.click('Вийти');
    await tab.waitGone('Вийти', 2500).catch(() => {});
  }
  if (await tab.has('Вийти')) throw new Error('не вийшли');
};

/** Оплатити й порахувати: замовлень рівно одне, гроші взято раз. */
export async function pays(s, t, name, code = '') {
  const { page, db, bank } = s;
  const had = new Set((await db.list('orders')).map((x) => x.id));
  const fresh = async () => (await db.list('orders')).filter((x) => !had.has(x.id));
  const at = Date.now();
  await press(page);
  await page.waitUrl(code ? '/thanks' : bank.url, 30_000).catch(() => {});
  const took = Date.now() - at;
  t.ok(`${name}: ${code ? 'подяка' : 'банк'} за 8 с`, took < 8000, `${took} мс, ${await page.url()}`);
  await until('замовлення в базі', async () => (await fresh()).length, { timeout: 4000 }).catch(() => {});
  await sleep(1500);
  t.eq(`${name}: замовлень у базі`, (await fresh()).length, 1);
  if (code) {
    const b = await books(s, code);
    t.eq(`${name}: списань, сума, замовлень`, [b.spent, b.sum, b.orders].join(), [1, s.product.price, 1].join());
  }
}

export default {
  title: 'після «Вийти» база жива: оформлення, кабінет і адмінка в усіх вкладках',
  size: 'phone',
  limit: 500_000,
  async run(s, t) {
    const { page } = s;
    const clean = async () => {
      await page.open('/');
      await page.eval('localStorage.clear(); sessionStorage.clear()');
    };

    /* --- вихід у сусідній вкладці, оформлення відкрите --- */
    for (const gift of [false, true]) {
      const name = gift ? 'сусідня вкладка, сертифікат' : 'сусідня вкладка, картка';
      await clean();
      await page.login(OLENA);
      await ready(s);
      const two = await page.tab();
      await two.open('/account');
      await signOut(two);
      await sleep(1500);
      t.eq(`${name}: на диску бази немає`, await two.eval(DISK), '');
      await two.kill();
      t.eq(`${name}: вписане на місці`, await page.eval("document.querySelector('#coPhone').value.replace(/\\D/g, '')"), '380671112233');
      let code = '';
      if (gift) {
        code = await buyCard(s, s.product.price * 2);
        await enterCode(s, code);
        await page.waitText('До сплати');
      }
      await settled(s, { shipNow: false });
      await pays(s, t, name, code);
    }

    /* --- вихід тут же, далі без перезавантаження --- */
    await clean();
    await page.login(OLENA);
    await page.open('/checkout');
    await page.eval(`localStorage.setItem('reyter:cart', ${JSON.stringify(JSON.stringify([{ id: s.product.id, size: s.product.sizes[0], qty: 1 }]))})`);
    await page.open('/account');
    await page.eval('window.__same = 1');
    await signOut(page);
    await page.eval("window.next.router.push('/checkout')");
    await page.waitUrl('/checkout');
    await fillCheckout(s, { shipNow: false });
    t.eq('та сама вкладка: сторінку не перезавантажено', await page.eval('window.__same'), 1);
    t.eq('та сама вкладка: на диску бази немає', await page.eval(DISK), '');
    await pays(s, t, 'та сама вкладка, картка');

    /* --- вийшли й увійшли знову, без перезавантаження --- */
    await clean();
    await page.login(OLENA);
    const { id: _, ...any } = (await s.db.list('orders'))[0];
    await s.db.set('orders/olena-1', { ...any, num: 'R-261224-77777', uid: OLENA.uid, email: OLENA.email });
    await s.db.set('promos/OLENA5', { code: 'OLENA5', type: 'percent', value: 5, active: true, email: OLENA.email });
    await page.open('/account');
    await page.eval('window.__same = 1');
    await signOut(page);
    const door = await page.tab();
    await door.login(OLENA);
    await page.waitText('olena@example.com', 20_000);
    await page.click('Мої замовлення');
    await page.waitText('R-261224-77777', 20_000).catch(() => {});
    t.ok('увійшла знову: замовлення читаються', await page.has('R-261224-77777'), flat(await page.text('main')).slice(0, 300));
    await page.click('Мої знижки').catch(() => {});
    await page.waitText('OLENA5', 15_000).catch(() => {});
    t.ok('увійшла знову: знижки читаються', await page.has('OLENA5'), flat(await page.text('main')).slice(0, 300));
    t.eq('увійшла знову: сторінка та сама', await page.eval('window.__same'), 1);
    await door.kill();

    /* --- дві вкладки адмінки --- */
    await office(s);
    const a = await boss(s);
    await a.open('/admin/orders');
    await a.waitText('R-261224-77777', 30_000);
    const b = await a.tab();
    await b.open('/admin/orders');
    await b.waitText('R-261224-77777', 30_000);
    await b.eval('window.__same = 1');
    await signOut(a);
    await b.waitText('Увійти через Google', 15_000).catch(() => {});
    await a.login({ email: 'manager@example.com', uid: 'uid-manager', name: 'Менеджер' });
    await b.waitText('R-261224-77777', 30_000).catch(() => {});
    t.ok('адмінка, друга вкладка: черга є', await b.has('R-261224-77777'), flat(await b.text()).slice(0, 300));
    await s.db.set('orders/late', { ...any, num: 'R-261224-88888', created: new Date() });
    await s.db.setRaw('orders/late', { ...(await (await fetch(`${s.db.base}/orders/late`, { headers: { authorization: 'Bearer owner' } })).json()).fields, created: { timestampValue: new Date().toISOString() } });
    await b.waitText('R-261224-88888', 15_000).catch(() => {});
    t.ok('адмінка, друга вкладка: нове замовлення прийшло саме', await b.has('R-261224-88888'));
    t.eq('адмінка: сторінка та сама', await b.eval('window.__same'), 1);
  }
};
