import { BUYER, buyCard } from './steps.mjs';
import { press, refusedWhileCounting, sleep } from '../gift-steps.mjs';

/* Довідник Nova Post — підставний; тариф відповідає через sessionStorage.ms. */
const POST = `{
  const real = window.fetch;
  window.fetch = async (url, init) => {
    const u = String(url);
    if (!u.includes('api.novapost.com')) return real(url, init);
    if (u.includes('/settlements')) return Response.json({ items: [{ id: 9, name: 'Berlin' }] });
    if (u.includes('/divisions')) return Response.json({ items: [{ id: 26, number: '26/1', divisionCategory: 'PostBranch', addressParts: { street: 'Allee', building: '1' } }] });
    if (!u.includes('/delivery-calculations')) return Response.json({ items: [] });
    await new Promise((r) => setTimeout(r, Number(sessionStorage.getItem('ms')) || 0));
    return Response.json({ services: [{ cost: 860 }] });
  };
}`;

export default {
  title: 'доставка за кордон: калькулятор відповідає 6 с і 21 с',
  size: 'phone',
  limit: 300_000,
  async run(s, t) {
    const { page, bank, product } = s;
    const sum = () => page.money('.checkout-summary .sum');
    await page.always(POST);
    const fill = async (ms) => {
      await page.open('/checkout');
      await page.eval(`localStorage.clear(); localStorage.setItem('reyter:cart', ${JSON.stringify(JSON.stringify([{ id: product.id, size: product.sizes[0], qty: 1 }]))}); sessionStorage.setItem('ms', ${ms})`);
      await page.open('/checkout');
      await page.fill('#coName', BUYER.name);
      await page.fill('#coPhone', BUYER.phone);
      await page.fill('#coEmail', BUYER.email);
      await page.select('#coCarrier', 'intl');
      await page.pick('#coCountry', 'Німеч', 'Німеччина');
      await page.pick('#coIntlCity', 'Berl', 'Berlin');
      await page.pick('#coIntlBranch', '', '№26/1');
      await page.fill('#coRegCity', 'Berlin');
      await page.fill('#coRegZip', '10115');
      await page.fill('#coRegStreet', 'Unter');
      await page.fill('#coRegBuilding', '7');
    };
    const paid = async (what, want) => {
      await press(page);
      await page.waitUrl(bank.url, 20_000);
      t.eq(`${what}: рахунок`, bank.invoice((await page.url()).split('/').pop()).amount, want * 100);
    };

    await fill(6000);
    await page.waitText('860 грн', 15_000);
    t.eq('6 с: сума', await sum(), product.price + 860);
    await paid('6 с', product.price + 860);

    await fill(21_000);
    await page.waitText('орієнтовно', 20_000);
    t.eq('21 с: спершу таблиця', await sum(), product.price + 385);
    await page.waitText('860 грн', 15_000);
    await sleep(200);
    t.eq('21 с: точна замість таблиці', await sum(), product.price + 860);
    t.ok('21 с: «орієнтовно» зникло', !(await page.has('орієнтовно')));
    await paid('21 с', product.price + 860);

    /* --- знижку відхилено, а калькулятор ще думає --- */
    await page.login({ email: 'member@example.com' });
    await fill(6000);
    await page.waitText('860 грн', 15_000);
    await refusedWhileCounting(s, t, 'за кордон, знижку відхилено', { code: await buyCard(s, product.price * 2), due: 860 });
  }
};
