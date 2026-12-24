import { until } from '../procs.mjs';
import { fillCheckout, putInCart } from './steps.mjs';

export default {
  title: 'вкладку закрили, щойно замовлення лягло в базу: кошик уже порожній, другого замовлення немає',
  size: 'phone',
  async run(s, t) {
    const { page, db, worker } = s;
    await putInCart(s);
    await fillCheckout(s, { promo: 'TEN' });
    worker.out.slow.telegram = worker.out.slow.resend = 2500;
    const tab = await page.tab();
    await tab.open('/track');
    await page.clickOn('.btn--order');
    await until('замовлення в базі', async () => (await db.list('orders')).length, { every: 15, timeout: 20_000 });
    await new Promise((r) => setTimeout(r, 150));
    t.ok('банк ще не відкрився', (await page.url()).includes('/checkout'), await page.url());
    t.eq('кошик тієї ж миті', await tab.eval("localStorage.getItem('reyter:cart')"), '[]');
    t.ok('на екрані не «порожньо»', !(await page.has('Кошик порожній')));
    await page.kill();
    await tab.open('/checkout');
    await tab.waitText('чекає на оплату').catch(() => {});
    t.ok('відкрили знову: «чекає на оплату»', await tab.has('чекає на оплату'), (await tab.text('main')).slice(0, 200));
    t.ok('відкрили знову: оформляти вдруге нема чого', !(await tab.eval("!!document.querySelector('.btn--order')")));
    t.eq('замовлень у базі', (await db.list('orders')).length, 1);
  }
};
