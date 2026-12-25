import { ready } from '../gift-steps.mjs';

export default {
  title: 'після вдалого промокоду фокус на ньому, а не в полі сертифіката, після відмови — лишається',
  size: 'phone',
  async run(s, t) {
    const { page, db } = s;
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

    /* --- найдовший код: переноситься, а сторінка лишається в екрані --- */
    const long = 'W'.repeat(24);
    await db.set('promos/' + long, { active: true, type: 'percent', value: 10, scope: 'all', usageLimit: 0, usedCount: 0, startsAt: '', endsAt: '' });
    await page.clickOn('.promo__remove');
    await page.fill('.promo input', long);
    await page.click('Застосувати');
    await page.waitText('застосовано');
    for (const w of [320, 390, 425]) {
      await page.width(w);
      await new Promise((r) => setTimeout(r, 200));
      t.eq(`${w}: код на 24 знаки не розпирає`, await page.eval("Math.max(0, ...[...document.querySelectorAll('.checkout *')].filter((e) => !e.closest('.only-heard')).map((e) => Math.round(e.getBoundingClientRect().right))) <= innerWidth"), true);
    }
  }
};
