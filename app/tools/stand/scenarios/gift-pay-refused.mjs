import { NP_PRICE } from '../carriers.mjs';
import { buyCard, buyNum, enterCode, fillCheckout, goToBank, left, payCreate, putInCart, settled } from './steps.mjs';

export default {
  title: 'сертифікат не приймають: хибний, заблокований, заблокований чи витрачений, поки заповнювали форму',
  size: 'phone',
  async run(s, t) {
    const { page, db, product } = s;
    const full = product.price + NP_PRICE;
    const num = buyNum();
    const code = await buyCard(s, 600, num);
    const lock = (op) => s.worker.admin({ type: 'gift-set', op, orderNum: num, note: 'перевірка' });

    await putInCart(s);
    await fillCheckout(s);
    for (const [name, typed, says] of [
      ['недописаний', 'RG-2345', 'набрано не повністю'],
      ['неіснуючий', 'RG-22222-22222', 'Такого сертифіката немає']
    ]) {
      await enterCode(s, typed);
      await page.waitText(says);
      t.eq(`${name}: сума повна`, (await settled(s)).due, full);
    }

    t.ok('адмінка заблокувала', (await lock('block')).ok);
    await enterCode(s, code);
    await page.waitText('Цей сертифікат заблоковано');
    t.eq('заблокований: сума повна', (await settled(s)).due, full);
    await page.shot('заблокований');

    /* --- блокують, коли код уже на екрані --- */
    t.ok('адмінка розблокувала', (await lock('unblock')).ok);
    await enterCode(s, code);
    await page.waitText('До сплати');
    t.eq('розблокований діє', (await settled(s)).due, full - 600);
    await lock('block');
    await page.click('Онлайн оплата');
    await page.waitText('Сертифікат знято');
    t.ok('у банк на повну суму не повели', (await page.url()).includes('/checkout'), await page.url());
    t.eq('замовлення не записано', (await db.list('orders')).length, 0);
    t.eq('рахунку немає', s.bank.byOrder(num).length + s.bank.invoices.size, 2);
    t.eq('на екрані повна сума', (await settled(s)).due, full);
    await page.shot('знято під час оплати');

    /* --- частину витратили деінде, поки форма відкрита --- */
    await lock('unblock');
    await enterCode(s, code);
    await page.waitText('До сплати');
    await settled(s);
    const other = await s.worker.admin({ type: 'gift-set', op: 'apply', orderNum: 'R-261224-00001', code, want: 400 });
    t.ok('адмінка списала 400 грн за інше замовлення', other.ok, JSON.stringify(other));
    await page.click('Онлайн оплата');
    await page.waitText('Сума змінилась');
    t.ok('без згоди в банк не ведемо', (await page.url()).includes('/checkout'), await page.url());
    t.eq('нова доплата на екрані', (await settled(s)).due, full - 200);
    await page.shot('сума змінилась');
    const inv = await goToBank(s);
    t.eq('після згоди рахунок на неї ж', inv.amount, (full - 200) * 100);
    t.eq('живий рахунок один', s.bank.byOrder(inv.reference).filter((x) => x.status === 'created').length, 1);
    t.eq('замовлення одне', (await db.list('orders')).length, 1);
    await page.click('Оплатити');
    await page.waitText('Оплату отримано');
    t.eq('на сертифікаті порожньо', await left(s, code), 0);

    const twice = await payCreate(s, { gift: code });
    t.eq('воркер теж каже «порожньо»', [twice.ok, twice.giftError, twice.reason].join(), 'false,true,empty');
  }
};
