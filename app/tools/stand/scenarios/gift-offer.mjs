import { BUYER, buyCard, enterCode, flat, goToBank, settled } from './steps.mjs';
import { press, ready, sleep, tally } from '../gift-steps.mjs';

/* Відповіді gift-mine і gift-keep — підставні, за spec-5.md: тут
   перевіряємо, як із ними поводиться форма. answer лежить у сховищі
   вкладки, там само — усе, про що питали. */
const FAKE = `{
  const real = window.fetch;
  window.fetch = async (url, init) => {
    let b = {};
    try { b = JSON.parse(init?.body || '{}'); } catch {}
    if (b.type !== 'gift-mine' && b.type !== 'gift-keep') return real(url, init);
    const asked = JSON.parse(sessionStorage.getItem('asked') || '[]');
    sessionStorage.setItem('asked', JSON.stringify([...asked, { ...b, page: performance.timeOrigin }]));
    const a = JSON.parse(sessionStorage.getItem('answer') || '{}');
    if (a.how === 'silent') return new Promise(() => {});
    if (a.how === 'broken') throw new TypeError('немає звʼязку');
    if (a.how === 'old') return Response.json({ ok: false, error: 'Невідомий запит' }, { status: 400 });
    if (b.type === 'gift-keep') {
      const cert = { code: b.code, nominal: 900, left: 900, state: 'active', toName: '', kind: 'online', paid: 1, mine: true };
      sessionStorage.setItem('answer', JSON.stringify({ ...a, certs: [...(a.certs || []), cert] }));
      return Response.json({ ok: true, cert });
    }
    if (a.wait) await new Promise((k) => setTimeout(k, a.wait));
    const digits = String(b.phone || '').replace(/\\D/g, '').slice(-9);
    return Response.json({ ok: true, verified: true, certs: b.idToken ? a.certs || [] : [], hint: digits && digits === a.phone ? 'phone' : '' });
  };
}`;

export default {
  title: 'свій сертифікат в оформленні: пропозиція, підказка за телефоном, мовчазний воркер',
  size: 'phone',
  async run(s, t) {
    const { page, db } = s;
    const price = s.product.price;
    await page.always(FAKE);
    const answer = (a, on = page) => on.eval(`sessionStorage.setItem('answer', ${JSON.stringify(JSON.stringify(a))}); sessionStorage.removeItem('asked')`);
    const asked = async (type) => JSON.parse(await page.eval("sessionStorage.getItem('asked') || '[]'")).filter((x, _, all) => x.type === type && x.page === all.at(-1).page);
    const cert = (code, left, more = {}) => ({ code, nominal: left, left, state: 'active', toName: 'Олена', kind: 'print', paid: 1, mine: true, ...more });
    const offered = () => page.eval("document.querySelectorAll('.gift-offer__cert button').length");
    const clean = () => page.eval("localStorage.removeItem('reyter:cart'); localStorage.removeItem('reyter:gift'); localStorage.removeItem('reyter:orders')");

    /* --- гість: телефон отримувача --- */
    let code = await buyCard(s, price * 2);
    await page.open('/checkout');
    await answer({ phone: BUYER.phone.slice(-9) });
    await ready(s);
    await page.waitText('На номер із кроку 1 є подарунковий сертифікат');
    await page.shotBoth('підказка за телефоном');
    await sleep(1500);
    const first = await asked('gift-mine');
    t.eq('гість: про номер питали раз', first.filter((x) => x.phone).length, 1);
    t.eq('гість: про пошту питали раз', first.filter((x) => x.email).length, 1);
    t.ok('гість: токена не слали', first.every((x) => !x.idToken));
    await page.fill('#coPhone', '+38067111223');
    t.ok('номер змінили: підказки одразу немає', !(await page.has('На номер із кроку 1 є')));
    await page.fill('#coPhone', '+380501112233');
    await sleep(1500);
    t.ok('інший номер: підказки немає', !(await page.has('На номер із кроку 1 є')));
    await page.fill('#coPhone', BUYER.phone);
    await page.waitText('На номер із кроку 1 є подарунковий сертифікат');
    t.eq('недописаний номер запиту не дає', (await asked('gift-mine')).filter((x) => x.phone).length, 3);
    await enterCode(s, code);
    await page.waitText('До сплати');
    t.ok('код застосовано: підказки немає', !(await page.has('На номер із кроку 1 є')));
    t.eq('гість: у кабінет нічого не додаємо', (await asked('gift-keep')).length, 0);
    await press(page);
    await page.waitUrl('/thanks', 20_000);
    await tally(s, t, 'гість із підказкою', code, [1, price, 1]);
    await clean();

    /* --- увійшла людина: два своїх, один у подарунок --- */
    await page.login();
    const big = await buyCard(s, price + 500);
    const small = await buyCard(s, 600);
    await page.open('/checkout');
    await answer({ certs: [cert(small, 600), cert('RG-22222-22222', 9000, { mine: false }), cert(big, price + 500), cert('RG-33333-33333', 700, { state: 'blocked' })] });
    await ready(s);
    await page.waitText('Ваш сертифікат');
    t.eq('пропонуємо два своїх', await offered(), 2);
    t.ok('подарунок для іншої не пропонуємо', !(await page.has('9 000')) && !(await page.has('RG-22222')));
    t.ok('сам не застосувався', !(await page.has('До сплати')));
    const near = flat(await page.text('.gift-offer'));
    t.ok('сказано, на скільки вистачить', near.includes('лишиться 500 грн') && near.includes('Зменшить суму на 600 грн'), near);
    await page.shotBoth('пропозиція');
    await page.clickOn('.gift-offer button');
    await page.waitText('До сплати');
    t.eq('тап: більший сертифікат закрив усе', (await settled(s, { shipNow: false })).due, 0);
    t.eq('тап: рядка пропозиції немає', await offered(), 0);
    await page.clickOn('.promo__remove');
    await page.waitGone('До сплати');
    t.eq('прибрали: пропозиція вернулась', await offered(), 2);
    t.eq('свій удруге в кабінет не додаємо', (await asked('gift-keep')).length, 0);
    t.eq('увійшла людина: одне питання', (await asked('gift-mine')).length, 1);
    await page.clickOn('.gift-offer button');
    await page.waitText('До сплати');
    await press(page);
    await page.waitUrl('/thanks', 20_000);
    await tally(s, t, 'тап і оплата', big, [1, price, 1]);
    await clean();

    /* --- увійшла, код вписала руками --- */
    code = await buyCard(s, price);
    await page.open('/checkout');
    await answer({});
    await ready(s, { code });
    await sleep(500);
    t.eq('код руками: тихо додано в кабінет раз', (await asked('gift-keep')).map((x) => x.code).join(), code);
    await page.clickOn('.promo__remove');
    await page.waitText('Ваш сертифікат');
    t.ok('прибрали введений: його й пропонуємо', true);
    await clean();

    /* --- воркер мовчить, зламався, старий: щоразу нова людина, бо зʼєднань
       до бази в одного браузера лише шість, і їх тримають покинуті сторінки --- */
    for (const how of ['silent', 'broken', 'old']) {
      const own = await s.person(how, 'phone');
      await own.always(FAKE);
      await own.login();
      await own.open('/checkout');
      await answer({ how }, own);
      const at = Date.now();
      await ready({ ...s, page: own });
      const had = new Set((await db.list('orders')).map((o) => o.num));
      const inv = await goToBank({ ...s, page: own });
      t.eq(`${how}: рахунок звичайний`, inv.amount, price * 100);
      t.eq(`${how}: замовлень додалось`, (await db.list('orders')).filter((o) => !had.has(o.num)).length, 1);
      t.note(`${how}: від відкриття до банку ${Date.now() - at} мс`);
      await own.kill();
    }
  }
};
