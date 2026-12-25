import { giftPurchase, BUYER, buyCard, cert, fillGift, flat, giftToBank, grn, left, payCreate } from './steps.mjs';
import { sleep } from '../gift-steps.mjs';

export default {
  title: 'кабінет: сертифікати — куплений, витрачений, доданий кодом, чужий',
  size: 'phone',
  limit: 300_000,
  async run(s, t) {
    const { page, db } = s;
    const price = s.product.price;
    const olena = { email: 'olena@example.com', uid: 'uid-olena', name: 'Олена' };
    const buyer = { email: BUYER.email, uid: 'uid-buyer', name: BUYER.name };
    const promo = (code, email) => db.set('promos/' + code, { active: true, type: 'percent', value: 10, scope: 'all', usageLimit: 0, usedCount: 0, startsAt: '', endsAt: '', email });
    const cards = () => page.eval("[...document.querySelectorAll('.wallet-pile > li')].map((e) => e.dataset.code).join()");
    const card = async (code) => flat(await page.eval(`document.querySelector('[data-code="${code}"]')?.innerText || ''`));
    const stat = async () => flat(await page.eval("[...document.querySelectorAll('.account__stat--accent dd'), document.querySelector('#acctab-promos .account__tab-count')].map((e) => e?.innerText).join('|')"));
    const wallet = async () => {
      await page.open('/account?tab=promos');
      // список прийшов: доти кнопки або немає, або вона з бланками
      await t.until('список завантажився', () => page.eval("!!document.querySelector('.wallet__tool') && !document.querySelector('.is-ghost')"));
    };

    /* --- купила собі, увійшовши --- */
    await promo('OLENA10', olena.email);
    await page.login(olena);
    await page.open('/gift');
    await fillGift(s, { kind: 'online', via: 'Telegram', amount: 1000, toName: 'Олена', buyer: { ...BUYER, name: 'Олена', email: olena.email } });
    const { code } = await giftPurchase(s, t, { name: 'собі', nominal: 1000, fee: 50, tell: [] });
    await page.waitText('Сертифікат уже у вашому кабінеті');
    await page.shotBoth('подяка, увійшла');
    await page.click('Відкрити «Мої знижки»');
    await page.waitUrl('/account?tab=promos');
    await page.waitText(code);
    t.ok('кабінет: повний залишок', (await card(code)).includes(grn(1000)), await card(code));
    await page.waitText('OLENA10');
    await t.until('шапка: знижка окремо, гроші окремо, на вкладці разом', async () => (await stat()) === `1|${grn(1000)}|2`);
    await page.shotBoth('кабінет, куплений собі');

    /* --- витратила частину --- */
    const order = await payCreate(s, { gift: code });
    t.ok('списали', (await s.worker.ask({ type: 'gift-take', orderNum: order.num, code })).ok);
    await wallet();
    await page.waitText(code);
    t.ok('кабінет: залишок менший', (await card(code)).includes(grn(1000 - price)), await card(code));
    t.eq('і той самий, що в реєстрі', await left(s, code), 1000 - price);

    /* --- «Застосувати»: порожній кошик — у каталог, повний — в оформлення --- */
    await page.click('Застосувати', { within: '.wallet-card' });
    await page.waitUrl('/#catalog');
    t.eq('код чекає оформлення', await page.eval("JSON.parse(localStorage.getItem('reyter:gift')).code"), code);
    await page.eval(`localStorage.setItem('reyter:cart', ${JSON.stringify(JSON.stringify([{ id: s.product.id, size: s.product.sizes[0], qty: 1 }]))})`);
    await wallet();
    await page.waitText(code);
    await page.click('Застосувати', { within: '.wallet-card' });
    await page.waitUrl('/checkout');
    await page.eval("localStorage.removeItem('reyter:gift')");

    /* --- воркер мовчить: промокоди живуть, грошей не ховаємо мовчки --- */
    const worker = new URL((await db.get('settings/public')).workerUrl).host;
    await page.mute(worker);
    await page.open('/account?tab=promos');
    await page.waitText('гроші на ньому цілі', 20_000);
    await page.waitText('OLENA10');
    t.ok('промокоди на місці', true);
    await page.shotBoth('воркер мовчить');
    await page.mute(worker, false);
    await page.click('Спробувати ще раз');
    await page.waitText(code);
    t.ok('скаргу прибрано', !(await page.has('гроші на ньому цілі')));

    /* --- «Застосувати» промокод: більше не каже «скопійовано» --- */
    await page.clickOn('.mypromo .btn--primary');
    await page.waitText('Промокод застосується під час оформлення');
    t.ok('без «скопійовано»', !(await page.has('Код скопійовано')));

    /* --- вийшла; зайшла інша людина --- */
    await page.click('Вийти');
    await page.waitGone(code);
    t.eq('вийшла: карток немає', await cards(), '');
    await page.login(buyer);
    await wallet();
    await sleep(1500);
    t.eq('чужа людина: порожньо', await cards(), '');
    t.ok('і чужого промокоду немає', !(await page.has('OLENA10')));
    await page.shotBoth('чужа людина');

    /* --- додала кодом --- */
    const other = await buyCard(s, 700);
    // куплений на пошту цієї ж людини — є і без коду
    await wallet();
    await page.waitText(other);
    await page.click('Додати сертифікат');
    await page.fill('.wallet-form input', 'RG-22222-22222');
    await page.clickOn('.wallet-form button');
    await page.waitText('Такого сертифіката немає');
    await page.fill('.wallet-form input', code.toLowerCase());
    await page.clickOn('.wallet-form button');
    await page.waitText('щойно додано');
    t.ok('додали: лежить зверху, відкритий', (await cards()).startsWith(code) && (await card(code)).includes(code), await cards());
    await t.until('фокус на ньому', () => page.eval("document.activeElement?.matches('.wallet-card')"));
    await page.shotBoth('додано кодом');
    await page.click('Додати сертифікат');
    await page.fill('.wallet-form input', code);
    await page.clickOn('.wallet-form button');
    await page.waitText('вже у вашому кабінеті');
    t.eq('той самий код удруге: другого папірця немає', (await cards()).split(',').filter((x) => x === code).length, 1);
    await page.shotBoth('вже є');
    await wallet();
    t.ok('додане лишилось після перезавантаження', (await cards()).includes(code));

    /* --- «Використати» на /gift, увійшовши --- */
    await page.login(olena);
    const third = await buyCard(s, 560);
    await page.open('/gift');
    await page.fill('#giftCode', third);
    await page.click('Перевірити');
    await page.waitText(grn(560), 10_000);
    await page.click('Використати', { within: '.gift-check' });
    await page.waitUrl('/#catalog');
    await wallet();
    await page.waitText(third);
    t.ok('використане на /gift — у кабінеті', (await cards()).includes(third));
    t.ok('і куплене раніше — теж', (await cards()).includes(code));
    await page.eval('localStorage.clear()');

    /* --- «Лише дізнатися залишок»: одразу поле, а не верх сторінки --- */
    const seen = () => page.eval("(() => { const r = document.querySelector('#gift-check input')?.getBoundingClientRect(); return !!r && r.top > 60 && r.bottom < innerHeight; })()");
    await page.login(olena);
    await wallet();
    await page.click('Додати сертифікат');
    await page.click('Лише дізнатися залишок');
    await page.waitUrl('/gift#gift-check');
    await sleep(1500);
    t.ok('із кабінету: поле залишку на екрані', await seen());
    await page.open('/robots.txt').catch(() => {});
    await page.open('/gift#gift-check');
    await sleep(1500);
    t.ok('за посиланням: поле залишку на екрані', await seen());
    await page.eval('localStorage.clear()');

    /* --- закритий --- */
    const sold = (await cert(s, third)).orderNum;
    await s.worker.admin({ type: 'gift-set', op: 'block', orderNum: sold, note: 'перевірка' });
    await wallet();
    await page.waitText('Сертифікат не діє');
    const closed = flat(await page.text('.wallet-off.is-closed'));
    t.ok('закритий: код і куди писати, платити ним нема чим', closed.includes(third) && closed.includes('Напишіть нам') && !(await cards()).includes(third) && !(await page.eval("!!document.querySelector('.wallet-off .btn')")), closed);

    /* --- іншій людині: про кабінет ні слова --- */
    await page.open('/gift');
    await fillGift(s, { kind: 'online', via: 'Пошта', at: 'ihor@example.com', other: { name: 'Ігор', phone: '+380501112233' }, amount: 600, toName: 'Ігор', buyer: { ...BUYER, email: olena.email } });
    await giftToBank(s);
    await page.click('Оплатити');
    await page.waitUrl('/thanks');
    await page.waitText('Робимо його вручну');
    await sleep(800);
    t.eq('подарунок іншому: про кабінет ні слова', await page.eval("document.querySelectorAll('.gift-cabinet').length"), 0);
  }
};
