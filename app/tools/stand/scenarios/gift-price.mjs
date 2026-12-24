import { NP_PRICE } from '../carriers.mjs';
import { buyCard, enterCode, goToBank, settled } from './steps.mjs';
import { books, press, ready, reprice, tally } from '../gift-steps.mjs';

export default {
  title: 'ціна чи знижка змінились, поки вкладка відкрита: у базі те саме, що в рахунку',
  size: 'phone',
  async run(stand, t) {
    /* Товар — не той, що в решти: сервер сайту памʼятає каталог пʼять
       хвилин, і чужа ціна дісталась би сусіднім сценаріям. */
    const s = { ...stand, product: stand.products.find((x) => x.id !== stand.product.id && x.price > 700 && x.price < 1400 && x.status === 'in-stock' && x.sizes?.length && !x.set?.length && !x.hidden && !x.friendly && !x.sale) };
    const { page, db } = s;
    const price = s.product.price;
    const clean = async () => {
      await reprice(s, price);
      await page.eval('localStorage.clear(); sessionStorage.clear()');
    };

    for (const [name, now] of [['подешевшало', price - 200], ['подорожчало', price + 200]]) {
      const code = await buyCard(s, 3000);
      await ready(s, { code });
      await reprice(s, now);
      await press(page);
      await page.waitText('Ціни змінились');
      const b = await books(s, code);
      t.eq(`${name}: без згоди нічого не списано й не записано`, [b.spent, b.orders].join(), '0,0');
      t.eq(`${name}: на екрані нова ціна`, (await settled(s, { shipNow: false })).total, now);
      await page.shot(name);
      await press(page);
      await page.waitUrl('/thanks', 20_000);
      const end = await tally(s, t, name, code, [1, now, 1]);
      t.eq(`${name}: total у базі`, end.order?.total, now);
      await clean();
    }

    /* --- частину карткою --- */
    {
      const code = await buyCard(s, 550);
      await ready(s, { code, shipNow: true });
      await reprice(s, price + 200);
      await press(page);
      await page.waitText('Ціни змінились');
      const due = price + 200 - 550 + NP_PRICE;
      t.eq('частково: нова доплата на екрані', (await settled(s)).due, due);
      const inv = await goToBank(s);
      const one = (await db.find('orders', 'num', inv.reference))[0];
      t.eq('частково: рахунок', inv.amount, due * 100);
      t.eq('частково: база = рахунок', one.total - one.customer.gift.off, due);
      t.eq('частково: живий рахунок один', [...s.bank.invoices.values()].filter((x) => x.status === 'created').length, 1);
      await page.open('/checkout');
      await clean();
    }

    /* --- відсоток коду --- */
    {
      const code = await buyCard(s, 3000);
      await ready(s);
      await enterCode(s, 'TEN');
      await page.waitText('застосовано');
      await enterCode(s, code);
      await page.waitText('До сплати');
      await db.set('promos/TEN', { ...(await db.get('promos/TEN')), value: 20 });
      await press(page);
      await page.waitText('Ціни змінились');
      const now = price - Math.floor(price / 5);
      t.eq('промокод: нова сума на екрані', (await settled(s, { shipNow: false })).total, now);
      await press(page);
      await page.waitUrl('/thanks', 20_000);
      const end = await tally(s, t, 'промокод', code, [1, now, 1]);
      t.eq('промокод: total у базі', end.order?.total, now);
      await page.eval('localStorage.clear(); sessionStorage.clear()');
    }

    /* --- ціни перечитали, а воркер рахує інакше: погоджуємо його суму --- */
    {
      const code = await buyCard(s, 3000);
      await ready(s, { code });
      await page.eval(`(() => {
        const real = window.fetch;
        window.fetch = async (url, init) => {
          const res = await real(url, init);
          if (!String(init?.body || '').includes('"pay-create"')) return res;
          const b = await res.json();
          return Response.json({ ...b, goods: b.goods + 100, gift: { ...b.gift, off: b.gift.off + 100, left: b.gift.left - 100 } });
        };
      })()`);
      await press(page);
      await page.waitText('За нашими цінами');
      const said = (await page.text('.checkout-form, main')).replace(/\s+/g, ' ');
      t.ok('числа воркера: названо суму', said.includes(`${(price + 100).toLocaleString('uk-UA')} грн`.replace(/\s/g, ' ')), said.slice(-500));
      t.eq('числа воркера: без згоди нічого не записано', (await books(s, code)).orders, 0);
      await page.shotBoth('числа воркера');
      await press(page);
      await page.waitUrl('/thanks', 20_000);
      const o = (await books(s, code)).order;
      t.eq('числа воркера: у базі вони ж', [o?.subtotal, o?.total, o?.customer.gift.off].join(), [price + 100, price + 100, price + 100].join());
    }
  }
};
