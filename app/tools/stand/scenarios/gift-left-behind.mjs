import { buyCard, cert, flat, goToBank } from './steps.mjs';
import { press, ready, sleep, spoil } from '../gift-steps.mjs';
import { until } from '../procs.mjs';

/* «Замовлення не передалось», а запис згодом доходить до бази сам. Людина
   тим часом оформила інакше — платити за покинуте не можна нікому. */
export default {
  title: 'покинута спроба: карткою, з правками, за добу — одна покупка, одна оплата',
  size: 'phone',
  limit: 400_000,
  async run(s, t) {
    const { page, db } = s;
    const price = s.product.price;
    // старий воркер замін не знає: тоді перевіряємо лише, що сайт не списує сам
    const knows = async (num) => (await s.worker.ask({ type: 'pay-paid', orderNum: num })).gone === true;
    const orders = () => db.list('orders');
    const spent = async (code) => (await cert(s, code)).spends.filter((x) => x.state === 'spent').map((x) => x.amount).join('+');
    const card = (num) => page.eval(`[...document.querySelectorAll('.order-card')].find((e) => e.innerText.includes(${JSON.stringify(num)}))?.innerText || ''`).then(flat);

    /** Бронь є, а відповіді бази немає; звʼязок вернувся — запис дійшов. */
    const leave = async (land = true) => {
      await page.open('/');
      await page.eval('localStorage.clear(); sessionStorage.clear()');
      await page.login({ email: 'member@example.com' });
      const code = await buyCard(s, price * 3);
      await ready(s, { code });
      const had = new Set((await orders()).map((o) => o.num));
      await page.mute(s.db.host);
      await spoil(page, 'order', 'cut', 1);
      await press(page);
      await page.waitText('Гроші на сертифікаті цілі', 40_000);
      const num = JSON.parse(await page.eval(`localStorage.getItem('reyter:gift-try')`)).num;
      const land_ = async () => {
        await page.mute(s.db.host, false);
        await until('запис дійде сам', async () => (await orders()).some((o) => !had.has(o.num) && o.num === num), { timeout: 90_000 });
      };
      if (land) await land_();
      return { code, num, land: land_ };
    };

    /** Кабінет: за покинуте нічого не взято й не просять. */
    const cabinet = async (name, { code, num }, want) => {
      for (let i = 0; i < 4; i++) {
        await page.open('/account?tab=orders');
        if (await page.waitText(num, 8000).then(() => true, () => false)) break;
      }
      await sleep(5000);
      t.eq(`${name}: із сертифіката списано`, await spent(code), want);
      const text = await card(num);
      if (await knows(num)) {
        t.ok(`${name}: у кабінеті — «під іншим номером», без оплати`, text.includes('під іншим номером') && !/Сплатити|Оплатити/.test(text), text);
        t.ok(`${name}: без крокоміра й обіцянок, «Повторити» є`, text.includes('Оформлено під іншим номером') && !/скоро підтвердимо|Пакуємо|Нове/i.test(text) && text.includes('Повторити'), text);
        const seen = JSON.parse(await page.eval(`JSON.stringify({
          cards: document.querySelectorAll('.order-card').length,
          moved: document.querySelectorAll('.tracker--moved').length,
          steps: [...document.querySelectorAll('.order-card')].filter((e) => e.querySelector('.tracker__step')).length,
          stat: Number(document.querySelector('.account__stat dd')?.innerText || 0)
        })`));
        t.ok(`${name}: решта карток і лічильник — без старого`, seen.moved > 0 && seen.steps === seen.cards - seen.moved && seen.stat === seen.steps, JSON.stringify(seen));
      } else {
        t.ok(`${name}: у кабінеті — кнопка із сумою, а не саме`, /Сплатити сертифікатом · \d/.test(text) && text.includes('не завершено'), text);
      }
      await page.shotBoth(name);
    };
    const toThanks = async (name, text) => {
      await page.waitUrl('/thanks', 40_000).catch((e) => t.ok(`${name}: ${e.message.split('\n')[0]}`, false));
      await page.waitText(text, 20_000);
    };
    const edit = async (comment) => {
      await page.fill('#coComment', comment);
      await sleep(300);
    };

    /* --- карткою; відповідь на перший рахунок загубилась --- */
    let a = await leave();
    await page.clickOn('.promo__remove');
    await page.waitGone('До сплати');
    await sleep(1500);
    await spoil(page, 'pay-create', 'lost', 1);
    await press(page);
    await page.waitText('Натисніть ще раз', 20_000);
    t.ok('карткою, відповіді немає: на формі', (await page.url()).includes('/checkout'));
    const inv = await goToBank(s);
    t.eq('карткою, вдруге: одразу банк, повна сума', inv.amount, price * 100);
    await page.click('Оплатити');
    await toThanks('карткою', 'Оплату отримано');
    t.eq('карткою: памʼять спроб забуто', await page.eval(`localStorage.getItem('reyter:gift-try')`), null);
    await cabinet('карткою', a, '');

    /* --- три правки, відповідь на другу загубилась; старий запис
       приходить у базу вже після третьої --- */
    a = await leave(false);
    await edit('Правка перша');
    await spoil(page, 'pay-create', 'lost', 1);
    await press(page);
    await page.waitText('двічі з сертифіката не спишеться', 20_000);
    await edit('Правка друга');
    await press(page);
    await a.land();
    await toThanks('три правки', 'Сплачено сертифікатом');
    await sleep(2500);
    const real = (await orders()).find((o) => o.customer?.comment === 'Правка друга');
    t.ok('три правки: у базі остання', !!real && !(await page.url()).includes(a.num));
    if (await knows(a.num)) {
      t.ok('три правки: магазинові сказано, замість чого', s.telegram.some((m) => m.text.includes(real.num) && m.text.includes(a.num)), JSON.stringify(s.telegram.slice(-2).map((m) => flat(m.text).slice(0, 300))));
    }
    await cabinet('три правки', a, String(price));

    /* --- повернулись за добу, нічого не міняли --- */
    a = await leave();
    await page.eval(`(() => { const m = JSON.parse(localStorage.getItem('reyter:gift-try')); m.at -= 25 * 3600000; localStorage.setItem('reyter:gift-try', JSON.stringify(m)); })()`);
    await press(page);
    await toThanks('за добу', 'Сплачено сертифікатом');
    await cabinet('за добу', a, String(price));

    /* --- покинуте оплатили з кабінету кнопкою, а потім знову натиснули
       «Підтвердити» в давній формі --- */
    a = await leave();
    for (let i = 0; i < 4; i++) {
      await page.open('/account?tab=orders');
      if (await page.waitText(a.num, 8000).then(() => true, () => false)) break;
    }
    await sleep(4000);
    t.eq('саме не списалось', await spent(a.code), '');
    await page.click('Сплатити сертифікатом');
    // решта карток теж «сплачено» — чекаємо саме цю
    await until('картка скаже «сплачено»', async () => (await card(a.num)).includes('Сплачено сертифікатом'), { timeout: 20_000 }).catch(() => {});
    t.eq('кнопкою — списалось', await spent(a.code), String(price));
    t.eq('і спробу забуто', await page.eval(`localStorage.getItem('reyter:gift-try')`), null);
  }
};
