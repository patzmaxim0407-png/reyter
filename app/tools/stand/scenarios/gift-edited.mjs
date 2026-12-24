import { BUYER, buyCard, cert } from './steps.mjs';
import { press, ready, sleep, spoil } from '../gift-steps.mjs';

export default {
  title: 'відповідь загубилась → виправили отримувача чи телефон → натиснули ще раз',
  size: 'phone',
  async run(s, t) {
    const { page, db } = s;
    const price = s.product.price;
    const lose = async (buyer) => {
      await page.open('/');
      await page.eval('localStorage.clear(); sessionStorage.clear()');
      const code = await buyCard(s, price); // рівно на одну річ: гроші тримає перша спроба
      await ready(s, { code, buyer });
      await page.mute(s.db.host);
      await spoil(page, 'order', 'cut', 1);
      await press(page);
      await page.waitText('Гроші на сертифікаті цілі', 40_000);
      await page.mute(s.db.host, false);
      await sleep(4000);
      return code;
    };
    for (const [name, buyer, fix] of [
      ['отримувач', { ...BUYER, name: 'Тест Помилковий' }, ['#coName', 'Тест Правильний']],
      ['телефон', { ...BUYER, phone: '+380671112234' }, ['#coPhone', BUYER.phone]]
    ]) {
      const code = await lose(buyer);
      await page.fill(...fix);
      await page.fill('#coComment', 'Передзвоніть перед відправкою');
      await press(page);
      const there = await page.waitUrl('/thanks', 40_000).then(() => true, () => false);
      t.ok(`${name}: виправлене замовлення прийнято`, there, there ? '' : await page.text('.promo__hint, [role=alert]'));
      if (!there) continue;
      const num = new URL(await page.url()).searchParams.get('num');
      await sleep(2500);
      const o = (await db.find('orders', 'num', num))[0];
      t.eq(`${name}: у базі виправлене`, [o?.customer.name, o?.customer.phone, o?.customer.comment].join('|'), [name === 'отримувач' ? 'Тест Правильний' : BUYER.name, BUYER.phone, 'Передзвоніть перед відправкою'].join('|'));
// документів два (перша спроба дійшла сама), а списання одне — і саме за цей номер
      const spent = (await cert(s, code)).spends.filter((x) => x.state === 'spent').map((x) => x.orderNum + ' ' + x.amount).join();
      t.eq(`${name}: списано раз, за виправлене`, spent, num + ' ' + price);
    }
  }
};
