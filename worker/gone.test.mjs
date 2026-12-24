/* Браузер пішов посеред запиту про гроші.

   Cloudflare після відʼєднання доводить лише те, що віддали в
   waitUntil. Тут відповіді ніхто не чекає, а чекаємо саме його — і
   дивимось, чи дійшли обидва боки: банк і реєстр. */
import assert from 'node:assert/strict';
import worker from './worker.js';

const KEY = 'ключ';
let steps = [];
let inv = {};
let price = [];
const slow = (r) => new Promise((done) => setTimeout(() => done(Response.json(r)), 10));

globalThis.fetch = async (url) => {
  const path = new URL(url).pathname.replace('/api/merchant', '');
  steps.push(path);
  if (path === '/invoice/status') return slow(inv);
  if (path === '/invoice/remove') { inv.status = 'expired'; return slow({}); }
  if (path === '/invoice/cancel') return slow({ status: 'success' });
  return slow({ list: [] });
};
const GIFTS = {
  idFromName: () => 'main',
  get: () => ({
    async fetch(_, init) {
      const d = JSON.parse(init.body);
      steps.push(d.op + (d.step ? ':' + d.step : ''));
      if (d.op === 'price') return slow(price.shift());
      return slow({ ok: true, kind: '', newsId: 1, cert: { state: 'blocked', note: '', info: {} } });
    }
  })
};
/** Запит, від якого пішли одразу: доводимо лише віддане в waitUntil. */
async function gone(body) {
  steps = [];
  const late = [];
  const answer = worker.fetch(
    new Request('https://worker.test/', { method: 'POST', body: JSON.stringify({ key: KEY, ...body }) }),
    { MONO_TOKEN: 'x', ADMIN_KEY: KEY, GIFTS }, { waitUntil: (p) => late.push(p) }
  );
  answer.catch(() => {});
  await new Promise((r) => setTimeout(r, 5));
  const kept = late.length;
  for (let i = 0; i < late.length; i++) await late[i];
  return kept;
}

inv = { invoiceId: 'I', status: 'success', amount: 118000, reference: 'G-261224-00001' };
assert.ok(await gone({ type: 'pay-refund', invoiceId: 'I', orderNum: 'G-261224-00001' }), 'повернення не віддано в waitUntil');
assert.deepEqual(steps.filter((x) => /refund|cancel/.test(x)), ['refund:start', '/invoice/cancel', 'refund:done'], 'гроші пішли, а реєстр не почув');

inv = { invoiceId: 'I', status: 'created', amount: 70000, reference: 'R-261224-00001' };
price = [{ ok: false, reason: 'busy', invoice: 'I' }, { ok: true, changed: true }];
assert.ok(await gone({ type: 'gift-set', op: 'price', orderNum: 'R-261224-00001', total: 1700, shipping: 0 }), 'нову суму не віддано');
assert.deepEqual(steps, ['price', '/invoice/status', '/invoice/remove', 'price'], 'рахунок погашено, а суму не змінено');

for (const type of ['pay-create', 'pay-link', 'pay-paid', 'pay-map', 'gift-create', 'gift-check', 'gift-take', 'gift-list', 'gift-mine', 'gift-keep']) {
  assert.ok(await gone({ type, orderNum: 'R-261224-00001', items: [], code: 'RG-22222-22222' }), type + ': не віддано в waitUntil');
}
console.log('✓ Браузер пішов: запити про гроші доводимо до кінця');
