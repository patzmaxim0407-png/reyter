import { NP_PRICE } from '../carriers.mjs';
import { until } from '../procs.mjs';
import { buyCard, cert, enterCode, fillCheckout, goToBank, left, payCreate, putInCart, settled } from './steps.mjs';

export default {
  title: 'покинутий рахунок: бронь повертається, код діє в іншому замовленні',
  size: 'phone',
  async run(s, t) {
    const { page, bank, product } = s;
    const price = product.price;
    const code = await buyCard(s, 1000);

    await putInCart(s);
    await fillCheckout(s);
    await enterCode(s, code);
    await page.waitText('До сплати');
    t.eq('карткою лише доставка', (await settled(s)).due, NP_PRICE);
    const first = await goToBank(s);
    t.eq('гроші заброньовано', (await cert(s, code)).held, price);
    await page.click('Закрити');
    await page.waitUrl('/thanks');
    const seen = await s.worker.ask({ type: 'gift-check', code });
    t.eq('перевірка коду показує все, що є, разом із бронею', seen.left, 1000);

    // той самий код — в іншому замовленні: покинутий рахунок гаситься
    const other = await payCreate(s, { gift: code });
    t.eq('код закриває інше замовлення', [other.ok, other.covered, other.gift?.off].join(), `true,true,${price}`);
    t.eq('але до запису нічого не списано', (await cert(s, code)).spends.filter((x) => x.state === 'spent').length, 0);
    t.eq('записали — списано', (await s.worker.ask({ type: 'gift-take', orderNum: other.num, code })).ok, true);
    t.eq('старий рахунок погашено', bank.invoice(first.invoiceId).status, 'expired');
    t.eq('оплатити його вже не можна', await bank.pay(first.invoiceId), false);
    t.eq('на сертифікаті решта', await left(s, code), 1000 - price);

    // перша людина повернулась: сертифіката вистачає лише на частину
    const due = price - (1000 - price) + NP_PRICE;
    await page.open('/checkout');
    await page.click('Оплатити замовлення');
    await page.waitText(`Сума змінилась: до сплати ${due} грн`);
    t.ok('без згоди в банк не ведемо', (await page.url()).includes('/checkout'), await page.url());
    await page.shot('сума змінилась');
    const again = await goToBank(s, `Оплатити ${due} грн`);
    t.eq('рахунок на нову доплату', again.amount, due * 100);
    await page.click('Оплатити');
    await page.waitUrl('/thanks');
    await page.waitText('Оплату отримано');
    await until('доплату враховано', async () => (await cert(s, code)).held === 0);
    t.eq('на сертифікаті порожньо', await left(s, code), 0);

    /* --- інші кінці того самого рахунку --- */
    for (const [name, drop] of [
      ['строк минув', (inv) => bank.expire(inv.invoiceId)],
      ['картку відхилено', (inv) => bank.fail(inv.invoiceId)]
    ]) {
      const card = await buyCard(s, 600);
      const inv = await payCreate(s, { gift: card });
      t.eq(`${name}: забронювали`, await left(s, card), 0);
      drop(inv);
      const next = await payCreate(s, { gift: card });
      t.eq(`${name}: код знову діє`, next.gift?.off, 600);
      t.eq(`${name}: доплата за ним`, next.amount, price - 600);
    }

    const busy = await buyCard(s, 600);
    const paying = await payCreate(s, { gift: busy });
    bank.knobs.settle = 1500;
    const done = bank.pay(paying.invoiceId);
    const refused = await payCreate(s, { gift: busy });
    t.eq('поки банк думає, бронь не чіпаємо', [refused.ok, refused.reason].join(), 'false,empty');
    t.ok('і кажемо чому', /саме оплачують/.test(refused.error), refused.error);
    await done;
    bank.knobs.settle = 0;
    await t.until('той платіж пройшов', async () => (await cert(s, busy)).spends[0]?.state === 'spent');

    const spare = await buyCard(s, 600);
    bank.knobs.refuse = 'stand';
    const none = await payCreate(s, { gift: spare });
    t.eq('банк не дав рахунку — відмова', none.ok, false);
    t.eq('і гроші знову на сертифікаті', await left(s, spare), 600);
  }
};
