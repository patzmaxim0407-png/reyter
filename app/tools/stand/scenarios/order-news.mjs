/* Покупець натиснув «Онлайн оплата» й тієї ж миті опинився в банку.
   Чи дійшли до магазину «НОВЕ ЗАМОВЛЕННЯ», лист, відстеження й
   лічильник промокоду — за різної мережі й різної швидкості пошти.

     NEWS_NET=50,200,600     мережа туди й назад до воркера й бази, мс
     NEWS_SLOW=300,1000,3000 скільки відповідають Telegram і пошта, мс
     NEWS_N=4                замовлень на кожне поєднання
     NEWS_NO_KEEPALIVE=1     браузер, що keepalive не вміє */
import { BUYER, fillCheckout, putInCart } from './steps.mjs';

const list = (name, usual) => (process.env[name] || usual).split(',').map(Number);
const NET = list('NEWS_NET', '50,200,600');
const SLOW = list('NEWS_SLOW', '300,1000,3000');
const N = list('NEWS_N', '4')[0];
const middle = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];

export default {
  title: 'покупець іде в банк миттєво, а Telegram і пошта ще думають',
  size: 'phone',
  limit: 1_500_000,
  async run(s, t) {
    const { page, db, bank, worker } = s;
    bank.knobs.pageDelay = 0;
    const all = [];
    let before = 0;
    for (const net of NET) for (const slow of SLOW) {
      const row = { net, slow, nums: [], ms: [], track: 0, used: 0 };
      for (let i = 0; i < N; i++) {
        db.line.latency = 0;
        worker.link.latency = 0;
        await putInCart(s);
        await fillCheckout(s, { promo: 'TEN' });
        worker.out.slow.telegram = worker.out.slow.resend = slow;
        db.line.latency = worker.link.latency = net;
        if (process.env.NEWS_NO_KEEPALIVE) {
          await page.eval('{const real = window.fetch; window.fetch = (u, i) => real(u, i && { ...i, keepalive: false });}');
        }
        const pressed = Date.now();
        await page.click('Онлайн оплата');
        /* Сайт сам не чекає бази довше за 8 с на спробу. */
        await page.waitUrl(bank.url, 60_000);
        const inv = bank.invoice((await page.url()).split('/').pop());
        row.nums.push(inv.reference);
        row.ms.push(bank.opened.find((x) => x.invoiceId === inv.invoiceId).at - pressed);
        // усе, що ще живе, хай дійде: чекаємо довше за найповільнішого
        await new Promise((r) => setTimeout(r, slow + net * 2 + 700));
        /* Недописане в базу Firestore тримає в браузері й дошле, коли
           людина вернеться на сайт. Тому рахуємо й те, що є ЗАРАЗ,
           поки вона в банку: дехто не вернеться. */
        const found = await db.find('orders', 'num', inv.reference);
        const order = found[0];
        const tracks = await Promise.all(found.map((o) => db.get('tracking/' + o.trackKey)));
        if (order && tracks.every(Boolean)) row.track += 1;
        const now = (await db.get('promos/TEN')).usedCount;
        if (now === before + 1) row.used += 1;
        before = now;
        if (row.ms.at(-1) > 9000) {
          t.note(`довго (${row.ms.at(-1)} мс) №${inv.reference}: у базі ${order ? 'є' : 'НЕМАЄ'}, воркер чув: ` +
            worker.link.calls.slice(-4).map((c) => c.method + ' ' + c.type).join(', '));
        }
      }
      all.push(row);
    }
    db.line.latency = 0;
    const orders = await db.list('orders');
    const count = (nums, has) => nums.filter(has).length;
    /* Номер — дата й три випадкові цифри: серед тридцяти шести замовлень
       два однакові трапляються майже через раз. Тож новин із номером має
       бути рівно стільки, скільки замовлень із ним: менше — загубилась,
       більше — прийшла двічі. */
    const taken = all.flatMap((r) => r.nums);
    const same = (n) => count(taken, (x) => x === n);
    const total = { orders: 0, telegram: 0, mail: 0, track: 0, used: 0 };
    let twice = 0;
    t.note('мережа / Telegram і пошта: замовлень · у базі · Telegram · листів · відстежень · лічильник · до банку, мс');
    for (const { net, slow, nums, ms, track, used } of all) {
      const tg = (n) => s.telegram.filter((m) => m.text.includes('НОВЕ ЗАМОВЛЕННЯ №' + n)).length;
      const mail = (n) => s.mails.filter((m) => m.to === BUYER.email && m.subject.includes(n)).length;
      const got = {
        orders: count(nums, (n) => count(orders, (o) => o.num === n) >= same(n)),
        telegram: count(nums, (n) => tg(n) >= same(n)),
        mail: count(nums, (n) => mail(n) >= same(n)),
        track,
        used
      };
      twice += count(nums, (n) => tg(n) > same(n) || mail(n) > same(n));
      for (const k of Object.keys(total)) total[k] += got[k];
      t.note(`${net} / ${slow}: ${nums.length} · ${got.orders} · ${got.telegram} · ${got.mail} · ${got.track} · ${got.used} · ${middle(ms)} (${Math.min(...ms)}–${Math.max(...ms)})`);
    }
    const twins = [...new Set(taken.filter((n) => same(n) > 1))];
    if (twins.length) t.note('номер збігся у різних замовлень: ' + twins.join(', '));
    const want = all.length * N;
    const asked = worker.link.calls.filter((c) => c.type === 'order');
    t.note(`запитів «замовлення» до воркера: ${asked.length}, клієнт пішов до відповіді: ${asked.filter((c) => c.left).length}, обірвано на півдорозі: ${worker.out.cut.length}`);
    t.eq('замовлень у базі', total.orders, want);
    t.eq('«НОВЕ ЗАМОВЛЕННЯ» у Telegram', total.telegram, want);
    t.eq('листів покупцеві', total.mail, want);
    t.eq('записів для відстеження', total.track, want);
    t.eq('лічильник промокоду', total.used, want);
    t.eq('нічого не прийшло двічі', twice, 0);
  }
};
