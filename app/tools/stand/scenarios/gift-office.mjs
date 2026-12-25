import { sleep, spoil } from '../gift-steps.mjs';
import { boss, office } from '../office.mjs';
import { until } from '../procs.mjs';
import { BUYER, buyCard, cert, fillGift, giftToBank, orderNum, payCreate } from './steps.mjs';

/* День менеджера із сертифікатами: черга не радить надсилати недіюче, код
   із телефонної розмови не губиться плашкою, тривоги можна й дочитати, і
   закрити. На телефоні — так само, як на компʼютері. */
export default {
  title: 'адмінка: недіючий код, замовлення з дзвінка, зниклі купівлі',
  size: 'phone',
  limit: 700_000,
  async run(s, t) {
    const { page, bank, db } = s;
    await office(s);
    const a = await boss(s);
    const orderOf = async (num) => (await db.find('orders', 'num', num))[0];
    const status = async (num) => (await orderOf(num))?.status;
    const story = async (name, run) => {
      try { await run(); } catch (e) { t.ok(name + ': ' + e.message, false); }
    };
    const buttons = () => a.eval(`[...([...document.querySelectorAll('.a-ask')].find((x) => !x.hidden)?.querySelectorAll('.a-modal__foot button') ?? [])].map((b) => b.innerText.replace(/\\s+/g, ' ').trim()).join(' | ')`);
    /** Чи стоїть код (номер, сума) у заголовку цілим: один рядок, нічого за краєм. */
    const titleWhole = (what) => a.eval(`(() => {
      const h = [...document.querySelectorAll('.a-ask')].find((x) => !x.hidden)?.querySelector('h3');
      if (!h) return 'вікна немає';
      const walk = document.createTreeWalker(h, NodeFilter.SHOW_TEXT);
      for (let n; (n = walk.nextNode()); ) {
        const at = n.data.replace(/\\s/g, ' ').indexOf(${JSON.stringify(what)});
        if (at < 0) continue;
        const r = document.createRange(); r.setStart(n, at); r.setEnd(n, at + ${what.length});
        const lines = new Set([...r.getClientRects()].map((x) => Math.round(x.top))).size, b = r.getBoundingClientRect(), box = h.getBoundingClientRect();
        return lines === 1 && b.right <= box.right + 1 && b.right <= innerWidth && h.scrollWidth <= h.clientWidth + 1 ? 'цілий' : 'рядків ' + lines + ', край ' + Math.round(b.right) + ' із ' + Math.round(box.right);
      }
      return 'немає в заголовку: ' + h.innerText;
    })()`);
    const everyWidth = async (name, ...parts) => {
      for (const px of [320, 390, 1440]) {
        await a.width(px, px < 700 ? 780 : 900);
        await sleep(250);
        for (const x of parts) t.eq(`${name}, ${px}: «${x}» у заголовку`, await titleWhole(x), 'цілий');
      }
    };

    const start = async (kind, amount, toName) => {
      await page.open('/gift');
      await page.eval('localStorage.clear(); sessionStorage.clear()');
      await page.open('/gift');
      await fillGift(s, { kind, amount, toName, buyer: BUYER, via: 'Пошта' });
      const { reference } = await giftToBank(s);
      await until('купівля в базі', () => status(reference), { timeout: 20_000 });
      return reference;
    };
    const row = (num) => a.eval(`([...document.querySelectorAll('.aq-item')].find((e) => e.innerText.includes(${JSON.stringify(num)}))?.innerText ?? 'рядка немає').replace(/\\s+/g, ' ')`);
    const rowClick = (num, text) => a.eval(`[...[...document.querySelectorAll('.aq-item')].find((e) => e.innerText.includes(${JSON.stringify(num)})).querySelectorAll('button')].find((b) => b.innerText.trim() === ${JSON.stringify(text)}).click()`);
    const queue = async () => { await a.open('/admin/orders'); await a.waitText('Зібрати й відправити', 30_000); await sleep(4000); };

    /* --- 1. Гроші повернули або ще не заплатили --- */
    await story('черга', async () => {
      const gone = await start('online', 1000, 'Марко');
      await page.click('Оплатити');
      await page.waitUrl('/thanks', 20_000);
      await until('код', async () => (await cert(s, gone))?.code, { timeout: 20_000 });
      await a.card(gone);
      await until('підтвердилось саме', async () => (await status(gone)) === 'confirmed', { timeout: 20_000 });
      await a.click('Повернути кошти');
      let q = await a.answer('Повернути', { input: '' });
      await until('вікно після повернення', async () => (await a.asked()).includes('Кошти повертаються'), { timeout: 20_000 });
      t.eq('повідомлення має одну кнопку', await buttons(), 'Зрозуміло');
      await a.shotBoth('повідомлення');
      await a.answer('Зрозуміло');
      await until('закрито', async () => (await cert(s, gone)).state === 'blocked', { timeout: 20_000 });

      const wait = await start('print', 700, 'Олена');
      await queue();
      await a.shotBoth('черга');
      let r = await row(gone);
      t.ok('повернуте: черга каже скасувати, а не надіслати', r.includes('гроші повернуто — скасуйте замовлення') && !r.includes('Надіслати сертифікат'), r);
      r = await row(wait);
      t.ok('неоплачене: нічого не надсилати', r.includes('чекає оплати — нічого не надсилайте'), r);
      await rowClick(wait, 'Підтвердити');
      q = await a.answer('Не підтверджувати', { shot: 'підтвердити-неоплачене' }).catch((e) => e.message);
      t.ok('неоплачене перепитує', q.includes('Після оплати замовлення підтвердиться саме'), q);
      await sleep(1500);
      t.eq('відмовились — лишилось новим', await status(wait), 'new');
      await rowClick(wait, 'Підтвердити');
      await a.answer('Усе одно підтвердити');
      await t.until('однаково підтвердили', async () => (await status(wait)) === 'confirmed');
      await sleep(2500);
      r = await row(wait);
      t.ok('підтверджене неоплачене: кнопка лише розкриває', r.includes('чекає оплати') && r.includes('Відкрити') && !r.includes('Надрукувати'), r);

      await a.card(wait);
      await a.status('shipped');
      q = await a.answer('Скасувати', { shot: 'друкований-відправлено' });
      t.ok('друкований у «Відправлено»: код ще не діє', q.includes('Код ще не діє') && q.includes('не оплачено'), q);
      /* Воркер закрив купівлю, поки картка була відкрита. */
      await a.eval(`(() => { const real = window.fetch; window.fetch = (u, i) => /"previousInvoiceId"/.test(String(i?.body)) ? Promise.resolve(new Response(JSON.stringify({ ok: false, reason: 'blocked', error: 'Це замовлення закрито. Напишіть нам — розберемось.' }))) : real(u, i); })()`);
      await a.click('Надіслати посилання на оплату');
      await a.answer('Надіслати');
      await t.until('«закрито» — словами для власника', () => a.has('хай покупець оформить новий'));
      t.ok('і без «напишіть нам»', !(await a.has('Напишіть нам')));

      await a.card(gone);
      t.ok('за повернуте посилання на оплату не пропонуємо', !(await a.whole()).includes('Надіслати посилання на оплату'));
      await a.status('done');
      q = await a.answer('Скасувати', { shot: 'повернуте-виконано' });
      t.ok('закрите названо закритим', q.includes('Сертифікат закрито: гроші за нього повернуто') && !q.includes('не оплачено'), q);

      await a.open('/admin/orders?q=G-');
      await until('обидві купівлі у списку', async () => (await row(gone)) !== 'рядка немає' && (await row(wait)) !== 'рядка немає', { timeout: 30_000 });
      await sleep(4000);
      await a.eval(`document.querySelector('.ao-bulk input').click()`);
      await sleep(400);
      await a.eval(`document.querySelector('.ao-bulk__st.st-shipped').click()`);
      q = await a.answer('Скасувати', { shot: 'гуртом' });
      t.ok('гуртом: поіменно, у кожного своя причина', q.includes('№' + gone) && q.includes('гроші повернуто') && q.includes('№' + wait) && q.includes('не оплачено'), q);
      t.eq('і нічого не змінилось', [await status(gone), await status(wait)].join(), 'confirmed,confirmed');
    });

    /* --- 1а. Esc закриває лише верхнє вікно --- */
    await story('Esc', async () => {
      const num = await start('print', 800, 'Ганна');
      const esc = async () => { await a.eval(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`); await sleep(500); };
      const window = () => a.eval(`[...document.querySelectorAll('.a-modal:not(.a-ask)')].some((x) => !x.hidden && x.getClientRects().length > 0)`);
      await a.card(num);
      /* Реєстр думає, а менеджер тим часом відкрив накладну й пише:
         питання про неоплачене лягає поверх неї. */
      await a.eval(`(() => { const real = window.fetch; window.fetch = async (u, i) => { if (/"gift-list"/.test(String(i?.body))) await new Promise((ok) => setTimeout(ok, 4000)); return real(u, i); }; })()`);
      await a.status('confirmed');
      await a.clickOn('.ao-ttn__make');
      await until('вікно накладної', window);
      await a.fill('.ttn-box input[maxlength="100"]', 'вписане руками');
      await until('питання поверх накладної', a.asked, { timeout: 10_000 });
      await sleep(300);
      await a.shot('питання-поверх-накладної');
      await esc();
      t.eq('Esc закриває питання', await a.asked(), '');
      t.eq('а накладна з уписаним лишається', (await window()) && (await a.eval(`document.querySelector('.ttn-box input[maxlength="100"]').value`)), 'вписане руками');
      await esc();
      t.ok('другий Esc закриває й накладну', !(await window()));
      t.eq('Esc — це «ні»', await status(num), 'new');

      const back = await start('print', 900, 'Ніна');
      await page.click('Оплатити');
      await page.waitUrl('/thanks', 20_000);
      await until('код', async () => (await cert(s, back))?.code, { timeout: 20_000 });
      bank.refund(bank.byOrder(back)[0].invoiceId);
      await until('закрито', async () => (await cert(s, back)).state === 'blocked', { timeout: 20_000 });
      await a.card(back);
      await a.clickOn('.ao-ttn__make');
      await until('вікно накладної', window);
      await sleep(500);
      const said = await a.text('.ttn-box');
      t.ok('накладна на повернутий: застереження у вікні', said.includes('гроші за нього повернуто') && said.includes('Надсилати покупцеві нічого'), said.slice(0, 300));
      await a.shotBoth('накладна-на-повернутий');
    });

    /* --- 2. Замовлення з дзвінка: код почули не так --- */
    await story('замовлення з дзвінка', async () => {
      const code = await buyCard(s, 5000);
      const typo = code.slice(0, -1) + (code.endsWith('7') ? '8' : '7');
      const make = async (name, gift) => {
        await a.open('/admin/orders');
        await sleep(4000);
        await a.click('+ Нове замовлення');
        await a.waitText('Створити замовлення');
        await a.fill('#noName', name);
        await a.fill('#noPhone', '+380501234567');
        await a.pick('.a-norow__product input', '', s.product.name);
        await sleep(400);
        await a.select('.a-norow__size select', s.product.sizes[0]);
        await a.fill('#noGift', gift);
        await a.click('Створити замовлення');
        return until('замовлення створено', async () => (await db.list('orders')).find((o) => o.customer?.name === name), { timeout: 20_000 });
      };
      const spent = async (num) => (await cert(s, code)).spends.filter((x) => x.orderNum === num && x.state === 'spent').reduce((n, x) => n + x.amount - x.returned, 0);

      const one = await make('Олег Дзвінок', typo);
      const bad = await until('вікно про відмову', a.asked, { timeout: 15_000 });
      t.ok('недочутий код: вікно, а не плашка', bad.includes('Замовлення №' + one.num + ' створено, але БЕЗ сертифіката'), bad);
      t.eq('у полі — той самий код', await a.eval(`document.querySelector('#askInput').value`), typo);
      await a.shotBoth('без-сертифіката');
      await everyWidth('без сертифіката', '№' + one.num);
      await a.answer('Спробувати ще раз');
      await sleep(2500);
      t.ok('знову не той — питає знову', (await a.asked()).includes('БЕЗ сертифіката'), await a.asked());
      await a.answer('Спробувати ще раз', { input: code });
      await until('питання про списання', async () => /^Списати/.test(await a.asked()), { timeout: 15_000 });
      const sum = one.subtotal - (one.discount || 0);
      await everyWidth('списати', code);
      await a.answer('Списати');
      await t.until('виправлений код списано', async () => (await spent(one.num)) === sum);
      await t.until('і записано в замовлення', async () => (await orderOf(one.num)).customer.gift?.code === code);

      /* Відповідь загубилась: «без сертифіката» було б неправдою. */
      const two = await make('Ірина Дзвінок', code);
      await until('питання про списання', async () => /^Списати/.test(await a.asked()), { timeout: 15_000 });
      await spoil(a, 'gift-set', 'lost');
      await a.answer('Списати');
      await until('вікно про обрив', async () => (await a.asked()).includes('створено'), { timeout: 20_000 });
      const lost = await a.asked();
      t.ok('обрив: «невідомо», а не «без сертифіката»', lost.includes('невідомо') && !lost.includes('БЕЗ'), lost);
      await a.answer('Спробувати ще раз');
      await t.until('записано те, що вже списано', async () => (await orderOf(two.num)).customer.gift?.off === sum);
      t.eq('і вдруге не списано', await spent(two.num), sum);

      const three = await make('Петро Дзвінок', typo);
      await a.answer('Лишити без сертифіката');
      await sleep(1500);
      t.eq('відмовились — вікна немає, сертифіката теж', JSON.stringify([await a.asked(), (await orderOf(three.num)).customer.gift ?? null]), '["",null]');
    });

    /* --- 3. Реєстр знає, а замовлення немає --- */
    await story('зниклі', async () => {
      const sent = await buyCard(s, 1100, undefined, { toName: 'Ніна' });
      const other = await buyCard(s, 1200, undefined, { toName: 'Тарас' });
      const used = await buyCard(s, 5000, undefined, { toName: 'Ганна' });
      for (const n of [600, 650, 750, 800]) await buyCard(s, n);
      const num = orderNum();
      await payCreate(s, { num, gift: used, phone: '+380501234567' });
      await s.worker.ask({ type: 'gift-take', orderNum: num, code: used });
      await until('списано', async () => (await cert(s, used)).spends.some((x) => x.orderNum === num && x.state === 'spent'), { timeout: 20_000 });
      // «зниклим» замовлення стає за десять хвилин
      await a.always(`{ const D = Date, off = 12 * 60000; class F extends D { constructor(...x) { x.length ? super(...x) : super(D.now() + off); } static now() { return D.now() + off; } } window.Date = F; }`);
      const red = async () => (await a.eval(`[...document.querySelectorAll('.gf-lost li')].map((e) => e.innerText).join(' || ')`)).replace(/\s+/g, ' ');
      const item = (code, button) => a.eval(`[...[...document.querySelectorAll('.gf-lost li')].find((e) => e.innerText.includes(${JSON.stringify(code)})).querySelectorAll('button')].find((b) => b.innerText.trim() === ${JSON.stringify(button)}).click()`);
      await a.size('phone');
      await a.certs(sent);
      await a.waitText('немає в базі', 20_000);
      await sleep(1500);
      await a.shotBoth('червоне');
      await a.size('phone');
      const text = await red();
      t.ok('чий телефон — підписано', text.includes('платили з номера …501234567 · сертифікат купували з ' + BUYER.phone), text);

      await item(sent, 'Показати сертифікат');
      await sleep(1500);
      const place = JSON.parse(await a.eval(`(() => { const e = [...document.querySelectorAll('article.gf-card')].find((x) => x.innerText.includes(${JSON.stringify(sent)})), b = e.getBoundingClientRect(); return JSON.stringify({ top: Math.round(b.top), h: innerHeight, focus: document.activeElement === e }); })()`));
      t.ok('«Показати» приводить до картки', place.top >= 0 && place.top < place.h / 2 && place.focus, JSON.stringify(place));

      await a.press(sent, 'Заблокувати');
      await until('вікно', a.asked);
      await a.shotBoth('заблокувати');
      await everyWidth('заблокувати', sent);
      await a.answer('Скасувати');
      await a.size('phone');

      await item(sent, 'Уже надіслано');
      const q = await a.answer('Уже надіслано', { shot: 'уже-надіслано' });
      t.ok('коротке питання', q.includes('Рядок зникне звідси'), q);
      await t.until('рядок зник', async () => !(await red()).includes(sent));
      t.ok('а сусідній лишився', (await red()).includes(other), await red());
      const c = await cert(s, sent);
      t.ok('реєстр записав', c.handed > 0 && c.state === 'active', JSON.stringify([c.handed, c.state]));

      /* Довга плашка: на всю ширину телефона, і встигаєш дочитати. */
      await sleep(3500);
      await spoil(a, 'gift-set', 'lost');
      await item(other, 'Уже надіслано');
      await a.answer('Уже надіслано');
      await until('плашка', () => a.eval(`!!document.querySelector('.toast')`), { every: 50, timeout: 15_000 });
      const from = Date.now();
      await sleep(500);
      await a.shot('довга-плашка');
      const box = JSON.parse(await a.eval(`(() => { const b = document.querySelector('.toast').getBoundingClientRect(); return JSON.stringify({ w: Math.round(b.width), of: innerWidth, bottom: Math.round(innerHeight - b.bottom) }); })()`));
      t.ok('плашка на ширину телефона, над меню', box.w > box.of * 0.85 && box.bottom >= 56, JSON.stringify(box));
      await until('плашка зникла', () => a.eval(`!document.querySelector('.toast')`), { every: 50, timeout: 15_000 });
      const live = (Date.now() - from) / 1000;
      t.ok('і стоїть довше за 5 с', live > 5 && live < 12, live.toFixed(1) + ' с');
    });
  }
};
