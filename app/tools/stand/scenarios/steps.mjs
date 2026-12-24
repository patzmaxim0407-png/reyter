/* Кроки, спільні для сценаріїв: те, що робить кожен покупець. */
import { NP_PRICE } from '../carriers.mjs';
import { until } from '../procs.mjs';

export const BUYER = { name: 'Тест Стендовий', phone: '+380671112233', email: 'buyer@example.com' };

/** Картка товару → кошик → сторінка оформлення. */
export async function putInCart(s, product = s.product) {
  const { page } = s;
  await page.open('/p/' + product.id);
  await page.click('Додати в кошик');
  await page.click('Перейти в кошик');
  await page.click('Оформити замовлення');
  await page.waitUrl('/checkout');
}

/** Дочекатись, поки підсумок оформлення встоїться, і прочитати його.
 *  Після кожної зміни знижки сайт наново питає ціну доставки, і на
 *  мить сума на екрані без неї, хоча старе «94 грн» іще видно в
 *  інших місцях. Тому віримо не тексту, а арифметиці: «Разом» =
 *  товари − знижки + доставка, двічі поспіль. */
export async function settled(s, { shipNow = true } = {}) {
  let was = '';
  return until('сума з доставкою встоїться', async () => {
    const v = JSON.parse(await s.page.eval(`(() => {
      const rows = [...document.querySelectorAll('.checkout-summary > div')];
      const last = (e) => (e?.lastElementChild?.innerText || '').replace(/\\s/g, '');
      const num = (e) => { const m = /\\d+/.exec(last(e)); return m ? Number(m[0]) : null; };
      const at = rows.findIndex((e) => e.matches('.checkout-total')) + 1 || rows.length;
      const ship = rows.find((e) => e.matches('.checkout-ship'));
      return JSON.stringify({
        goods: num(rows.find((e) => /^(Сума товарів|Items total)/.test(e.innerText))),
        off: rows.slice(0, at).filter((e) => e.matches('.is-off')).reduce((n, e) => n + (num(e) || 0), 0),
        ship: /^(Безкоштовно|Free)$/.test(last(ship)) ? 0 : num(ship),
        total: num(rows.find((e) => e.matches('.checkout-total')) || rows.find((e) => e.matches('.sum'))),
        due: num(rows.find((e) => e.matches('.sum')))
      });
    })()`));
    const right = v.goods !== null && v.ship !== null && v.total === v.goods - v.off + (shipNow ? v.ship : 0);
    const same = right && was === JSON.stringify(v);
    was = right ? JSON.stringify(v) : '';
    return same && v;
  }, { every: 200 });
}

/** Контакти й відділення Нової Пошти у Львові. */
export async function fillCheckout(s, { buyer = BUYER, promo = '', shipNow = true } = {}) {
  const { page } = s;
  await page.fill('#coName', buyer.name);
  await page.fill('#coPhone', buyer.phone);
  await page.fill('#coEmail', buyer.email);
  // хто вже купував, бачить збережену адресу — вписуємо нову
  if (await page.has('Інша адреса')) await page.click('Інша адреса');
  await page.pick('#coCity', 'Льв', 'Львів');
  await page.pick('#coBranch', '', 'Відділення №1');
  // вибір «хто платить» зʼявляється разом із ціною
  await page.waitText(NP_PRICE + ' грн');
  await page.click(shipNow ? 'Оплачу разом із замовленням' : 'Оплачу у відділенні при отриманні');
  if (promo) {
    await page.fill('.promo input', promo);
    await page.clickOn('.promo input + button');
    await page.waitText('застосовано');
  }
  await settled(s, { shipNow });
}

/** «Онлайн оплата» → сторінка банку. Повертає рахунок. */
export async function goToBank(s, button = 'Онлайн оплата') {
  await s.page.click(button);
  await s.page.waitUrl(s.bank.url);
  return s.bank.invoice((await s.page.url()).split('/').pop());
}

/* ---------- Сертифікат ---------- */

const CODE = /RG-[0-9A-Z]{5}-[0-9A-Z]{5}/g;
/** Пробіли тисяч бувають нерозривні — для порівнянь зводимо до звичайних. */
export const flat = (text) => String(text ?? '').replace(/\s+/g, ' ');
export const grn = (n) => String(n).replace(/\B(?=(\d{3})+$)/g, ' ') + ' грн';
/** Чи є в повідомленні чи листі все назване. Пробіли не рахуємо:
 *  «1 144 грн» воркер пише нерозривними, а старіший — без них зовсім. */
export const says = (m, ...parts) => parts.every((p) => m.text.replace(/\s/g, '').includes(String(p).replace(/\s/g, '')));

/** Усі коди, що зустрічаються в чому завгодно; зразок RG-XXXXX-… не код. */
export const codesIn = (...what) => [...new Set(JSON.stringify(what).match(CODE) || [])].filter((x) => x !== 'RG-XXXXX-XXXXX');

/** Де код узагалі міг би засвітитись: база, Telegram, листи. */
export const everywhere = async (s) =>
  codesIn(await s.db.list('orders'), await s.db.list('tracking'), s.telegram, s.mails);

/** Сертифікат очима адмінки: за номером купівлі або кодом. */
export async function cert(s, key) {
  const r = await s.worker.admin({ type: 'gift-list' });
  return r.certs?.find((c) => c.orderNum === key || c.code === key) ?? null;
}
export const left = async (s, code) => (await cert(s, code)).left;

let seq = 10000;
export const buyNum = () => 'G-261224-' + ++seq;
export const orderNum = () => 'R-261224-' + ++seq;

/** Рахунок на електронний сертифікат повз сторінку; ще не оплачено. */
export async function askCard(s, nominal, num = buyNum(), more = {}) {
  const made = await s.worker.ask({
    type: 'gift-create', orderNum: num, nominal, kind: 'online', toName: 'Олена', who: 'self', via: 'email',
    at: BUYER.email, shipping: 0, buyer: BUYER, delivery: '', comment: '', lang: 'uk', meta: {}, ...more
  });
  if (!made.ok) throw new Error('сертифікат не продали: ' + made.error);
  return { num, ...made };
}

/** Готовий сертифікат: куплено, оплачено, код є. */
export async function buyCard(s, nominal, num, more) {
  const made = await askCard(s, nominal, num, more);
  await s.bank.pay(made.invoiceId);
  const c = await until('код народиться', async () => {
    const x = await cert(s, made.num);
    return x?.code && x;
  });
  return c.code;
}

/** Рахунок на замовлення повз сайт — той самий запит, що й з оформлення. */
export const payCreate = (s, { num = orderNum(), gift, qty = 1, shipping = 0, ...more } = {}) =>
  s.worker.ask({
    type: 'pay-create', orderNum: num, items: [{ id: s.product.id, size: s.product.sizes[0], qty }],
    shipping, email: BUYER.email, phone: BUYER.phone, lang: 'uk', ...(gift ? { gift } : {}), ...more
  }).then((r) => ({ num, ...r }));

/** Вписати код у поле «промокод або сертифікат». */
export async function enterCode(s, code) {
  await s.page.fill('.promo input', code);
  await s.page.clickOn('.promo input + button');
}

/** Форма купівлі: кому, що й куди. Нічого не натискає в кінці. */
export async function fillGift(s, { amount, toName, buyer, other, address, shipNow, via, at, kind = 'print' }) {
  const { page } = s;
  await page.click(kind === 'print' ? 'Друкований' : 'Електронний', { within: '.gift-form' });
  await page.fill('#giftAmount', String(amount));
  await page.fill('#giftToName', toName);
  if (buyer) {
    await page.fill('#giftName', buyer.name);
    await page.fill('#giftPhone', buyer.phone);
    await page.fill('#giftEmail', buyer.email);
  }
  await page.click(other ? 'Одразу тому, кому дарую' : 'Мені', { within: '.gift-form' });
  if (kind === 'print') {
    if (other) {
      await page.fill('#giftReceiverName', other.name);
      await page.fill('#giftReceiverPhone', other.phone);
    }
    if (address !== false) {
      await page.pick('#giftCity', 'Льв', 'Львів');
      await page.pick('#giftBranch', '', 'Відділення №1');
    }
    if (!other) await page.click(shipNow ? 'Сплачу зараз' : 'Сплачу при отриманні');
  } else {
    await page.click(via, { within: '.gift-form .ochips' });
    if (other) await page.fill(via === 'Пошта' ? '#giftAtEmail' : '#giftAtPhone', at);
  }
}

/** «Оплатити …» на /gift → сторінка банку. Повертає рахунок. */
export async function giftToBank(s) {
  await s.page.clickOn('.gift-form .btn--order');
  await s.page.waitUrl(s.bank.url);
  return s.bank.invoice((await s.page.url()).split('/').pop());
}

/** Від екрана до коду: сума та сама всюди, до оплати коду немає ніде,
 *  після — рівно один, і в Telegram є все, щоб його надіслати.
 *  tell — рядки, які мають бути в повідомленні з кодом. */
export async function giftPurchase(s, t, { name, nominal, fee, shipping = 0, tell }) {
  const { page, db, bank } = s;
  const sum = nominal + fee + shipping;
  const had = await everywhere(s);
  await until('кнопка назве суму', async () => flat(await page.text('.gift-form .btn--order')) === 'Оплатити ' + grn(sum)).catch(() => {});
  t.eq(`${name}: на кнопці`, flat(await page.text('.gift-form .btn--order')), 'Оплатити ' + grn(sum));
  t.eq(`${name}: у підсумку`, await page.money('.gift-form .checkout-summary .sum'), sum);
  await page.shotBoth(name);

  const pressed = Date.now();
  const inv = await giftToBank(s);
  const num = inv.reference;
  t.eq(`${name}: у рахунку`, inv.amount, sum * 100);
  /* Довше 8 с сайт бази не чекає й веде платити, а замовлення дописує,
     щойно людина повернеться. На перевантаженому компʼютері так і
     буває — тоді звіряємо його після оплати. */
  const slow = Date.now() - pressed > 8000;
  const checkOrder = async (when) => {
    const order = (await db.find('orders', 'num', num))[0];
    t.eq(`${name}: у базі, ${when}`, order?.total, sum);
    t.eq(`${name}: склад`, JSON.stringify([order?.customer?.giftBuy?.nominal, order?.customer?.giftBuy?.fee, order?.shipping || 0]), JSON.stringify([nominal, fee, shipping]));
    // хто повертався з банку, платить новим рахунком, а замовлення памʼятає перший
    if (bank.byOrder(num).length === 1) t.eq(`${name}: у замовленні цей рахунок`, order?.payInvoiceId, inv.invoiceId);
  };
  if (slow) t.note(`${name}: база відповідала довше 8 с, замовлення звіримо після оплати`);
  else await checkOrder('ще до банку');
  t.eq(`${name}: до оплати нового коду ніде немає`, (await everywhere(s)).length, had.length);
  t.eq(`${name}: і в реєстрі теж`, JSON.stringify([(await cert(s, num)).code, (await cert(s, num)).state]), '["","waiting"]');

  await page.click('Оплатити');
  await page.waitUrl('/thanks?num=' + num);
  await page.waitText('Оплату отримано');
  if (slow) {
    await until('замовлення дійде до бази', async () => (await db.find('orders', 'num', num)).length);
    await checkOrder('після повернення');
  }
  const said = await t.until(`${name}: Telegram з кодом`, () => s.telegram.find((m) => m.text.includes(num) && codesIn(m.text).length));
  const code = codesIn(said.text)[0];
  const text = flat(said.text);
  for (const part of ['Номінал: ' + grn(nominal), ...tell]) t.ok(`${name}: у Telegram «${part}»`, text.includes(part), text);
  t.eq(`${name}: код — саме цього сертифіката`, (await cert(s, num)).code, code);
  t.eq(`${name}: на балансі номінал`, await left(s, code), nominal);
  t.eq(`${name}: повідомлення з кодом одне`, s.telegram.filter((m) => m.text.includes(code)).length, 1);
  t.eq(`${name}: новий код рівно один`, (await everywhere(s)).length, had.length + 1);
  const open = [await db.find('orders', 'num', num), await db.list('tracking'), s.mails, await page.text(), await s.worker.ask({ type: 'pay-paid', orderNum: num })];
  t.eq(`${name}: покупцеві, у базу й у листи код не потрапив`, codesIn(open).length, 0);
  return { num, code, inv };
}
