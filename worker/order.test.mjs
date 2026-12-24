/* Повідомлення про замовлення не губиться, коли покупець уже пішов.

   Сайт пускає запит і веде людину в банк, а після відʼєднання
   Cloudflare доводить до кінця лише те, що віддали в waitUntil.
   Тут покупець «іде» одразу: відповіді ніхто не чекає. */
import assert from 'node:assert/strict';
import worker from './worker.js';

const env = { RESEND_KEY: 'test', TG_TOKEN: 'test', TG_CHAT: '1' };
const order = {
  type: 'order', orderNum: 'R-261224-693', to: 'buyer@example.com', name: 'Покупець', phone: '+380501112233',
  items: [{ name: 'Річ', size: 'M', qty: 1, sum: '820 грн' }], total: '820 грн', subtotal: '820 грн', lang: 'uk'
};

const done = [];
globalThis.fetch = async (url, init) => {
  await new Promise((r) => setTimeout(r, 40));
  const body = JSON.parse(init.body);
  done.push(String(url).includes('telegram') ? body.text : 'лист ' + body.to[0]);
  return Response.json({ ok: true, id: 'x' });
};

const late = [];
const answer = worker.fetch(
  new Request('https://worker.test/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://reyter.men' },
    body: JSON.stringify(order)
  }),
  env,
  { waitUntil: (p) => late.push(p) }
);
await new Promise((r) => setTimeout(r, 15));
assert.equal(done.length, 0, 'перевірка марна: усе встигло ще до відʼєднання');
assert.equal(late.length, 1, 'лист і Telegram не віддано в waitUntil — без сторінки вони обірвуться');
await Promise.all(late);
assert.ok(done.some((x) => x.includes('НОВЕ ЗАМОВЛЕННЯ №R-261224-693')), 'Telegram не дійшов');
assert.ok(done.includes('лист buyer@example.com'), 'лист не дійшов');

// хто дочекався, чує те саме, що й раніше
const said = await (await answer).json();
assert.deepEqual([said.ok, said.email.ok, said.telegram.sent], [true, true, 1]);
console.log('✓ замовлення: лист і Telegram доходять і без сторінки');
