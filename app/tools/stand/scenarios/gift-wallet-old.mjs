import { sleep } from '../gift-steps.mjs';

export default {
  title: 'кабінет: воркер про сертифікати ще не чув — усе як було',
  size: 'phone',
  worker: 'old',
  async run(s, t) {
    const { page, db } = s;
    const email = 'olena@example.com';
    await db.set('promos/OLENA10', { active: true, type: 'percent', value: 10, scope: 'all', usageLimit: 0, usedCount: 0, startsAt: '', endsAt: '', email });
    await page.login({ email, uid: 'uid-olena', name: 'Олена' });
    await page.open('/account?tab=promos');
    await page.waitText('OLENA10');
    await sleep(2500);
    t.ok('жодних нарікань', !(await page.has('не завантажились')) && !(await page.has('Підтвердіть пошту')) && !(await page.has('Якщо вам подарують')), await page.text('.account__panel'));
    await page.click('Додати подарунковий сертифікат');
    await page.fill('.wallet-form input', 'RG-22222-22222');
    await page.clickOn('.wallet-form button');
    await page.waitText('Не вдалося перевірити код');
    t.ok('Telegram мовчить', !s.telegram.length);
  }
};
