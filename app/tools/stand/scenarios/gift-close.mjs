import { buyCard } from './steps.mjs';
import { books, press, ready, resume, sleep, spoil, tally } from '../gift-steps.mjs';

/* Замовлення записалось — мить, коли в базі воно вже є. */
const written = async (s, code) => {
  for (let i = 0; i < 400; i++) {
    if ((await books(s, code)).orders) return;
    await sleep(10);
  }
};

export default {
  title: 'сертифікат на все, вкладку закрито посередині: одне списання й одне замовлення',
  size: 'phone',
  async run(s, t) {
    const price = s.product.price;
    const cases = [
      ['через 60 мс', () => sleep(60)],
      ['через 120 мс', () => sleep(120)],
      ['відповідь воркера не прийшла', () => sleep(1500), (tab) => spoil(tab, 'pay-create', 'hang')],
      ['після запису, до списання', (code) => written(s, code).then(() => sleep(400)), (tab) => spoil(tab, 'gift-take', 'stuck', 9)]
    ];
    for (const [name, wait, spoiled] of cases) {
      const code = await buyCard(s, price * 3);
      const tab = await s.page.tab();
      await ready(s, { page: tab, code });
      await spoiled?.(tab);
      await press(tab);
      await wait(code);
      await tab.kill();
      await sleep(1200);
      const mid = await books(s, code);
      t.note(`${name}: ${mid.text}`);
      t.ok(`${name}: без замовлення нічого не списано`, mid.spent <= mid.orders, mid.text);

      // людина відкриває сайт наново й доводить справу до кінця
      const next = await s.page.tab();
      if (await resume(s, next)) {
        await press(next);
        await next.waitUrl('/thanks', 20_000).catch((e) => t.ok(name + ': ' + e.message, false));
      }
      const end = await tally(s, t, name, code, [1, price, 1]);
      t.eq(`${name}: на сертифікаті решта`, end.left, price * 2);
      await next.waitText('Сплачено сертифікатом').then(() => t.ok(`${name}: людина бачить «Сплачено сертифікатом»`, true), () => t.ok(`${name}: людина бачить «Сплачено сертифікатом»`, false));
      await next.shot(name);
      await next.eval('localStorage.clear(); sessionStorage.clear()');
      await next.kill();
    }
  }
};
