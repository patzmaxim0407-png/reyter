import { BUYER, codesIn, fillGift, giftToBank, grn } from './steps.mjs';
import { sleep } from '../gift-steps.mjs';

export default {
  title: 'кабінет: купив гостем, увійшов із тією поштою, токен іще старий',
  size: 'phone',
  async run(s, t) {
    const { page, db } = s;
    await db.set('promos/MINE10', { active: true, type: 'percent', value: 10, scope: 'all', usageLimit: 0, usedCount: 0, startsAt: '', endsAt: '', email: BUYER.email });
    await page.open('/gift');
    await fillGift(s, { kind: 'online', via: 'Telegram', amount: 800, toName: 'Тест', buyer: BUYER });
    const num = (await giftToBank(s)).reference;
    await page.open('/thanks?num=' + num);
    await sleep(2500);
    t.eq('не оплачено: про кабінет ні слова', await page.eval("document.querySelectorAll('.gift-cabinet').length"), 0);
    await s.bank.pay(num);
    await page.open('/thanks?num=' + num);
    await page.waitText(`Увійдіть із поштою ${BUYER.email}`);
    t.eq('на подяці коду немає', codesIn(await page.text()).length, 0);
    await page.shotBoth('подяка, гість');

    await page.login({ email: BUYER.email, uid: 'uid-buyer', name: BUYER.name, stale: true });
    await page.open('/account?tab=promos');
    await page.waitText(grn(800), 20_000);
    t.eq('куплене гостем — у кабінеті', (await page.eval("document.querySelectorAll('.wallet-pile > li').length")), 1);
    await page.waitText('MINE10');
    t.ok('старий токен оновлено: промокод теж видно', true);
    await page.shotBoth('кабінет після входу');
    await page.open('/en/account?tab=promos');
    await page.waitText('Gift cards');
    await page.waitText('No expiry date');
    await page.shotBoth('кабінет англійською');
  }
};
