import { ready } from '../gift-steps.mjs';

export default {
  title: 'після вдалого промокоду фокус на ньому, а не в полі сертифіката, після відмови — лишається',
  size: 'phone',
  async run(s, t) {
    const { page } = s;
    const at = () => page.eval("document.activeElement?.closest('.promo') ? document.activeElement.tagName : ''");
    await ready(s);
    await page.fill('.promo input', 'TENN');
    await page.click('Застосувати');
    await page.waitText('Промокод не знайдено');
    t.eq('відмова: курсор у полі', await at(), 'INPUT');
    await page.fill('.promo input', 'TEN');
    await page.click('Застосувати');
    await page.waitText('застосовано');
    await new Promise((r) => setTimeout(r, 400));
    t.eq('код діє: фокус на рядку коду, а не в полі сертифіката', await at(), 'DIV');
  }
};
