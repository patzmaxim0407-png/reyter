import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  GiftLedger, giftCode, giftNormalize, GIFT_ALPHABET, GIFT_FEE, GIFT_MAX, GIFT_MIN
} from './gifts.js';

/* ============================================================
   Реєстр сертифікатів у звичайному Node: node:sqlite замість
   сховища Durable Object. Спершу таблиця випадків, далі — тисячі
   випадкових кроків, і після кожного перевіряємо, що гроші на
   місці.

   node gifts.test.mjs
   ============================================================ */

let clock = Date.parse('2026-12-24T10:00:00Z');

function ledger() {
  const db = new DatabaseSync(':memory:');
  const cache = new Map();
  let first = null;
  const sql = {
    exec(q, ...args) {
      if (!cache.has(q)) cache.set(q, db.prepare(q));
      const st = cache.get(q);
      const rows = st.columns().length ? st.all(...args) : (st.run(...args), []);
      return { toArray: () => rows, one: () => { assert.equal(rows.length, 1); return rows[0]; } };
    }
  };
  const ctx = {
    storage: {
      sql,
      transactionSync(fn) {
        db.exec('BEGIN');
        try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
      }
    },
    blockConcurrencyWhile(fn) { first = fn(); return first; }
  };
  const l = new GiftLedger(ctx);
  l.now = () => clock;
  const run = (op, data = {}) => JSON.parse(JSON.stringify(l.run({ ...data, op })));
  return { l, ctx, run, all: (q, ...a) => sql.exec(q, ...a).toArray() };
}

const buyer = { name: 'Тарас', phone: '+380971112233', email: 't@example.com' };
const BUY = {
  orderNum: 'G-261224-00001', nominal: 1000, kind: 'print', toName: 'Олена', who: 'other',
  receiver: { name: 'Олена Пчілка', phone: '0501112233' }, shipping: 80, buyer, delivery: 'Київ, №5', lang: 'uk'
};

/** Оплачений сертифікат: { code, num }. */
function born(t, nominal = 1000, num = 'G-261224-00001') {
  assert.equal(t.run('create', { ...BUY, orderNum: num, nominal }).ok, true);
  const r = t.run('bank', { orderNum: num, got: nominal + 180 });
  assert.equal(r.event, 'active');
  return { code: r.cert.code, num };
}

const check = (name, fn) => {
  try { fn(); } catch (e) { e.message = name + ': ' + e.message; throw e; }
};

/* ---------- Код ---------- */

check('код', () => {
  for (const [raw, want] of [
    ['rg 4k7pm 9qxtd', 'RG-4K7PM-9QXTD'], ['RG–4К7РМ—9QХТD', 'RG-4K7PM-9QXTD'], ['RG-SZB22-33344', 'RG-52822-33344'],
    ['RG-ЗВ222-33344', 'RG-38222-33344'], ['RG-4K7PM-9QXT', ''], ['RG-4K7PM-9QXTDA', ''], ['XG-4K7PM-9QXTD', ''],
    ['RG-0K7PM-9QXTD', ''], ['RG-4K7PM-9QXTDЖ', ''], ['', ''], [null, ''], [undefined, ''],
    [{ toString: () => 'RG-4K7PM-9QXTD' }, ''], [['RG-4K7PM-9QXTD'], '']
  ]) assert.equal(giftNormalize(raw), want, String(raw));

  const seen = new Set();
  const count = {};
  for (let i = 0; i < 5000; i++) {
    const c = giftCode();
    assert.equal(giftNormalize(c), c);
    seen.add(c);
    for (const ch of c.slice(3).replace('-', '')) count[ch] = (count[ch] || 0) + 1;
  }
  assert.equal(seen.size, 5000);
  // 50 000 знаків на 27 літер: ≈1852 кожна; перекіс `% 27` дав би ±10 %
  for (const ch of GIFT_ALPHABET) assert.ok(Math.abs(count[ch] - 1852) < 260, ch + ' ' + count[ch]);
});

/* ---------- Купівля ---------- */

check('форма купівлі', () => {
  const t = ledger();
  const bad = (over, reason) => assert.equal(t.run('create', { ...BUY, ...over }).reason, reason, JSON.stringify(over));
  for (const nominal of [GIFT_MIN - 1, GIFT_MAX + 1, 1000.5, -1000, NaN, '1e3', null, [1000], '']) bad({ nominal }, 'nominal');
  for (const orderNum of ['', 'R-261224-00001', 'G-261224-001', 'G-261224-00001 ', 'g-261224-00001']) bad({ orderNum }, 'num');
  bad({ toName: '  ' }, 'name');
  bad({ kind: 'gold' }, 'contact');
  bad({ buyer: { name: 'Т', phone: '1' } }, 'contact');
  bad({ receiver: undefined }, 'contact');
  bad({ kind: 'online', via: 'email', at: '' }, 'contact');
  bad({ kind: 'online', via: 'pigeon', at: 'x' }, 'contact');
  for (const shipping of [0, -1, 5001, 1.5, undefined]) bad({ shipping }, 'shipping');
  assert.equal(t.all('SELECT * FROM certs').length, 0);

  assert.equal(t.run('create', { ...BUY, nominal: GIFT_MIN }).cert.fee, GIFT_FEE.print);
  assert.equal(t.run('create', { ...BUY, orderNum: 'G-261224-00002', who: 'self', shipping: 0 }).ok, true);
  const online = t.run('create', { ...BUY, orderNum: 'G-261224-00003', kind: 'online', via: 'email', at: 'o@x.ua', shipping: 900 });
  assert.equal(online.cert.shipping, 0, 'електронний — без доставки');
  assert.equal(online.cert.fee, GIFT_FEE.online);
});

check('номер, рахунок і повтор форми', () => {
  const t = ledger();
  const a = t.run('create', BUY);
  assert.equal(t.run('invoice', { orderNum: BUY.orderNum, invoiceId: 'I1', rev: a.rev }).ok, true);
  assert.equal(t.run('invoice', { orderNum: BUY.orderNum, invoiceId: 'I1', rev: a.rev }).ok, true, 'повтор того самого запису');
  assert.equal(t.run('invoice', { orderNum: BUY.orderNum, invoiceId: 'I2', rev: a.rev }).reason, 'stale', 'другий рахунок запізнився');
  assert.equal(t.run('create', { ...BUY, buyer: { ...buyer, phone: '+380630000000' } }).reason, 'num', 'чужий номер');
  const busy = t.run('create', { ...BUY, nominal: 550 });
  assert.deepEqual([busy.reason, busy.invoice], ['busy', 'I1'], 'суму під живим рахунком не міняємо');
  assert.equal(t.run('create', { ...BUY, nominal: 2000, dead: 'I1', buyer: { ...buyer, phone: '0971112233' } }).cert.nominal, 2000);
  t.run('bank', { orderNum: BUY.orderNum, got: 1180 });
  assert.equal(t.run('order', { orderNum: BUY.orderNum }).cert.state, 'waiting', 'дешевий рахунок дорогого не активує');
  t.run('bank', { orderNum: BUY.orderNum, got: 2180 });
  assert.equal(t.run('create', { ...BUY, dead: '' }).reason, 'num', 'активний не переписати');
});

check('активація: рівно один код', () => {
  const t = ledger();
  t.run('create', BUY);
  assert.equal(t.run('bank', { orderNum: BUY.orderNum, got: 1179 }).event, 'short');
  const r = t.run('bank', { orderNum: BUY.orderNum, got: 1180 });
  assert.deepEqual([r.event, r.tell, r.cert.state, r.cert.left], ['active', true, 'active', 1000]);
  for (let i = 0; i < 5; i++) {
    const again = t.run('bank', { orderNum: BUY.orderNum, got: 1180 });
    assert.deepEqual([again.changed, again.event, again.tell, again.cert.code], [false, '', undefined, r.cert.code]);
  }
  assert.equal(t.run('bank', { orderNum: BUY.orderNum, got: 2360 }).event, 'extra', 'друга оплата — тривога, а не другий код');
  assert.equal(t.run('bank', { orderNum: 'R-1', got: 500 }).kind, '');
});

check('повернення за купівлю', () => {
  const t = ledger();
  const { code, num } = born(t);
  let r = t.run('bank', { orderNum: num, got: 1100 });
  assert.deepEqual([r.cert.state, r.event], ['active', ''], 'повернули доставку — сертифікат живий');
  t.run('hold', { orderNum: 'R-1', code, want: 300, shipping: 0 });
  r = t.run('bank', { orderNum: num, got: 0 });
  assert.equal(r.event, 'blocked');
  assert.match(r.cert.note, /300 грн/);
  assert.equal(t.run('bank', { orderNum: num, got: 0 }).changed, false);
  assert.equal(t.run('hold', { orderNum: 'R-2', code, want: 1, shipping: 0 }).reason, 'blocked');
  assert.equal(t.run('look', { code }).reason, 'blocked');
  // власник вирішив інакше — і синхронізація його рішення не скасовує
  assert.equal(t.run('unblock', { orderNum: num, note: 'домовились' }).cert.state, 'active');
  t.run('sync', { map: { [num]: 0 } });
  t.run('sync', { map: { [num]: 40 } });
  assert.equal(t.run('order', { orderNum: num }).cert.state, 'active');
});

check('стара виписка не блокує', () => {
  const t = ledger();
  const { num } = born(t);
  t.run('sync', { map: {} });
  assert.equal(t.run('order', { orderNum: num }).cert.state, 'active', 'немає у виписці — це не нуль');
  clock += 35 * 86400e3;
  t.run('sync', { map: { [num]: 0 } });
  assert.equal(t.run('order', { orderNum: num }).cert.state, 'active', 'оплата старша за виписку');
});

/* ---------- Списання ---------- */

check('бронь, повтор і перерахунок', () => {
  const t = ledger();
  const { code } = born(t);
  assert.equal(t.run('hold', { orderNum: 'R-1', code: 'RG-4', want: 1, shipping: 0 }).reason, 'shape');
  assert.equal(t.run('hold', { orderNum: 'R-1', code: 'RG-22222-22222', want: 1, shipping: 0 }).reason, 'missing');
  let h = t.run('hold', { orderNum: 'R-1', code: code.toLowerCase(), want: 1500, shipping: 90 });
  assert.deepEqual([h.state, h.amount, h.due, h.left], ['held', 1000, 590, 0]);
  h = t.run('hold', { orderNum: 'R-1', code, want: 1500, shipping: 90 });
  assert.deepEqual([h.amount, h.left], [1000, 0], 'вдруге не списуємо');
  h = t.run('hold', { orderNum: 'R-1', code, want: 400, shipping: 90 });
  assert.deepEqual([h.amount, h.due, h.left], [400, 90, 600], 'менший кошик — менша бронь, доставку не чіпаємо');

  t.run('invoice', { orderNum: 'R-1', invoiceId: 'I1', rev: h.rev });
  assert.equal(t.run('hold', { orderNum: 'R-1', code, want: 1, shipping: 0 }).reason, 'busy', 'під живим рахунком не міняємо');
  const two = born(t, 700, 'G-261224-00002');
  assert.equal(t.run('hold', { orderNum: 'R-1', code: two.code, want: 1, shipping: 0, dead: 'I1' }).reason, 'num');
  assert.equal(t.run('hold', { orderNum: two.num, code, want: 1, shipping: 0 }).reason, 'num', 'сертифікат за сертифікат');

  assert.equal(t.run('bank', { orderNum: 'R-1', got: 90 }).event, 'spent');
  h = t.run('hold', { orderNum: 'R-1', code, want: 1, shipping: 0, dead: 'I1' });
  assert.deepEqual([h.changed, h.state, h.amount], [false, 'spent', 400], 'сплачене не зменшити');
  assert.equal(t.run('release', { orderNum: 'R-1', dead: 'I1', plain: 1 }).changed, false, 'і не звільнити');
  assert.equal(t.run('look', { code }).left, 600);
});

check('закрив усе', () => {
  const t = ledger();
  const { code } = born(t);
  const h = t.run('hold', { orderNum: 'R-1', code, want: 1000, shipping: 0 });
  assert.deepEqual([h.state, h.due, h.left], ['spent', 0, 0]);
  const again = t.run('hold', { orderNum: 'R-1', code, want: 200, shipping: 0 });
  assert.deepEqual([again.changed, again.amount, again.left], [false, 1000, 0]);
  assert.equal(t.run('look', { code }).reason, 'empty');
  assert.equal(t.run('hold', { orderNum: 'R-2', code, want: 5, shipping: 0 }).reason, 'empty');
});

check('гроші після звільнення броні', () => {
  const t = ledger();
  const { code } = born(t);
  t.run('hold', { orderNum: 'R-1', code, want: 1500, shipping: 0 });
  t.run('release', { orderNum: 'R-1' });
  let r = t.run('bank', { orderNum: 'R-1', got: 500 });
  assert.deepEqual([r.event, r.again, r.left], ['spent', true, 0], 'залишку досить — забираємо знову');

  const b = born(t, 1000, 'G-261224-00002');
  t.run('hold', { orderNum: 'R-2', code: b.code, want: 1500, shipping: 0 });
  t.run('release', { orderNum: 'R-2' });
  t.run('hold', { orderNum: 'R-3', code: b.code, want: 300, shipping: 0 });
  r = t.run('bank', { orderNum: 'R-2', got: 500 });
  assert.deepEqual([r.event, r.left], ['lost', 700], 'залишку мало — тривога');
  assert.equal(t.run('bank', { orderNum: 'R-2', got: 500 }).event, '', 'тривога одна');
});

check('передумав платити сертифікатом', () => {
  const t = ledger();
  const { code } = born(t);
  t.run('hold', { orderNum: 'R-1', code, want: 1500, shipping: 0 });
  t.run('release', { orderNum: 'R-1', plain: 1500 });
  assert.deepEqual([t.run('bank', { orderNum: 'R-1', got: 1500 }).event, t.run('look', { code }).left], ['plain', 1000]);
  // старий рахунок на доплату, попри все, оплатили: 500 — це не 1500
  t.run('hold', { orderNum: 'R-2', code, want: 1500, shipping: 0 });
  t.run('release', { orderNum: 'R-2', plain: 1500 });
  assert.deepEqual([t.run('bank', { orderNum: 'R-2', got: 500 }).event, t.run('look', { code }).reason], ['spent', 'empty']);
  // бронь ще стоїть, а карткою прийшла повна ціна
  const b = born(t, 1000, 'G-261224-00002');
  t.run('hold', { orderNum: 'R-3', code: b.code, want: 1500, shipping: 0 });
  assert.deepEqual([t.run('bank', { orderNum: 'R-3', got: 1500 }).event, t.run('look', { code: b.code }).left], ['plain', 1000]);
});

/* ---------- Адмінка ---------- */

check('повернення й списання руками', () => {
  const t = ledger();
  const { code, num } = born(t);
  t.run('hold', { orderNum: 'R-1', code, want: 1200, shipping: 0 });
  assert.equal(t.run('back', { orderNum: 'R-1', amount: 10 }).reason, 'held');
  t.run('bank', { orderNum: 'R-1', got: 200 });
  assert.equal(t.run('back', { orderNum: 'R-1', amount: 1001 }).reason, 'amount');
  assert.equal(t.run('back', { orderNum: 'R-1', amount: 0 }).reason, 'amount');
  assert.equal(t.run('back', { orderNum: 'R-1', amount: 400 }).cert.left, 400);
  const r = t.run('back', { orderNum: 'R-1' });
  assert.deepEqual([r.cert.left, r.spend.state, r.spend.returned], [1000, 'back', 1000]);
  assert.equal(t.run('back', { orderNum: 'R-1' }).changed, false);
  // доплата у виписці лишилась — повернене руками вона не забирає
  t.run('sync', { map: { 'R-1': 200 } });
  assert.equal(t.run('look', { code }).left, 1000);
  assert.equal(t.run('hold', { orderNum: 'R-1', code, want: 1200, shipping: 0 }).reason, 'num');

  const a = t.run('apply', { orderNum: 'M-1', code, want: 1300 });
  assert.deepEqual([a.spend.amount, a.spend.due, a.spend.state, a.cert.left], [1000, 300, 'spent', 0]);
  assert.equal(t.run('apply', { orderNum: 'M-1', code, want: 1300 }).changed, false);
  assert.equal(t.run('bank', { orderNum: 'M-1', got: 300 }).event, 'spent');
  assert.equal(t.run('apply', { orderNum: 'M-2', code, want: 5 }).reason, 'empty');
  assert.equal(t.run('apply', { orderNum: num, code, want: 5 }).reason, 'num');
  assert.equal(t.run('block', { orderNum: 'G-0', note: '' }).reason, 'missing');
  assert.equal(t.run('block', { orderNum: num, note: 'загублено' }).cert.note, 'загублено');

  const list = t.run('list');
  assert.deepEqual(list.totals, { count: 1, sold: 1000, spent: 1000, left: 0, waiting: 0 });
  assert.equal(list.certs[0].spends.length, 2);
  assert.equal(typeof list.certs[0].made, 'number');
});

check('оголошення: повтор за хвилину, пʼять спроб, потім тиша', () => {
  const t = ledger();
  const { num } = born(t);
  assert.equal(t.run('sync', { map: {} }).tells.length, 0, 'хвилина ще не минула');
  for (let i = 0; i < 4; i++) {
    clock += 61e3;
    assert.equal(t.run('sync', { map: {} }).tells.length, 1);
    assert.equal(t.run('sync', { map: {} }).tells.length, 0);
  }
  clock += 61e3;
  assert.equal(t.run('sync', { map: {} }).tells.length, 0);
  const b = born(t, 600, 'G-261224-00002');
  t.run('told', { orderNum: b.num });
  clock += 61e3;
  assert.equal(t.run('sync', { map: {} }).tells.length, 0);
  assert.equal(t.run('sync', { map: {} }).certs[num].left, 1000);
});

check('неоплачене зникає за 60 днів, а оплачене частково — ні', () => {
  const t = ledger();
  t.run('create', BUY);
  t.run('create', { ...BUY, orderNum: 'G-261224-00002' });
  t.run('bank', { orderNum: 'G-261224-00002', got: 100 });
  clock += 61 * 86400e3;
  t.run('create', { ...BUY, orderNum: 'G-261224-00003' });
  assert.deepEqual(t.all('SELECT order_num AS n FROM certs ORDER BY 1').map((r) => r.n), ['G-261224-00002', 'G-261224-00003']);
});

/* Експорт fetch: чужа операція не проходить, збій — це 500. */
{
  const t = ledger();
  const post = (body) => t.l.fetch(new Request('https://gifts/', { method: 'POST', body }));
  assert.equal((await post('{"op":"migrate"}')).status, 400);
  assert.equal((await post('{"op":"constructor"}')).status, 400);
  assert.equal((await post('не json')).status, 400);
  const err = console.error;
  console.error = () => {};
  t.l.list = () => { throw new Error('диск'); };
  assert.equal((await post('{"op":"list"}')).status, 500);
  console.error = err;
  // другий запуск на тому ж сховищі схему не чіпає
  born(t);
  assert.equal(new GiftLedger(t.ctx).run({ op: 'order', orderNum: 'G-261224-00001' }).cert.state, 'active');
}

/* ---------- Випадкові послідовності ---------- */

function rng(seed) {
  let a = seed >>> 0;
  return (n) => {
    a = (a + 0x6d2b79f5) >>> 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) % n;
  };
}

/** Що мусить бути правдою завжди. */
function invariants(t, born) {
  const moves = new Map(t.all('SELECT code, SUM(amount) AS s FROM moves GROUP BY code').map((r) => [r.code, r.s]));
  const last = new Map(t.all(
    'SELECT code, left_after AS l FROM moves WHERE id IN (SELECT MAX(id) FROM moves GROUP BY code)'
  ).map((r) => [r.code, r.l]));
  for (const c of t.all('SELECT * FROM certs')) {
    if (c.state === 'waiting') { assert.equal(c.code, null, 'код до оплати'); continue; }
    assert.ok(c.code);
    if (born.has(c.order_num)) assert.equal(c.code, born.get(c.order_num), 'код змінився');
    born.set(c.order_num, c.code);
    const left = t.l.left(c);
    assert.ok(left >= 0 && left <= c.nominal, 'залишок ' + left + ' із ' + c.nominal);
    assert.equal(moves.get(c.code), left, 'журнал не сходиться');
    assert.equal(last.get(c.code), left, 'left_after не сходиться');
  }
  assert.equal(new Set(born.values()).size, born.size, 'два сертифікати з одним кодом');
  for (const s of t.all('SELECT * FROM spends')) {
    assert.ok(s.returned >= 0 && s.returned <= s.amount && s.due >= 0);
    if (s.state === 'held') assert.ok(s.due > 0 && s.got < s.due, 'бронь без доплати');
  }
}

let steps = 0;
const tally = {};
for (let seed = 1; seed <= 24; seed++) {
  const t = ledger();
  const pick = rng(seed);
  const born = new Map();
  const buys = Array.from({ length: 4 }, (_, i) => 'G-261224-0000' + i);
  const orders = Array.from({ length: 9 }, (_, i) => 'R-261224-0000' + i);
  const anyCode = () => { const c = [...born.values()]; return c.length ? c[pick(c.length)] : 'RG-22222-22222'; };
  for (let i = 0; i < 400; i++, steps++) {
    clock += pick(90_000);
    const num = orders[pick(orders.length)];
    const buy = buys[pick(buys.length)];
    const row = t.run('order', { orderNum: num });
    const dead = pick(4) ? row.invoice : 'інший';
    const before = new Map(t.all(`SELECT order_num, amount - returned AS a FROM spends WHERE state = 'spent'`).map((r) => [r.order_num, r.a]));
    const [op, data] = [
      () => ['create', { ...BUY, orderNum: buy, nominal: 550 + pick(1500), dead: t.run('order', { orderNum: buy }).invoice }],
      () => ['bank', { orderNum: buy, got: pick(6) ? 550 + pick(2400) : 0 }],
      () => ['hold', { orderNum: num, code: anyCode(), want: pick(900), shipping: pick(2) * 80, dead }],
      () => ['hold', { orderNum: num, code: row.spend ? row.spend.code : anyCode(), want: pick(900), shipping: 80, dead }],
      () => ['invoice', { orderNum: num, invoiceId: 'I' + i, rev: pick(5) ? row.rev : 1 }],
      () => ['bank', { orderNum: num, got: pick(3) ? (row.spend ? row.spend.due : 0) : pick(1500) }],
      () => ['release', { orderNum: num, dead, ...(pick(3) ? {} : { plain: 1 + pick(1500) }) }],
      () => ['back', { orderNum: num, dead, ...(pick(2) ? {} : { amount: pick(400) }) }],
      () => ['apply', { orderNum: num, code: anyCode(), want: pick(700) }],
      () => [pick(3) ? 'unblock' : 'block', { orderNum: buy, note: 'x' }],
      () => ['sync', { map: Object.fromEntries([...buys, ...orders].filter(() => pick(3) === 0).map((n) => [n, pick(2500)])) }]
    ][pick(11)]();
    const where = `зерно ${seed}, крок ${i}, ${op} ${JSON.stringify(data)}`;
    check(where, () => {
      const r = t.run(op, data);
      if (r.ok) tally[op + (r.event ? ':' + r.event : '')] = (tally[op + (r.event ? ':' + r.event : '')] || 0) + 1;
      invariants(t, born);
      // сплачене зменшує лише адмінка
      if (op !== 'back') {
        const now = new Map(t.all(`SELECT order_num, amount - returned AS a FROM spends WHERE state = 'spent'`).map((x) => [x.order_num, x.a]));
        for (const [n, a] of before) assert.equal(now.get(n), a, 'сплачене списання змінилось: ' + n);
      }
      // той самий виклик удруге нічого не міняє
      if (r.ok && ['bank', 'release', 'block', 'unblock', 'apply'].includes(op)) {
        const dump = () => JSON.stringify(t.all('SELECT * FROM moves'));
        const was = dump();
        const again = t.run(op, data);
        if (op !== 'release' || !data.plain) assert.equal(again.changed ?? false, false, 'повтор змінив: ' + JSON.stringify(again));
        assert.equal(dump(), was, 'повтор зрушив гроші');
      }
      if (r.ok && op === 'hold') {
        const was = t.all('SELECT SUM(amount) AS s FROM moves')[0].s;
        const again = t.run(op, data);
        assert.deepEqual([again.amount, again.due], [r.amount, r.due]);
        assert.equal(t.all('SELECT SUM(amount) AS s FROM moves')[0].s, was, 'повтор броні зрушив гроші');
      }
    });
  }
}
for (const must of ['bank:active', 'bank:blocked', 'bank:spent', 'bank:lost', 'bank:plain', 'bank:short', 'back', 'apply', 'hold', 'release']) {
  assert.ok(tally[must] > 0, 'випадкові кроки ні разу не дали ' + must);
}

console.log(`✓ Реєстр сертифікатів: таблиця випадків і ${steps} випадкових кроків`);
