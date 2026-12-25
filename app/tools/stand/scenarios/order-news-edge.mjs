/* Те саме повідомлення, коли щось іде не так: без пошти, без рахунку,
   база відмовила, Telegram із поштою зависли, замовлення довжелезне. */
import { BUYER, fillCheckout, goToBank, putInCart } from './steps.mjs';

const nap = (ms) => new Promise((r) => setTimeout(r, ms));

export default {
  title: 'нове замовлення: без пошти, без рахунку, без бази, із завислою поштою',
  size: 'phone',
  limit: 600_000,
  async run(s, t) {
    const { db, bank, worker } = s;
    bank.knobs.pageDelay = 0;
    /* Кожне замовлення — нова людина. В одній вкладці покинуті сторінки
       лежать у кеші «назад-вперед» і тримають свої зʼєднання, а до
       емулятора їх шість на браузер (HTTP/1.1; у справжньої бази HTTP/2):
       десь на десятому замовленні запис у базу чекав би вічно. */
    let c = null;
    let people = 0;
    const next = async () => {
      await c?.page.close();
      c = { ...s, page: await s.person('покупець-' + ++people, 'phone') };
    };
    const news = (num) => s.telegram.filter((m) => m.text.includes('НОВЕ ЗАМОВЛЕННЯ №' + num));
    const letters = (num) => s.mails.filter((m) => m.to === BUYER.email && m.subject.includes(num));
    const timed = async () => {
      const pressed = Date.now();
      const inv = await goToBank(c);
      return { num: inv.reference, ms: bank.opened.find((x) => x.invoiceId === inv.invoiceId).at - pressed };
    };
    const send = async (prep = async () => {}, opts = {}) => {
      worker.out.slow.telegram = worker.out.slow.resend = 0;
      await next();
      await putInCart(c);
      await fillCheckout(c, opts);
      await prep();
      return timed();
    };

    /* --- усе швидко, сторінка вже прогріта --- */
    await send();
    const fast = [];
    for (let i = 0; i < 5; i++) fast.push((await send()).ms);
    fast.sort((a, b) => a - b);
    t.note(`усе швидко: до банку ${fast[2]} мс (${fast[0]}–${fast[4]})`);

    /* --- Telegram і пошта висять --- */
    const hung = [];
    let last = '';
    for (let i = 0; i < 3; i++) {
      const x = await send(async () => { worker.out.slow.telegram = worker.out.slow.resend = 6000; });
      hung.push(x.ms);
      last = x.num;
    }
    hung.sort((a, b) => a - b);
    t.note(`Telegram і пошта висять: до банку ${hung[1]} мс (${hung[0]}–${hung[2]})`);
    t.ok('зависла пошта тримає не довше за 1,5 с', hung[1] - fast[2] < 1800, `${hung[1]} проти ${fast[2]}`);
    await t.until('і новина все одно доходить', () => news(last).length === 1, 9000);

    /* --- пошта відмовила, Telegram живий --- */
    const noMail = await send(async () => { worker.out.fail.resend = 1; });
    await t.until('пошта відмовила: Telegram дійшов', () => news(noMail.num).length === 1);

    /* --- покупець без пошти --- */
    const quiet = await send(async () => {}, { buyer: { ...BUYER, email: 'none' } }).catch((e) => ({ why: e.message }));
    if (quiet.num) t.ok('хибна пошта не пройшла', false);
    t.ok('без справжньої пошти сайт у банк не веде', /електрон|email|пошт/i.test(await c.page.text()), quiet.why?.slice(0, 200));

    /* --- те саме повз форму: воркер без отримувача --- */
    const mails = s.mails.length;
    const r = await s.worker.ask({ type: 'order', orderNum: 'R-261224-90001', to: '', name: 'Без пошти', phone: BUYER.phone, items: [{ name: 'Річ', qty: 1, sum: '1 грн' }], total: '1 грн', subtotal: '1 грн', lang: 'uk' });
    t.ok('без пошти: Telegram є, листа немає', r.ok && news('R-261224-90001').length === 1 && s.mails.length === mails, JSON.stringify(r));

    /* --- банк не дав рахунку --- */
    bank.knobs.refuse = 'стенд: рахунку не буде';
    worker.out.slow.telegram = worker.out.slow.resend = 0;
    await next();
    await putInCart(c);
    await fillCheckout(c);
    await c.page.click('Онлайн оплата');
    await c.page.waitUrl('/thanks?num=');
    const lone = new URL(await c.page.url()).searchParams.get('num');
    await t.until('без рахунку: Telegram', () => news(lone).length === 1);
    await t.until('без рахунку: лист', () => letters(lone).length === 1);
    await t.until('без рахунку: відстеження', async () => {
      const o = (await db.find('orders', 'num', lone))[0];
      return o && db.get('tracking/' + o.trackKey);
    });
    bank.knobs.refuse = '';

    /* --- база відмовила --- */
    const at = db.rules.indexOf('match /orders/{');
    const from = db.rules.indexOf('allow create', at);
    const to = db.rules.indexOf(';', from);
    const lost = await send(async () => { await db.setRules(db.rules.slice(0, from) + 'allow create: if false' + db.rules.slice(to)); });
    t.eq('база відмовила: замовлення в ній немає', (await db.find('orders', 'num', lost.num)).length, 0);
    await t.until('база відмовила: Telegram дійшов', () => news(lost.num).length === 1);
    await t.until('база відмовила: лист дійшов', () => letters(lost.num).length === 1);
    t.note(`база відмовила: до банку ${lost.ms} мс`);
    await db.setRules();

    /* --- довжелезне замовлення: понад 64 КБ keepalive браузер не шле --- */
    for (const [name, size] of [['55 КБ', 27_000], ['90 КБ', 45_000]]) {
      worker.out.slow.telegram = worker.out.slow.resend = 0;
      await next();
      await putInCart(c);
      await fillCheckout(c);
      await c.page.fill('#coComment', 'ж'.repeat(size));
      worker.out.slow.telegram = 300;
      worker.link.latency = 200;
      const x = await timed();
      worker.link.latency = 0;
      await t.until(`коментар на ${name}: Telegram дійшов`, () => news(x.num).length === 1);
    }
    await nap(500);
    const nums = (await db.list('orders')).map((o) => o.num);
    // номер у різних замовлень може збігтися: новин — скільки замовлень із ним
    const same = (n) => nums.filter((x) => x === n).length;
    t.eq('кожна новина — рівно раз', nums.filter((n) => news(n).length !== same(n)).length, 0);
  }
};
