import { BUYER, askCard, flat, grn } from './steps.mjs';
import { sleep } from '../gift-steps.mjs';

/* Подарунок надіслали на пошту, а людина щойно зареєструвалась із
   паролем і пошти ще не підтвердила. */
export default {
  title: 'кабінет, непідтверджена пошта: підказка про сертифікат, далі картка без перезавантаження',
  size: 'phone',
  async run(s, t) {
    const { page, db } = s;
    const mail = 'novenka@example.com';
    const promo = { active: true, type: 'percent', value: 10, scope: 'all', usageLimit: 0, usedCount: 0, startsAt: '', endsAt: '', email: mail };
    await db.set('promos/NOVA10', promo);
    const gift = await askCard(s, 700, undefined, { who: 'other', via: 'email', at: mail, toName: 'Нова' });
    await s.bank.pay(gift.invoiceId);
    const cert = await t.until('сертифікат є', async () => (await s.worker.admin({ type: 'gift-list' })).certs.find((c) => c.orderNum === gift.num && c.code));
    // менеджер надіслав: адмінка каже це реєстрові разом із виписками
    await s.worker.admin({ type: 'pay-map', given: [gift.num] });

    await page.login({ email: mail, uid: 'uid-nova', name: 'Нова', verified: false });
    await page.open('/account?tab=promos');
    await page.waitText('Підтвердіть пошту');
    await page.waitText('На вашу пошту є подарунковий сертифікат');
    const text = flat(await page.text('main'));
    t.ok('ні коду, ні суми', !text.includes(cert.code) && !text.includes(grn(700)), text);
    await page.shotBoth('підказка');
    await page.click('Надіслати лист ще раз');
    await page.waitText('Лист надіслано');
    t.ok('лист ще раз: пішов', true);
    await page.shotBoth('лист ще раз');

    const back = () => page.eval("window.dispatchEvent(new Event('focus'))");
    await back();
    await sleep(1500);
    t.ok('ще не підтвердила: картки немає', !(await page.has(cert.code)));
    page.confirmMail();
    await page.eval('window.__same = true');
    await back();
    await page.waitText(cert.code, 15_000);
    t.ok('підтвердила: картка без перезавантаження', await page.eval('window.__same === true'));
    await page.waitText('NOVA10');
    await t.until('підказок більше немає', async () => !(await page.has('Підтвердіть пошту')) && !(await page.has('Надіслати лист')) && !(await page.has('На вашу пошту є')));
    await t.until('шапка: гроші', async () => flat(await page.text('.account__stats')).toLowerCase().includes('на сертифікатах ' + grn(700)));
    await page.shotBoth('підтвердила');
  }
};
