import { buyCard, BUYER, cert, fillCheckout, flat, settled } from './steps.mjs';
import { books, press, ready, sleep } from '../gift-steps.mjs';
import { until } from '../procs.mjs';

/* Акаунт змінився, поки замовлення із сертифікатом надсилається. */
export default {
  title: 'вхід і вихід у сусідній вкладці під час надсилання; сесія, яку Firebase відновлює сам; та сама відмова двічі',
  size: 'phone',
  limit: 300_000,
  async run(s, t) {
    const { page } = s;
    const price = s.product.price;
    const slow = (ms) => page.eval(`(() => { const real = window.fetch; window.fetch = async (u, i) => { const r = await real(u, i); if (String(i?.body || '').includes('"pay-create"')) await new Promise((ok) => setTimeout(ok, ${ms})); return r; }; })()`);
    const alerts = () => page.eval(`[...document.querySelectorAll('.checkout-form [role=alert]')].map((e) => e.innerText).join(' / ')`).then(flat);
    const stopped = async (name, code) => {
      await page.waitText('Відбувся вхід', 30_000).catch(() => {});
      t.ok(`${name}: людині кажемо, чому спинились`, (await alerts()).includes('Перевірте суму'), (await page.url()) + ' ' + (await alerts()));
      const b = await books(s, code);
      t.eq(`${name}: списань, замовлень`, [b.spent, b.orders].join(), '0,0');
      await page.shotBoth(name);
    };
    const again = async (name, code) => {
      if (!(await page.url()).includes('/checkout')) return;
      await settled(s, { shipNow: false });
      await press(page);
      await page.waitUrl('/thanks', 30_000);
      await page.waitText('Сплачено сертифікатом');
      const b = await books(s, code);
      t.eq(`${name}, друге натискання: списань, сума, замовлень`, [b.spent, b.sum, b.orders].join(), [1, price, 1].join());
    };

    /* --- вхід під іншою поштою --- */
    let code = await buyCard(s, price * 2);
    await ready(s, { code });
    const two = await page.tab();
    await slow(5000);
    await press(page);
    await sleep(700);
    await two.login({ email: 'other@example.com', uid: 'uid-other' });
    await stopped('вхід', code);
    await again('вхід', code);

    /* --- вихід --- */
    await page.eval('localStorage.clear(); sessionStorage.clear()');
    code = await buyCard(s, price * 2);
    await ready(s, { code });
    await slow(5000);
    await press(page);
    await sleep(700);
    await two.eval(`new Promise((ok, no) => {
      const r = indexedDB.open('firebaseLocalStorageDb', 1);
      r.onsuccess = () => { const tx = r.result.transaction('firebaseLocalStorage', 'readwrite'); tx.objectStore('firebaseLocalStorage').clear(); tx.oncomplete = () => { r.result.close(); ok(1); }; };
      r.onerror = () => no(r.error);
    })`);
    await stopped('вихід', code);
    /* Код був із її кабінету — разом із нею й пішов. Друге натискання —
       звичайна оплата карткою, а відкладене першим вертається. */
    await page.waitText('кабінеті, з якого вже вийшли');
    t.ok('вихід: коду на екрані немає', !(await page.has(code)) && !(await page.has('До сплати')));
    t.eq('вихід: і в сховищі', await page.eval("localStorage.getItem('reyter:gift')"), null);
    await press(page);
    await page.waitUrl(s.bank.url, 30_000);
    const bill = s.bank.invoice((await page.url()).split('/').pop());
    t.eq('вихід, друге натискання: у банку повна сума', bill.amount, price * 100);
    await page.click('Оплатити');
    await page.waitText('Оплату отримано');
    await sleep(800);
    const free = await cert(s, code);
    t.eq('вихід: сертифікат цілий, нічого не відкладено', [free.left, free.held].join(), [price * 2, 0].join());
    t.eq('вихід: замовлення одне', (await s.db.list('orders')).filter((o) => o.num === bill.reference).length, 1);
    t.eq('вихід: сплачений рахунок один', s.bank.byOrder(bill.reference).filter((x) => x.status === 'success').length, 1);
    await two.kill();

    /* --- сесія ще відновлюється, а кнопку вже натиснули ---
       В окремому браузері: зʼєднань до емулятора щонайбільше шість, їх
       тримають і покинуті сторінки, і запис чекав у черзі пів хвилини.
       Справжня база — на HTTP/2, там такої межі немає. */
    const late = await s.person('пізня сесія', 'phone');
    code = await buyCard(s, price * 2);
    await late.login({ email: BUYER.email, uid: 'uid-buyer' });
    await late.always(`(() => {
      const real = IDBFactory.prototype.open, gate = new Promise((ok) => setTimeout(ok, 6000));
      IDBFactory.prototype.open = function (name, v) {
        if (name !== 'firebaseLocalStorageDb') return real.call(this, name, v);
        const fake = new EventTarget();
        gate.then(() => {
          const r = real.call(this, name, v);
          for (const type of ['success', 'error', 'upgradeneeded', 'blocked']) r.addEventListener(type, () => {
            Object.defineProperties(fake, { result: { configurable: true, get: () => r.result }, error: { configurable: true, get: () => r.error }, transaction: { configurable: true, get: () => r.transaction } });
            const e = new Event(type); fake['on' + type]?.(e); fake.dispatchEvent(e);
          });
        });
        return fake;
      };
    })()`);
    await late.open('/checkout');
    await late.eval(`(localStorage.setItem('reyter:cart', ${JSON.stringify(JSON.stringify([{ id: s.product.id, size: s.product.sizes[0], qty: 1 }]))}), localStorage.setItem('reyter:gift', ${JSON.stringify(JSON.stringify({ code, uid: 'uid-buyer', at: Date.now() }))}))`);
    await late.open('/checkout');
    await sleep(1500);
    t.ok('сесії ще немає — сертифіката на екрані теж', !(await late.has('Пошта вашого акаунта')) && !(await late.has('До сплати')));
    await late.waitText('До сплати', 20_000);
    t.ok('сертифікат зʼявився — сесія вже є', await late.has('Пошта вашого акаунта'));
    await fillCheckout({ ...s, page: late }, { shipNow: false });
    await press(late);
    await late.waitUrl('/thanks', 30_000).catch(() => {});
    t.ok('сесія відновилась: хибної зупинки немає', (await late.url()).includes('/thanks'), await late.url());
    await sleep(2500);
    const b = await books(s, code);
    t.eq('сесія відновилась: списань, сума, замовлень', [b.spent, b.sum, b.orders].join(), [1, price, 1].join());

    /* --- та сама відмова двічі поспіль --- */
    await page.eval('localStorage.clear(); sessionStorage.clear()');
    await ready(s);
    await page.eval(`(() => { new MutationObserver((l) => { for (const m of l) for (const n of m.addedNodes) if (n.parentElement?.closest('.cosec') && n.matches?.('[role=status]') && n.innerText.trim()) window.__said += 1; }).observe(document.body, { subtree: true, childList: true }); })()`);
    for (const [name, bad] of [['недописаний код', 'RG-4K7PM'], ['такого немає', 'RG-22222-22222']]) {
      // рахуємо від самої відмови: на зайнятому компʼютері вона йде довше
      const refused = async () => {
        await page.eval('window.__said = 0');
        await page.clickOn('.promo input + button');
        await until(`${name}: відмова`, () => page.eval('window.__said'));
        await sleep(700);
        return page.eval('window.__said');
      };
      await page.fill('.promo input', bad);
      await refused();
      t.eq(`${name} вдруге: відмову озвучено наново`, await refused(), 1);
    }
  }
};
