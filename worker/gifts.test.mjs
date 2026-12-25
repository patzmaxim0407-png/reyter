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

/** Рахунок очима банку, гривні: paid, back, wait і скільки відмов. */
const bill = (invoice, paid, back = 0, wait = 0, refused = 0) =>
  ({ invoice, paid: paid * 100, back: back * 100, wait: wait * 100, refused });
/** Новина банку про один рахунок замовлення. */
const bank = (t, orderNum, ...x) => t.run('bank', { orderNum, list: [typeof x[0] === 'string' ? bill(...x) : bill('I-' + orderNum, ...x)] });
const evs = (r) => (r.news || []).map((n) => n.event).join();
const cert = (t, orderNum = 'G-261224-00001') => t.run('order', { orderNum }).cert;

/** Оплачений сертифікат: { code, num }. */
function born(t, nominal = 1000, num = 'G-261224-00001') {
  assert.equal(t.run('create', { ...BUY, orderNum: num, nominal }).ok, true);
  const r = bank(t, num, nominal + 180);
  assert.equal(evs(r), 'active');
  t.run('sent', { ids: r.news.map((n) => n.id) });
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
  /* Телефон можна знати, а вписати свою пошту в чужий подарунок —
     ні: виставлену купівлю не міняємо, хоч би хто просив. */
  assert.equal(t.run('create', { ...BUY, nominal: 550, dead: 'I1', prev: 'I1' }).reason, 'num');
  assert.equal(cert(t).nominal, 1000);
  assert.equal(t.run('drop', { orderNum: BUY.orderNum, rev: a.rev }).changed, false, 'рахунок є — рядок лишається');

  // рахунку ще не було: повтор тієї самої форми переписує рядок
  const num = 'G-261224-00002';
  t.run('create', { ...BUY, orderNum: num });
  const b = t.run('create', { ...BUY, orderNum: num, nominal: 2000, buyer: { ...buyer, phone: '0971112233' } });
  assert.equal(b.cert.nominal, 2000);
  bank(t, num, 1180);
  assert.equal(cert(t, num).state, 'waiting', 'дешевий рахунок дорогого не активує');
  bank(t, num, 'I2', 1000);
  assert.equal(cert(t, num).state, 'active', 'два рахунки разом');
  assert.equal(t.run('create', { ...BUY, orderNum: num }).reason, 'num', 'активний не переписати');

  const c = t.run('create', { ...BUY, orderNum: 'G-261224-00003' });
  assert.equal(t.run('drop', { orderNum: 'G-261224-00003', rev: c.rev }).changed, true, 'банк рахунку не дав — рядка немає');
  assert.equal(t.run('order', { orderNum: 'G-261224-00003' }).kind, '');
});

check('прибрати неоплачену купівлю: лише без грошей, коду й живого рахунку', () => {
  const num = BUY.orderNum;
  const forget = (t, x = {}) => t.run('forget', { orderNum: num, ...x });
  const rows = (t) => t.all('SELECT order_num FROM certs').length;
  const asked = () => {
    const t = ledger();
    const a = t.run('create', BUY);
    t.run('invoice', { orderNum: num, invoiceId: 'I1', page: 'p', rev: a.rev });
    return { t, a };
  };
  {
    const { t } = asked();
    assert.deepEqual([forget(t).reason, forget(t).invoice], ['busy', 'I1'], 'спершу погасити рахунок');
    assert.equal(forget(t, { dead: 'I1' }).reason, 'look', 'і глянути у виписку');
    assert.equal(forget(t, { dead: 'I0', sure: true, seen: [] }).reason, 'busy', 'погасили не той');
    assert.equal(rows(t), 1);
    const r = forget(t, { dead: 'I1', sure: true, seen: [] });
    assert.deepEqual([r.ok, r.changed, evs(r), rows(t)], [true, true, '', 0]);
    assert.deepEqual([forget(t).ok, forget(t).changed], [true, false], 'друге натискання — те саме «готово»');
    assert.deepEqual([t.run('list').totals.waiting, num in t.run('sync').certs], [0, false]);
    clock += 3 * 60_000;
    assert.equal(evs(t.run('list')), '', 'слід — не новина');
  }
  {
    // поки гасили перший, покупець відкрив новий
    const { t } = asked();
    const { rev } = t.run('order', { orderNum: num });
    t.run('invoice', { orderNum: num, invoiceId: 'I2', rev });
    assert.equal(forget(t, { dead: 'I1', sure: true, seen: [] }).invoice, 'I2');
  }
  {
    // рахунок робили, поки рядок прибрали: запису вже немає куди, і його погасять
    const t = ledger();
    const a = t.run('create', BUY);
    assert.equal(forget(t, { sure: true, seen: [] }).changed, true);
    assert.equal(t.run('invoice', { orderNum: num, invoiceId: 'I1', rev: a.rev }).reason, 'stale');
  }
  // гроші: повна сума, частина, повернені до копійки, самі копійки, за рахунком, якого реєстр не знав
  for (const [name, list, state] of [
    ['повна', [bill('I1', 1180)], 'active'], ['частина', [bill('I1', 500)], 'waiting'], ['повернута', [bill('I1', 1180, 1180)], 'waiting'],
    ['копійки', [{ invoice: 'I1', paid: 50, back: 0 }], 'waiting'], ['інший рахунок', [bill('I0', 1180)], 'active']
  ]) {
    for (const way of ['вебхук', 'виписка']) {
      const { t } = asked();
      if (way === 'вебхук') t.run('bank', { orderNum: num, list });
      const r = forget(t, { dead: 'I1', sure: true, seen: list });
      assert.deepEqual([r.ok, r.reason, r.cert.state, rows(t)], [false, 'paid', state, 1], name + ', ' + way);
      assert.equal(evs(r).includes('active'), way === 'виписка' && state === 'active', name + ': про код скаже звідси лише виписка');
    }
  }
  {
    const t = ledger();
    const { code } = born(t);
    for (const step of [() => {}, () => t.run('hold', { orderNum: 'R-1', code, want: 300 }), () => t.run('block', { orderNum: num }), () => bank(t, num, 1180, 1180)]) {
      step();
      assert.deepEqual([forget(t, { sure: true, seen: [] }).reason, rows(t)], ['paid', 1]);
    }
    assert.equal(t.run('forget', { orderNum: 'R-1', sure: true }).reason, 'num', 'списання так не прибрати');
    assert.equal(t.all('SELECT * FROM spends').length, 1);
  }
  {
    // відновлений руками: код надруковано, а state ще waiting
    const { t } = asked();
    t.all("UPDATE certs SET code = 'RG-4K7PM-9QXTD'");
    assert.equal(forget(t, { dead: 'I1', sure: true }).reason, 'paid');
  }
});

check('гроші за прибраною купівлею: одна тривога на рахунок, із покупцем', () => {
  const num = BUY.orderNum;
  const t = ledger();
  t.run('create', BUY);
  t.run('forget', { orderNum: num, sure: true, seen: [] });
  const r = bank(t, num, 1180);
  assert.deepEqual([r.kind, r.late, evs(r)], ['', true, 'late']);
  assert.deepEqual([r.news[0].came, r.news[0].nominal, r.news[0].buyer], [1180, 1000, { name: buyer.name, phone: buyer.phone }]);
  assert.deepEqual([bank(t, num, 1180).late, evs(bank(t, num, 1180))], [true, '']);
  assert.equal(evs(t.run('sync', { orders: [[num, [bill('I-' + num, 1180)]]] })), '');
  assert.equal(evs(t.run('sync', { orders: [[num, [bill('I9', 1180), bill('I8', 1180, 1180)]]] })), 'late', 'вебхук загубився — скаже виписка; повернене вже не тривога');
  // не сказали — повторимо
  clock += 61_000;
  assert.equal(evs(t.run('list')), 'late,late');
  // невідомий номер, якого ніхто не прибирав, — як і раніше
  assert.deepEqual([bank(t, 'G-261224-00009', 1180).late, evs(bank(t, 'G-261224-00009', 1180))], [undefined, '']);

  // той самий номер купили знову: гроші йдуть новій купівлі
  assert.equal(t.run('create', BUY).first, true);
  const again = bank(t, num, 'I7', 1180);
  assert.deepEqual([again.cert.state, again.late, evs(again)], ['active', undefined, 'active']);

  // слід живе стільки ж, скільки сама неоплачена
  clock += 61 * 86_400_000;
  t.run('create', { ...BUY, orderNum: 'G-261224-00002' });
  assert.equal(t.all("SELECT * FROM news WHERE event = 'forgotten'").length, 0);
});

check('активація: рівно один код', () => {
  const t = ledger();
  t.run('create', BUY);
  assert.equal(evs(bank(t, BUY.orderNum, 1179)), 'short');
  const r = bank(t, BUY.orderNum, 1180);
  assert.deepEqual([evs(r), r.cert.state, r.cert.left], ['active', 'active', 1000]);
  for (let i = 0; i < 5; i++) {
    const again = bank(t, BUY.orderNum, 1180);
    assert.deepEqual([again.changed, evs(again), again.cert.code], [false, '', r.cert.code]);
  }
  assert.equal(evs(bank(t, BUY.orderNum, 'друга', 1180)), 'extra', 'друга оплата — тривога, а не другий код');
  assert.equal(bank(t, 'R-1', 500).kind, '');
});

check('стара новина грошей не вертає', () => {
  const t = ledger();
  const { num } = born(t);
  bank(t, num, 1180, 1180);
  const late = bank(t, num, 1180);
  assert.deepEqual([late.changed, late.cert.got, late.cert.state, evs(late)], [false, 0, 'blocked', '']);

  // повернули ще до того, як ми почули про оплату
  t.run('create', { ...BUY, orderNum: 'G-261224-00002' });
  bank(t, 'G-261224-00002', 1180, 1180);
  const c = bank(t, 'G-261224-00002', 1180).cert;
  assert.deepEqual([c.state, c.code], ['waiting', ''], 'за повернені гроші код не народжується');

  // а якщо повернули лише доставку — сертифікат однаково має бути
  t.run('create', { ...BUY, orderNum: 'G-261224-00003' });
  assert.equal(evs(bank(t, 'G-261224-00003', 1180, 80)), 'active,refunded');
});

check('повернули гроші: використане й відкладене — щомиті правда', () => {
  const back = 'Кошти за сертифікат повернуто';
  const make = (...holds) => {
    const t = ledger();
    const { code, num } = born(t);
    for (const [orderNum, want, shipping = 0] of holds) t.run('hold', { orderNum, code, want, shipping });
    return { t, code, num, note: () => cert(t, num).note.replace(/\u00a0/g, ' ') };
  };
  const held = (sum, o) => sum + ' грн із нього відкладено під ще не оплачене замовлення №' + o;

  // відкладене, а тоді звільнили
  const a = make(['R-1', 550]);
  const r = bank(a.t, a.num, 1180, 1180);
  assert.equal(a.note(), back + ', а ' + held(550, 'R-1'));
  // у Telegram відкладене перелічено поруч — двічі не кажемо
  assert.deepEqual([r.news[0].cert.note, r.news[0].paidFor], [back, [{ orderNum: 'R-1', sum: 550, held: true }]]);
  for (const c of [a.t.run('list').certs[0], a.t.run('row', { orderNum: a.num }).cert, a.t.run('sync', {}).certs[a.num]]) {
    assert.equal(c.note.replace(/\u00a0/g, ' '), a.note());
  }
  a.t.run('back', { orderNum: 'R-1' });
  assert.equal(a.note(), back);

  // доплатили — відкладене списалось
  const b = make(['R-1', 1000, 80]);
  bank(b.t, b.num, 1180, 1180);
  assert.equal(b.note(), back + ', а ' + held('1 000', 'R-1'));
  assert.equal(bank(b.t, 'R-1', 80).spend.state, 'spent');
  assert.equal(b.note(), back + ', а 1 000 грн із нього вже використано');

  // повернули частину: порада лишається в кінці
  const c = make(['R-1', 300]);
  bank(c.t, c.num, 1180, 200);
  const part = back + ' частково: 200 із 1 180 грн, цього досить, щоб закрити сертифікат';
  const tip = '. Має діяти далі — розблокуйте; ні — поверніть решту';
  assert.equal(c.note(), part + ', а ' + held(300, 'R-1') + tip);
  c.t.run('release', { orderNum: 'R-1' });
  assert.equal(c.note(), part + tip);

  // списане й відкладене разом; кілька відкладених
  const d = make(['R-1', 200], ['R-2', 550]);
  d.t.run('take', { orderNum: 'R-1', code: d.code });
  bank(d.t, d.num, 1180, 1180);
  assert.equal(d.note(), back + ', а 200 грн із нього вже використано, ще 550 грн відкладено під ще не оплачене замовлення №R-2');
  const e = make(['R-1', 100], ['R-2', 200], ['R-3', 50]);
  bank(e.t, e.num, 1180, 1180);
  assert.equal(e.note(), back + ', а 350 грн із нього відкладено під ще не оплачені замовлення №R-1, №R-2, №R-3');
  const f = make(...[1, 2, 3, 4, 5].map((n) => ['R-' + n, 10]));
  bank(f.t, f.num, 1180, 1180);
  assert.equal(f.note(), back + ', а 50 грн із нього відкладено під 5 ще не оплачених замовлень');

  // повернення з адмінки: примітку пише інша дорога
  const g = make(['R-1', 550]);
  const start = g.t.run('refund', { step: 'start', orderNum: g.num, invoice: 'I-' + g.num, amount: 118000 });
  assert.equal(g.note(), 'Повернення ще йде');
  const done = g.t.run('refund', { step: 'done', orderNum: g.num, invoice: 'I-' + g.num, newsId: start.newsId, list: [bill('I-' + g.num, 1180, 1180)] });
  assert.equal(done.cert.note.replace(/\u00a0/g, ' '), back + ', а ' + held(550, 'R-1'));

  // новина чекала звʼязку, а відкладене тим часом списалось
  const h = make(['R-1', 1000, 80]);
  h.t.run('bank', { orderNum: h.num, list: [bill('I-' + h.num, 1180, 0, 1180)] });
  const [n] = bank(h.t, h.num, 1180, 1180).news;
  assert.equal(n.cert.note, back);
  bank(h.t, 'R-1', 80);
  clock += 120_000;
  const late = h.t.run('sync', {}).news.find((x) => x.id === n.id);
  assert.equal(late.cert.note.replace(/\u00a0/g, ' '), back + ', а 1 000 грн із нього вже використано');

  // слів людини не чіпаємо, хоч би що вона написала
  const w = make(['R-1', 550]);
  w.t.run('block', { orderNum: w.num, note: back });
  assert.equal(w.note(), back);
});

check('повернення за купівлю', () => {
  const t = ledger();
  const { code, num } = born(t);
  let r = bank(t, num, 1180, 80);
  assert.deepEqual([r.cert.state, evs(r)], ['active', 'refunded'], 'повернули доставку — сертифікат живий');
  t.run('hold', { orderNum: 'R-1', code, want: 300, shipping: 1 });
  r = bank(t, num, 1180, 200);
  // одна новина на гроші й на закритий код
  assert.equal(evs(r), 'refunded');
  assert.deepEqual([r.news[0].back, r.news[0].paid, r.news[0].cert.state], [20000, 118000, 'blocked']);
  assert.equal(r.cert.note, 'Кошти за сертифікат повернуто частково: 200 із 1\u00a0180\u00a0грн, цього досить, щоб закрити сертифікат, а 300\u00a0грн із нього відкладено під ще не оплачене замовлення №R-1. Має діяти далі — розблокуйте; ні — поверніть решту');
  assert.equal(bank(t, num, 1180, 200).changed, false);
  assert.equal(t.run('hold', { orderNum: 'R-2', code, want: 1, shipping: 0 }).reason, 'blocked');
  assert.equal(t.run('look', { code }).reason, 'blocked');
  // власник вирішив інакше — і синхронізація його рішення не скасовує
  assert.equal(t.run('unblock', { orderNum: num, note: 'домовились' }).cert.state, 'active');
  t.run('sync', { orders: [[num, [bill('I-' + num, 1180, 200)]]] });
  assert.equal(cert(t).state, 'active');
  // а нове повернення — це вже інші гроші
  r = bank(t, num, 1180, 1180);
  assert.deepEqual([r.cert.state, evs(r)], ['blocked', 'refunded']);
});

check('закритий сертифікат і замовлення, за яке ним платили', () => {
  /** Що бачить адмінка: обхід, один номер і вкладка кажуть те саме. */
  const shut = (t, num) => {
    const a = t.run('sync', { orders: [] }).spends[num].shut ?? null;
    const own = t.run('row', { orderNum: num }).spend.shut ?? null;
    const tab = t.run('list').certs.flatMap((c) => c.spends).find((s) => s.orderNum === num).shut ?? null;
    assert.deepEqual([own, tab], [a, a], 'обхід, картка й вкладка розійшлись');
    return a;
  };
  /** Номінал 2000, сплачено 2180. want 820 — закрито повністю, 0 — доплати немає. */
  const paidBy = (due = 0) => {
    const t = ledger();
    const { code, num } = born(t, 2000);
    t.run('hold', { orderNum: 'R-1', code, want: 820, shipping: due });
    if (!due) t.run('take', { orderNum: 'R-1', code });
    return { t, code, num };
  };

  // чинний — ні слова, навіть коли доставку за купівлю повернули
  let { t, code, num } = paidBy();
  assert.equal(shut(t, 'R-1'), null);
  bank(t, num, 2180, 80);
  assert.equal(shut(t, 'R-1'), null);

  // решту повернули: 820 грн за товар у магазині — тривоги немає
  bank(t, num, 2180, 1230);
  assert.equal(cert(t).state, 'blocked');
  assert.equal(shut(t, 'R-1'), null, 'решту повернули чесно');
  // а потім ще й заблокували руками — це вже про руку, а не про гроші
  t.run('block', { orderNum: num, note: 'загубили' });
  assert.deepEqual(shut(t, 'R-1'), { by: 'hand', note: 'загубили' });
  // повернули все: грошей немає, хоч би хто закривав
  bank(t, num, 2180, 2180);
  assert.deepEqual(shut(t, 'R-1'), { by: 'money', left: 0, used: 820 });

  // руками: гроші в магазині, питання — чиє замовлення
  ({ t, num } = paidBy());
  t.run('block', { orderNum: num, note: '' });
  assert.deepEqual(shut(t, 'R-1'), { by: 'hand', note: '' });
  t.run('unblock', { orderNum: num });
  assert.equal(shut(t, 'R-1'), null, 'розблокували — тривоги немає');

  // відкладене теж узяте: доплата прийде — і воно спишеться
  ({ t, num } = paidBy(90));
  bank(t, num, 2180, 2180);
  assert.deepEqual(shut(t, 'R-1'), { by: 'money', left: 0, used: 820 });
  bank(t, 'R-1', 90);
  assert.equal(t.run('row', { orderNum: 'R-1' }).spend.state, 'spent', 'списання лишається, як є');
  assert.deepEqual(shut(t, 'R-1'), { by: 'money', left: 0, used: 820 });
  // повернули на сертифікат — із нього вже нічого не взято
  t.run('back', { orderNum: 'R-1' });
  assert.equal(shut(t, 'R-1'), null);

  // повернення ще йде: у магазині гроші є, та вже не наші
  ({ t, num } = paidBy());
  bank(t, num, 2180, 0, 2180);
  assert.deepEqual(shut(t, 'R-1'), { by: 'money', left: 0, used: 820, going: true });
  // банк не відповів, скільки пішло, — рахуємо, як просили
  ({ t, num } = paidBy());
  const { newsId } = t.run('refund', { step: 'start', orderNum: num, invoice: 'I-' + num, amount: 200000 });
  assert.deepEqual(shut(t, 'R-1'), { by: 'money', left: 180, used: 820, going: true });
  t.run('refund', { step: 'lost', orderNum: num, invoice: 'I-' + num, newsId });
  assert.deepEqual(shut(t, 'R-1'), { by: 'money', left: 180, used: 820, going: true });
  // а виписка показала — двічі ті самі гроші не віднімаємо
  bank(t, num, 2180, 1300);
  assert.equal(shut(t, 'R-1'), null, '880 грн у магазині — досить');
  // чесно платили, а повертають лише решту: і поки вона в дорозі, тривоги немає
  ({ t, num } = paidBy());
  t.run('refund', { step: 'start', orderNum: num, invoice: 'I-' + num, amount: 123000 });
  assert.equal(cert(t).state, 'blocked');
  assert.equal(shut(t, 'R-1'), null, 'решта ще йде: банк не відповів');
  bank(t, num, 2180, 0, 1230);
  assert.equal(shut(t, 'R-1'), null, 'решта ще йде: банк обробляє');
  // банк відмовив: гроші на місці, рука ні до чого
  ({ t, num } = paidBy());
  bank(t, num, 2180, 0, 2180);
  bank(t, num, 2180, 0, 0, 1);
  assert.equal(cert(t).state, 'blocked');
  assert.equal(shut(t, 'R-1'), null, 'відмова банку — не тривога');
});

check('новина про закриття називає замовлення, за які платили', () => {
  const t = ledger();
  const { code, num } = born(t, 2000);
  for (const n of [1, 2, 3, 4]) {
    clock += 1000;
    t.run('hold', { orderNum: 'R-' + n, code, want: n * 100, shipping: 0 });
    if (n < 4) t.run('take', { orderNum: 'R-' + n, code });
  }
  t.run('back', { orderNum: 'R-2' });
  const r = bank(t, num, 2180, 2180);
  assert.equal(evs(r), 'refunded');
  assert.deepEqual(r.news[0].paidFor, [
    { orderNum: 'R-4', sum: 400, held: true }, { orderNum: 'R-3', sum: 300 }, { orderNum: 'R-1', sum: 100 }
  ]);
  // сертифікат живий — спиняти нічого
  const u = ledger();
  const b = born(u);
  u.run('hold', { orderNum: 'R-1', code: b.code, want: 100, shipping: 0 });
  assert.equal(bank(u, b.num, 1180, 80).news[0].paidFor, undefined);
});

check('новину прийняв не кожен чат: памʼятаємо, кому сказано, і не вічно', () => {
  const t = ledger();
  t.run('create', BUY);
  const [n] = t.run('bank', { orderNum: BUY.orderNum, list: [bill('I', 1180)] }).news;
  assert.deepEqual(n.told, []);
  let tries = 1;
  for (; ; tries++) {
    t.run('sent', { ids: [], part: [{ id: n.id, told: ['1'] }] });
    clock += 61 * 60e3;
    const again = t.run('sync', { orders: [] }).news;
    if (!again) break;
    assert.deepEqual(again.map((x) => [x.id, x.told]), [[n.id, ['1']]]);
    assert.ok(tries < 50, 'черга крутиться вічно');
  }
  assert.equal(tries, 10);
  // а якщо не прийняв ніхто — повторюємо, доки не дійде
  const { num } = { num: 'G-261224-00002' };
  t.run('create', { ...BUY, orderNum: num });
  const [m] = t.run('bank', { orderNum: num, list: [bill('J', 1180)] }).news;
  for (let i = 0; i < 40; i++) { clock += 61 * 60e3; assert.equal(t.run('sync', { orders: [] }).news[0].id, m.id); }
});

check('повернення з кабінету банку ще йде: закрито одразу, про гроші — коли дійдуть', () => {
  const t = ledger();
  const { num } = born(t);
  const r = bank(t, num, 1180, 0, 1180);
  assert.deepEqual([r.cert.state, evs(r)], ['blocked', 'blocked']);
  assert.equal(evs(bank(t, num, 1180, 1180)), 'refunded');
});

check('вписаний руками код під час оплати не затираємо', () => {
  const t = ledger();
  t.run('create', BUY);
  t.all("UPDATE certs SET code = 'RG-22222-33333' WHERE order_num = ?", BUY.orderNum);
  const r = bank(t, BUY.orderNum, 1180);
  assert.deepEqual([r.cert.state, r.cert.code, evs(r)], ['active', 'RG-22222-33333', 'active']);
  assert.equal(t.run('look', { code: 'RG-22222-33333' }).left, 1000);
  assert.equal(t.all('SELECT SUM(amount) AS n FROM moves')[0].n, 1000);
});

check('адмінка бачить 1 000 купівель і 2 000 списань', () => {
  const t = ledger();
  t.run('create', BUY);
  const { cert: c } = bank(t, BUY.orderNum, 1180);
  t.all(`INSERT INTO certs SELECT 'G-x' || n.value, 'x' || n.value, nominal, fee, shipping, kind, to_name, info, state, note, auto, refunds, '', '',
    took, got, made, paid, changed, mail, tail, uid, given, handed FROM certs, (WITH RECURSIVE n(value) AS (SELECT 1 UNION ALL SELECT value + 1 FROM n WHERE value < 1200) SELECT value FROM n) n`);
  t.all(`WITH RECURSIVE n(v) AS (SELECT 1 UNION ALL SELECT v + 1 FROM n WHERE v < 2500)
    INSERT INTO spends (order_num, code, amount, due, state, made, changed) SELECT 'R-' || v, ?, 0, 0, 'spent', ?, 0 FROM n`, c.code, clock);
  const r = t.run('sync', { orders: [] });
  assert.deepEqual([Object.keys(r.certs).length, Object.keys(r.spends).length], [1000, 2000]);
});

check('повернули зайву оплату — сертифікат живий', () => {
  const t = ledger();
  const { num } = born(t);
  bank(t, num, 'друга', 1180);
  clock += 40 * 86400e3;
  // виписка вже не показує жодної: приносимо лише те, що бачимо
  t.run('sync', { orders: [] });
  const c = bank(t, num, 'друга', 1180, 1180).cert;
  assert.deepEqual([c.state, c.got], ['active', 1180]);
});

check('повернення крок за кроком', () => {
  const t = ledger();
  const { code, num } = born(t);
  const inv = 'I-' + num;
  const go = (step, more) => t.run('refund', { orderNum: num, invoice: inv, step, ...more });

  // часткове, після якого номінал на місці, коду не чіпає
  assert.equal(go('start', { amount: 8000 }).cert.state, 'active');
  t.run('sent', { ids: bank(t, num, 1180, 80).news.map((n) => n.id) });

  // банк відмовив одразу — відкриваємо, що закрили самі
  let a = go('start', { amount: 0 });
  assert.deepEqual([a.cert.state, a.cert.note, evs(a)], ['blocked', 'Повернення ще йде', '']);
  assert.equal(t.run('look', { code }).reason, 'blocked', 'поки гроші йдуть, платити кодом не можна');
  assert.equal(go('no', { newsId: a.newsId }).cert.state, 'active');
  clock += 120e3;
  assert.equal(evs(t.run('look', { code })), '', 'про відмову в очі окремо не кажемо');

  // а закритого людиною — ні
  t.run('block', { orderNum: num, note: 'загублено' });
  a = go('start', { amount: 0 });
  assert.deepEqual([go('no', { newsId: a.newsId }).cert.state, cert(t).note], ['blocked', 'загублено']);
  t.run('unblock', { orderNum: num });

  // відповідь загубилась
  a = go('start', { amount: 0 });
  const lost = go('lost', { newsId: a.newsId });
  assert.deepEqual([evs(lost), lost.cert.state], ['limbo', 'blocked']);
  t.run('sent', { ids: lost.news.map((n) => n.id) });
  assert.deepEqual(t.run('sync', { orders: [] }).ask, [{ orderNum: num, invoice: inv }], 'чим скінчилось — спитаємо банк');
  t.run('unblock', { orderNum: num });

  // банк обробляє, а згодом відмовив: кажемо, але самі не відкриваємо
  a = go('start', { amount: 0 });
  go('wait', { newsId: a.newsId, list: [bill(inv, 1180, 80, 1100)] });
  t.run('sync', { orders: [[num, [bill(inv, 1180, 80)]]] });
  assert.equal(t.run('sync', { orders: [] }).ask.length, 1, 'виписка про відмову мовчить — питаємо далі');
  // «нічого не йде», зняте до повернення, а принесене після нього
  const calm = () => t.run('bank', { orderNum: num, list: [{ ...bill(inv, 1180, 80), sure: true }] });
  calm();
  assert.equal(t.run('sync', { orders: [] }).ask.length, 1, 'запізніла відповідь стерла повернення, що йде');
  const part = t.run('sync', { orders: [[num, [bill(inv, 1180, 90)]]] });
  assert.deepEqual([evs(part), part.news[0].back], ['refunded', 9000]);
  t.run('sent', { ids: part.news.map((n) => n.id) });
  assert.equal(t.run('sync', { orders: [] }).ask.length, 1, 'повернулась частина, а решта ще йде');
  const no = t.run('bank', { orderNum: num, list: [{ ...bill(inv, 1180, 90, 0, 1), sure: true }] });
  assert.deepEqual([evs(no), no.cert.state], ['refused', 'blocked']);
  t.run('sent', { ids: no.news.map((n) => n.id) });
  assert.equal(t.run('sync', { orders: [] }).ask, undefined);

  // воркер загинув посередині: новина озветься сама
  t.run('unblock', { orderNum: num });
  go('start', { amount: 0 });
  clock += 61e3;
  assert.equal(evs(t.run('look', { code })), 'limbo');
  // банк про повернення так і не почув — вічно не питаємо
  calm();
  assert.equal(t.run('sync', { orders: [] }).ask.length, 1);
  clock += 5 * 60e3;
  calm();
  assert.equal(t.run('sync', { orders: [] }).ask, undefined);
  // довели до кінця
  const end = go('done', { newsId: 0, list: [bill(inv, 1180, 1180)] });
  assert.match(end.cert.note, /Кошти за сертифікат повернуто/);
});

/** Повернення з адмінки: крок за кроком, із номером новини. */
const giveBack = (t, orderNum, end, data = {}, amount = 0) => {
  const invoice = 'I-' + orderNum;
  const { newsId } = t.run('refund', { orderNum, invoice, step: 'start', amount: amount * 100 });
  return t.run('refund', { orderNum, invoice, step: end, newsId, ...data });
};
const verdict = (t, num, ...x) => t.run('bank', { orderNum: num, list: [{ ...bill('I-' + num, ...x), sure: true }] });

check('дві відмови банку поспіль: код не лишається закритим мовчки', () => {
  let t = ledger();
  let { num } = born(t);
  const wait = { list: [bill('I-' + num, 1180, 0, 1180)] };
  giveBack(t, num, 'wait', wait);
  assert.equal(evs(verdict(t, num, 1180, 0, 0, 1)), 'refused');
  t.run('unblock', { orderNum: num });
  assert.equal(giveBack(t, num, 'no', { counted: true }).cert.state, 'active', 'друга відмова — одразу, гроші на місці');

  // перше ще обробляють, друге відхилено одразу, а тоді й перше
  t = ledger();
  ({ num } = born(t));
  giveBack(t, num, 'wait', wait);
  t.run('unblock', { orderNum: num });
  assert.equal(giveBack(t, num, 'no', { counted: true }).cert.state, 'blocked', 'перше ще в дорозі');
  assert.equal(evs(verdict(t, num, 1180, 0, 0, 2)), 'refused');
});

check('примітку людини відмова банку не стирає', () => {
  const t = ledger();
  const { num } = born(t);
  t.run('block', { orderNum: num, note: 'Код украли, не розблоковувати' });
  giveBack(t, num, 'wait', { list: [bill('I-' + num, 1180, 0, 1180)] });
  const r = verdict(t, num, 1180, 0, 0, 1);
  assert.deepEqual([evs(r), r.news[0].human, r.news[0].note, cert(t).note],
    ['refused', true, 'Код украли, не розблоковувати', 'Код украли, не розблоковувати']);
});

check('відмова, коли решту вже повернуто: кажемо й про менше за номінал', () => {
  const t = ledger();
  const { num } = born(t);
  giveBack(t, num, 'wait', { list: [bill('I-' + num, 1180, 0, 300)] }, 300);
  giveBack(t, num, 'done', { list: [bill('I-' + num, 1180, 880, 300)] }, 880);
  const r = verdict(t, num, 1180, 880, 0, 1);
  assert.deepEqual([evs(r), r.news[0].got, r.news[0].human, cert(t).got], ['refused', 300, false, 300]);
  assert.match(cert(t).note, /повернуто частково: 880 із/);
});

check('купівлю з живим рахунком прибирання не чіпає', () => {
  const t = ledger();
  t.run('create', BUY);
  clock += 61 * 86400e3;
  const a = t.run('order', { orderNum: BUY.orderNum });
  t.run('invoice', { orderNum: BUY.orderNum, invoiceId: 'I', rev: a.rev });
  t.run('create', { ...BUY, orderNum: 'G-261224-00002' });
  assert.equal(evs(bank(t, BUY.orderNum, 'I', 1180)), 'active');
});

check('стару купівлю питаємо в банку самі: по дві, раз на добу', () => {
  const t = ledger();
  const nums = ['1', '2', '3'].map((n) => 'G-261224-0000' + n);
  for (const orderNum of nums) { t.run('create', { ...BUY, orderNum }); bank(t, orderNum, 1180); }
  const ask = () => (t.run('sync', { orders: [] }).ask || []).map((x) => x.orderNum);
  assert.deepEqual(ask(), [], 'свіжі видно у виписці');
  clock += 30 * 86400e3;
  assert.deepEqual([...ask(), ...ask(), ...ask()], nums);
  clock += 86400e3 + 1;
  assert.equal(ask().length, 2);
  // половину повернули в кабінеті банку
  assert.equal(verdict(t, nums[0], 1180, 500).cert.state, 'blocked');
});

check('купівлю оплатили, повернули й оплатили знову: переплати немає', () => {
  const t = ledger();
  t.run('create', BUY);
  const r = t.run('sync', { orders: [[BUY.orderNum, [bill('A', 1180, 1180), bill('B', 1180)]]] });
  assert.ok(evs(r).includes('active'));
  assert.equal(cert(t).note, '');
});

check('списане повернули, а тоді заплатили повну ціну: це не тривога', () => {
  const t = ledger();
  const { code } = born(t);
  const pay = (o, total) => {
    t.run('back', { orderNum: o });
    t.run('release', { orderNum: o, plain: total });
    return evs(bank(t, o, total));
  };
  t.run('hold', { orderNum: 'R-1', code, want: 700, shipping: 0 });
  t.run('take', { orderNum: 'R-1', code });
  assert.equal(pay('R-1', 700), 'plain');
  t.run('apply', { orderNum: 'R-2', code, want: 1000, total: 1700 });
  assert.equal(pay('R-2', 1700), 'plain');
});

check('списати більше, ніж коштує замовлення, не можна', () => {
  const t = ledger();
  const { code } = born(t);
  assert.equal(t.run('apply', { orderNum: 'R-1', code, want: 1000, total: 700 }).reason, 'amount');
  assert.equal(t.run('apply', { orderNum: 'R-1', code, want: 700, total: 700 }).ok, true);
});

check('запізнілий «success» після повернення', () => {
  const t = ledger();
  const { num } = born(t);
  t.run('sync', { orders: [[num, [bill('I-' + num, 1180, 1180)]]] });
  for (let i = 0; i < 3; i++) assert.deepEqual([bank(t, num, 1180).cert.state, cert(t).got], ['blocked', 0]);
});

check('чого у виписці немає, того не міняємо', () => {
  const t = ledger();
  const { num } = born(t);
  t.run('sync', { orders: [] });
  t.run('sync', { orders: [[num, []], ['constructor', [bill('X', 5)]], ['__proto__', [bill('Y', 5)]]] });
  assert.deepEqual([cert(t).state, cert(t).got], ['active', 1180]);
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

  assert.equal(evs(bank(t, 'R-1', 90)), 'spent');
  h = t.run('hold', { orderNum: 'R-1', code, want: 1, shipping: 0, dead: 'I1' });
  assert.deepEqual([h.changed, h.state, h.amount], [false, 'spent', 400], 'сплачене не зменшити');
  assert.equal(t.run('release', { orderNum: 'R-1', dead: 'I1', plain: 1 }).reason, 'spent', 'і не звільнити');
  assert.equal(t.run('look', { code }).left, 600);
});

check('закрив усе', () => {
  const t = ledger();
  const { code } = born(t);
  const h = t.run('hold', { orderNum: 'R-1', code, want: 1000, shipping: 0 });
  assert.deepEqual([h.state, h.due, h.left, evs(h)], ['held', 0, 0, ''], 'лише відкладено');
  assert.equal(t.run('hold', { orderNum: 'R-1', code, want: 200, shipping: 0 }).amount, 200, 'до списання кошик ще міняють');
  t.run('hold', { orderNum: 'R-1', code, want: 1000, shipping: 0 });
  const took = t.run('take', { orderNum: 'R-1', code });
  assert.deepEqual([took.changed, took.spend.state, took.left, evs(took)], [true, 'spent', 0, 'covered']);
  const again = t.run('hold', { orderNum: 'R-1', code, want: 200, shipping: 0 });
  assert.deepEqual([again.changed, again.amount, again.left], [false, 1000, 0]);
  assert.equal(t.run('look', { code }).reason, 'empty');
  assert.equal(t.run('hold', { orderNum: 'R-2', code, want: 5, shipping: 0 }).reason, 'empty');
});

check('списання: лише записане, лише раз, лише сповна', () => {
  const t = ledger();
  const { code, num } = born(t);
  const free = () => t.l.left(t.l.certByCode(code));
  const take = (orderNum, more = { code }) => t.run('take', { orderNum, ...more });
  const say = (r) => [r.ok, r.reason, r.left, evs(r)];

  // скільки б разів не оформлювали, без take не зникає нічого
  for (let i = 0; i < 20; i++) {
    const h = t.run('hold', { orderNum: 'R-' + i, code, want: 1000, shipping: 0, phone: '0971112233' });
    assert.equal(h.ok, i === 0);
    for (const o of h.others) {
      assert.equal(o.same, true);
      assert.equal(t.run('release', { orderNum: o.orderNum, rev: o.rev }).changed, true);
    }
    t.run('hold', { orderNum: 'R-0', code, want: 1000, shipping: 0, phone: '+380 97 111 22 33' });
  }
  t.run('release', { orderNum: 'R-0' });
  assert.deepEqual([free(), t.all('SELECT * FROM news WHERE sent = 0')], [1000, []]);

  // не той код, без коду, чужий номер — однаково й без пояснень
  t.run('hold', { orderNum: 'A', code, want: 700, shipping: 0 });
  for (const more of [{}, { code: '' }, { code: 'RG-22222-22222' }, { code: null }]) assert.deepEqual(say(take('A', more)), [false, 'missing', 0, '']);
  assert.deepEqual(say(take('B')), [false, 'missing', 0, '']);
  assert.equal(take(num).reason, 'missing');

  // заблокували між двома кроками
  t.run('block', { orderNum: num, note: 'x' });
  assert.deepEqual(say(take('A')), [false, 'blocked', 300, '']);
  t.run('unblock', { orderNum: num });

  // бронь забрало інше замовлення: або все, або нічого
  t.run('release', { orderNum: 'A' });
  t.run('hold', { orderNum: 'B', code, want: 400, shipping: 0 });
  assert.deepEqual(say(take('A')), [false, 'empty', 1000, ''], 'частини не беремо; чужу бронь людина вважає своєю');
  assert.deepEqual([t.run('order', { orderNum: 'B' }).spend.state, free()], ['held', 600]);
  t.run('release', { orderNum: 'B' });
  assert.deepEqual(say(take('A')), [true, undefined, 300, 'covered'], 'вистачає — забрали знову');
  assert.deepEqual(say(take('A')), [true, undefined, 300, ''], 'повтор мовчить');
  assert.equal(free(), 300);
  t.run('back', { orderNum: 'A', returned: 0 });
  assert.deepEqual(say(take('A')), [false, 'back', 1000, ''], 'повернене руками не забрати');

  // доплату підтверджує лише банк
  t.run('hold', { orderNum: 'C', code, want: 1000, shipping: 90 });
  for (const more of [{ code }, { admin: true }]) assert.equal(take('C', more).reason, 'due');
  assert.equal(evs(bank(t, 'C', 90)), 'spent');
  assert.equal(take('C').ok, true);
  t.run('back', { orderNum: 'C', returned: 0 });

  // передумав і платить карткою повну ціну, а стара вкладка кличе take
  t.run('hold', { orderNum: 'D', code, want: 1000, shipping: 0 });
  t.run('release', { orderNum: 'D', plain: 1000 });
  assert.deepEqual([take('D').reason, free()], ['due', 1000]);
  // менеджер скасував недооформлене
  t.run('hold', { orderNum: 'E', code, want: 1000, shipping: 0 });
  t.run('back', { orderNum: 'E', returned: 0 });
  assert.deepEqual([take('E').reason, free()], ['back', 1000]);

  // менеджер списує сам — без коду й без новини
  t.run('hold', { orderNum: 'F', code, want: 1000, shipping: 0 });
  const r = take('F', { admin: true });
  assert.deepEqual([r.ok, r.spend.state, evs(r)], [true, 'spent', '']);
});

check('старий рахунок оплатили, коли сертифікат уже закриває все', () => {
  const t = ledger();
  const { code } = born(t);
  t.run('hold', { orderNum: 'R-1', code, want: 1000, shipping: 0 });
  const r = bank(t, 'R-1', 400);
  assert.deepEqual([evs(r), r.spend.state], ['extra', 'held'], 'стороння оплата списання не підтверджує');
  assert.equal(t.run('release', { orderNum: 'R-1' }).reason, 'paid');
  t.run('hold', { orderNum: 'R-2', code, want: 0, shipping: 0 });
  const b = born(t, 1000, 'G-261224-00002');
  t.run('hold', { orderNum: 'R-3', code: b.code, want: 1000, shipping: 0 });
  t.run('release', { orderNum: 'R-3' });
  assert.deepEqual([evs(bank(t, 'R-3', 400)), t.run('look', { code: b.code }).left], ['lost', 1000], 'і бронь не оживляє');
});

check('замовлення подорожчало після списання', () => {
  const t = ledger();
  const { code } = born(t);
  t.run('hold', { orderNum: 'R-1', code, want: 700, shipping: 0 });
  assert.equal(t.run('price', { orderNum: 'R-1', total: 900 }).changed, false, 'ще не списано');
  t.run('take', { orderNum: 'R-1', code });
  for (const total of [700, 600, 0]) assert.equal(t.run('price', { orderNum: 'R-1', total }).changed, false);
  for (const x of [{ total: 'x' }, {}, { total: -5 }, { total: 50, shipping: 60 }, { total: 900, shipping: -1 }]) {
    assert.equal(t.run('price', { orderNum: 'R-1', ...x }).reason, 'amount');
  }
  const p = t.run('price', { orderNum: 'R-1', total: 900 });
  assert.deepEqual([p.changed, p.spend.due, p.spend.amount], [true, 200, 700]);
  assert.equal(t.run('take', { orderNum: 'R-1', code }).reason, 'due');
  t.run('invoice', { orderNum: 'R-1', invoiceId: 'I1', rev: p.rev });
  assert.equal(t.run('price', { orderNum: 'R-1', total: 950 }).reason, 'busy', 'під живим рахунком суми не міняємо');
  assert.equal(evs(bank(t, 'R-1', 200)), 'spent');
  assert.equal(t.run('price', { orderNum: 'R-1', total: 2000 }).changed, false, 'карткою вже платили');
});

check('доплата йде за сумою замовлення в обидва боки, доки чистих грошей карткою немає', () => {
  const t = ledger();
  const { code } = born(t);
  t.run('apply', { orderNum: 'R-1', code, want: 1000, total: 1700 });
  const due = (total, shipping) => t.run('price', { orderNum: 'R-1', total, shipping }).spend.due;
  assert.deepEqual([due(1200, 0), due(2200, 0), due(2200, 90), due(1000, 0), due(790, 90), due(1700, 0)], [200, 1200, 1200, 0, 90, 700]);
  // заплатили, повернули — знову рахуємо; повернене на код — уже не закриває
  bank(t, 'R-1', 700);
  assert.deepEqual([due(2200, 0), t.run('price', { orderNum: 'R-1', total: 2200 }).changed], [700, false]);
  bank(t, 'R-1', 700, 700);
  assert.equal(due(2200, 0), 1200);
  t.run('back', { orderNum: 'R-1', amount: 300 });
  assert.equal(due(2200, 0), 1500);
  // спитати — не змінити
  assert.deepEqual(t.run('price', { orderNum: 'R-1', total: 900, dry: true }), { ok: true, changed: true, due: 200 });
  assert.equal(t.run('order', { orderNum: 'R-1' }).spend.due, 1500);
  assert.deepEqual(t.run('price', { orderNum: 'R-9', total: 900 }), { ok: true, kind: '', changed: false });
});

check('гроші після звільнення броні', () => {
  const t = ledger();
  const { code } = born(t);
  t.run('hold', { orderNum: 'R-1', code, want: 1500, shipping: 0 });
  t.run('release', { orderNum: 'R-1' });
  let r = bank(t, 'R-1', 500);
  assert.deepEqual([evs(r), r.news[0].again, r.left], ['spent', true, 0], 'залишку досить — забираємо знову');

  const b = born(t, 1000, 'G-261224-00002');
  t.run('hold', { orderNum: 'R-2', code: b.code, want: 1500, shipping: 0 });
  t.run('release', { orderNum: 'R-2' });
  t.run('hold', { orderNum: 'R-3', code: b.code, want: 300, shipping: 0 });
  r = bank(t, 'R-2', 500);
  assert.deepEqual([evs(r), r.left], ['lost', 1000], 'залишку мало — тривога');
  assert.equal(evs(bank(t, 'R-2', 500)), '', 'тривога одна');

  // повна ціна карткою — платили без сертифіката, забирати нема за що
  const c = born(t, 1000, 'G-261224-00003');
  t.run('hold', { orderNum: 'R-4', code: c.code, want: 1500, shipping: 0 });
  t.run('release', { orderNum: 'R-4' });
  r = bank(t, 'R-4', 1500);
  assert.deepEqual([evs(r), r.left, r.news[0].over], ['plain', 1000, 0]);
});

check('передумав платити сертифікатом', () => {
  const t = ledger();
  const { code } = born(t);
  t.run('hold', { orderNum: 'R-1', code, want: 1500, shipping: 0 });
  t.run('release', { orderNum: 'R-1', plain: 1500 });
  assert.deepEqual([evs(bank(t, 'R-1', 1500)), t.run('look', { code }).left], ['plain', 1000]);
  // старий рахунок на доплату, попри все, оплатили: 500 — це не 1500
  t.run('hold', { orderNum: 'R-2', code, want: 1500, shipping: 0 });
  t.run('release', { orderNum: 'R-2', plain: 1500 });
  assert.deepEqual([evs(bank(t, 'R-2', 500)), t.run('look', { code }).reason], ['spent', 'empty']);
  // бронь ще стоїть, а карткою прийшла повна ціна
  const b = born(t, 1000, 'G-261224-00002');
  t.run('hold', { orderNum: 'R-3', code: b.code, want: 1500, shipping: 0 });
  assert.deepEqual([evs(bank(t, 'R-3', 1500)), t.run('look', { code: b.code }).left], ['plain', 1000]);
});

check('карткою прийшло більше за доплату', () => {
  const t = ledger();
  const { code } = born(t);
  t.run('hold', { orderNum: 'R-1', code, want: 1200, shipping: 0 });
  const r = bank(t, 'R-1', 900);
  assert.deepEqual([evs(r), r.news[0].over], ['spent', 700], 'зайве видно, хоч який це платіж за рахунком');
  assert.deepEqual([evs(bank(t, 'R-1', 'ще', 200))], ['extra']);
});

/* ---------- Адмінка ---------- */

check('повернення й списання руками', () => {
  const t = ledger();
  const { code, num } = born(t);
  t.run('hold', { orderNum: 'R-1', code, want: 1200, shipping: 0 });
  assert.equal(t.run('back', { orderNum: 'R-1', amount: 10 }).reason, 'held');
  bank(t, 'R-1', 200);
  assert.equal(t.run('back', { orderNum: 'R-1', amount: 1001 }).reason, 'amount');
  assert.equal(t.run('back', { orderNum: 'R-1', amount: 0 }).reason, 'amount');
  assert.equal(t.run('back', { orderNum: 'R-1', amount: 400, returned: 0 }).cert.left, 400);
  // відповідь загубилась, і менеджер натиснув ще раз — на екрані досі 0
  const twice = t.run('back', { orderNum: 'R-1', amount: 400, returned: 0 });
  assert.deepEqual([twice.reason, t.run('look', { code }).left], ['stale', 400]);
  assert.match(twice.error, /уже повернуто 400\sгрн/);
  const r = t.run('back', { orderNum: 'R-1' });
  assert.deepEqual([r.cert.left, r.spend.state, r.spend.returned], [1000, 'back', 1000]);
  assert.equal(t.run('back', { orderNum: 'R-1' }).changed, false);
  // доплата у виписці лишилась — повернене руками вона не забирає
  t.run('sync', { orders: [['R-1', [bill('I-R-1', 200)]]] });
  assert.equal(t.run('look', { code }).left, 1000);
  assert.equal(t.run('hold', { orderNum: 'R-1', code, want: 1200, shipping: 0 }).reason, 'num');

  const less = t.run('apply', { orderNum: 'M-1', code, want: 1300 });
  assert.deepEqual([less.reason, less.left, less.holder], ['less', 1000, ''], 'рівно want або нічого');
  t.run('hold', { orderNum: 'R-5', code, want: 200, shipping: 5 });
  t.run('hold', { orderNum: 'R-6', code, want: 300, shipping: 5 });
  const held = t.run('apply', { orderNum: 'M-1', code, want: 1000, total: 1300 });
  assert.deepEqual([held.reason, held.left, held.holder, held.others.length], ['less', 500, 'R-6', 2]);
  assert.equal(t.run('order', { orderNum: 'M-1' }).kind, '', 'і рядка немає');
  for (const o of ['R-5', 'R-6']) t.run('release', { orderNum: o });
  const a = t.run('apply', { orderNum: 'M-1', code, want: 1000, total: 1300 });
  assert.deepEqual([a.spend.amount, a.spend.due, a.spend.state, a.cert.left], [1000, 300, 'spent', 0]);
  assert.equal(t.run('apply', { orderNum: 'M-1', code, want: 1000, total: 1300 }).changed, false);
  assert.equal(evs(bank(t, 'M-1', 300)), 'spent');
  assert.equal(t.run('apply', { orderNum: 'M-2', code, want: 5 }).reason, 'empty');
  assert.equal(t.run('apply', { orderNum: num, code, want: 5 }).reason, 'num');
  assert.equal(t.run('block', { orderNum: 'G-0', note: '' }).reason, 'missing');
  assert.equal(t.run('block', { orderNum: num, note: 'загублено' }).cert.note, 'загублено');

  const list = t.run('list');
  assert.deepEqual(list.totals, { count: 1, sold: 1000, spent: 1000, held: 0, left: 0, frozen: 0, refunded: 0, waiting: 0 });
  assert.equal(list.certs[0].spends.length, 4);
  assert.equal(typeof list.certs[0].made, 'number');
});

check('підсумки сходяться, повернене — окремо', () => {
  const t = ledger();
  const [a, b, c] = [1, 2, 3].map((i) => born(t, 1000, 'G-261224-0000' + i));
  t.run('create', { ...BUY, orderNum: 'G-261224-00004' });
  t.run('apply', { orderNum: 'M-1', code: a.code, want: 300, total: 300 });
  t.run('hold', { orderNum: 'R-1', code: a.code, want: 200, shipping: 5 });
  t.run('apply', { orderNum: 'M-2', code: b.code, want: 100, total: 100 });
  t.run('block', { orderNum: b.num, note: 'загублено' });
  bank(t, c.num, 1180, 1180);
  bank(t, a.num, 1180, 80); // повернули лише доставку
  const { totals: s } = t.run('list');
  assert.deepEqual(s, { count: 2, sold: 2000, spent: 400, held: 200, left: 500, frozen: 900, refunded: 1260, waiting: 1 });
  assert.equal(s.sold, s.spent + s.held + s.left + s.frozen);
  const one = t.run('row', { orderNum: a.num });
  assert.deepEqual(one.cert, t.run('list').certs.find((x) => x.orderNum === a.num), 'той самий вигляд, що й у списку');
  assert.deepEqual([one.spend, t.run('row', { orderNum: 'M-1' }).cert, t.run('row', { orderNum: 'M-1' }).spend.amount], [null, null, 300]);
  assert.deepEqual(t.run('row', { orderNum: 'немає' }), { ok: true, cert: null, spend: null });
});

check('ручне списання знає про доставку', () => {
  const t = ledger();
  const { code } = born(t);
  const a = t.run('apply', { orderNum: 'M-1', code, want: 700, shipping: 90 });
  assert.deepEqual([a.spend.amount, a.spend.due, a.cert.left], [700, 90, 300]);
  // доплату ще не внесли: разом зі списанням має згаснути і її рахунок
  const rev = t.run('order', { orderNum: 'M-1' }).rev;
  t.run('invoice', { orderNum: 'M-1', invoiceId: 'I9', rev });
  assert.equal(t.run('back', { orderNum: 'M-1' }).reason, 'busy');
  assert.equal(t.run('back', { orderNum: 'M-1', dead: 'I9' }).cert.left, 1000);

  // бронь, за яку вже внесли частину: рахунок оплачено, гасити нема чого
  const h = t.run('hold', { orderNum: 'R-1', code, want: 900, shipping: 300 });
  t.run('invoice', { orderNum: 'R-1', invoiceId: 'I1', rev: h.rev });
  bank(t, 'R-1', 'I1', 100);
  assert.equal(t.run('back', { orderNum: 'R-1', dead: 'I1' }).cert.left, 1000);
  bank(t, 'R-1', 'I1', 300);
  assert.equal(t.run('look', { code }).left, 1000, 'повернене руками гроші самі не заберуть');
});

check('новина чекає, доки не скажуть «сказано»', () => {
  const t = ledger();
  t.run('create', BUY);
  const n = bank(t, BUY.orderNum, 1180).news[0];
  assert.equal(evs(t.run('sync', {})), '', 'хвилина ще не минула');
  // Telegram лежить годину: новина озивається з будь-яким запитом, дедалі рідше
  let said = 0;
  for (let i = 0; i < 60; i++) {
    clock += 60e3;
    if (evs(t.run('look', { code: 'RG-22222-22222' })) === 'active') said++;
  }
  assert.ok(said >= 4 && said <= 6, 'сказано ' + said);
  t.run('sent', { ids: [n.id] });
  clock += 7200e3;
  assert.equal(evs(t.run('sync', {})), '');

  // списання — теж: загублена відповідь take не сміє ховати витрачене
  t.run('hold', { orderNum: 'R-1', code: cert(t).code, want: 300, shipping: 0 });
  t.run('take', { orderNum: 'R-1', code: cert(t).code });
  clock += 61e3;
  assert.equal(evs(t.run('sync', {})), 'covered');
});

check('збій відкидає і гроші, і новину', () => {
  const t = ledger();
  t.run('create', BUY);
  const { tell } = t.l;
  t.l.tell = () => { throw new Error('диск'); };
  assert.throws(() => bank(t, BUY.orderNum, 1180));
  t.l.tell = tell;
  assert.equal(t.all('SELECT * FROM pays').length, 0);
  assert.equal(evs(bank(t, BUY.orderNum, 1180)), 'active', 'повтор доводить до кінця');
});

check('неоплачене зникає за 60 днів, а оплачене частково — ні', () => {
  const t = ledger();
  t.run('create', BUY);
  t.run('create', { ...BUY, orderNum: 'G-261224-00002' });
  bank(t, 'G-261224-00002', 100);
  clock += 59 * 86400e3;
  t.run('create', { ...BUY, orderNum: 'G-261224-00003' });
  assert.equal(t.all('SELECT * FROM certs').length, 3);
  clock += 2 * 86400e3;
  t.run('create', { ...BUY, orderNum: 'G-261224-00004' });
  assert.deepEqual(t.all('SELECT order_num AS n FROM certs ORDER BY 1').map((r) => r.n.slice(-1)), ['2', '3', '4']);
});

check('сміття справжніх не витісняє', () => {
  const t = ledger();
  const { code, num } = born(t);
  t.run('hold', { orderNum: 'R-1', code, want: 100, shipping: 0, phone: '+380 97 111 22 33' });
  t.run('take', { orderNum: 'R-1', code });
  for (let i = 0; i < 2100; i++) {
    clock++;
    t.run('create', { ...BUY, orderNum: 'G-261224-' + (10000 + i) });
    t.run('hold', { orderNum: 'R-9' + i, code, want: 100, shipping: 5 });
    t.run('release', { orderNum: 'R-9' + i });
  }
  const v = t.run('sync', {});
  assert.deepEqual([Object.keys(v.certs).length, Object.keys(v.spends).length], [1000, 2000]);
  assert.deepEqual(v.spends['R-1'], { code, off: 100, returned: 0, due: 0, state: 'spent', tail: '971112233', gone: '' });
  assert.ok(v.spends['R-92099'], 'відпущені приходять теж');
  assert.deepEqual(v.certs[num], {
    code, nominal: 1000, left: 900, state: 'active', kind: 'print', toName: 'Олена', note: '', who: 'other', via: '', at: '',
    buyer: { name: buyer.name, phone: buyer.phone }, receiver: { name: 'Олена Пчілка', phone: '0501112233' },
    delivery: BUY.delivery, email: buyer.email, comment: '', paid: v.certs[num].paid, mail: '', given: 0, kept: 0
  });
  assert.ok(v.certs[num].paid > 0);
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

check('банк відмовив, а друге повернення вдалось: порада не лишається старою', () => {
  const inv = 'I-' + BUY.orderNum;
  const refused = () => {
    const t = ledger();
    const { code, num } = born(t);
    bank(t, num, 1180, 0, 1180);
    const r = t.run('bank', { orderNum: num, list: [{ ...bill(inv, 1180, 0, 0, 1), sure: true }] });
    assert.match(r.cert.note, /Банк відхилив/);
    t.run('sent', { ids: r.news.map((n) => n.id) });
    return { t, code, num, go: (step, more) => t.run('refund', { orderNum: num, invoice: inv, step, ...more }) };
  };
  const whole = 'Кошти за сертифікат повернуто';
  const shut = ({ t, code, num }) => {
    const r = t.run('unblock', { orderNum: num });
    assert.deepEqual([r.ok, r.reason], [false, 'refunded']);
    assert.match(r.error, /1\u00a0180\u00a0грн із 1\u00a0180/);
    assert.equal(t.run('look', { code }).reason, 'blocked');
  };

  // з адмінки, одразу вдало
  let x = refused();
  let a = x.go('start', { amount: 0 });
  assert.equal(a.cert.note, 'Повернення ще йде');
  const end = x.go('done', { newsId: a.newsId, list: [bill(inv, 1180, 1180, 0, 1)] });
  assert.deepEqual([end.cert.note, end.news.at(-1).cert.note], [whole, whole]);
  shut(x);

  // спершу «обробляється»
  x = refused();
  a = x.go('start', { amount: 0 });
  assert.equal(x.go('wait', { newsId: a.newsId, list: [bill(inv, 1180, 0, 1180, 1)] }).cert.note, 'Повернення ще йде');
  const r = bank(x.t, x.num, 1180, 1180, 0, 1);
  assert.deepEqual([evs(r), r.news[0].cert.note], ['refunded', whole]);
  shut(x);

  // у кабінеті банку й частинами: примітка йде за грошима до кінця
  x = refused();
  assert.match(bank(x.t, x.num, 1180, 400, 0, 1).cert.note, /частково: 400 .*розблокуйте/);
  assert.equal(bank(x.t, x.num, 1180, 1180, 0, 1).cert.note, whole);
  shut(x);

  // відмовив і вдруге — порада чинна, сам код не відкривається
  x = refused();
  a = x.go('start', { amount: 0 });
  const no2 = x.go('no', { newsId: a.newsId });
  assert.deepEqual([no2.cert.state, /Банк відхилив/.test(no2.cert.note)], ['blocked', true]);
  assert.equal(x.t.run('unblock', { orderNum: x.num }).cert.state, 'active');

  // закрила людина — її слова цілі, а розблокувати однаково не можна
  const t = ledger();
  const { code, num } = born(t);
  t.run('block', { orderNum: num, note: 'Код украли' });
  assert.equal(bank(t, num, 1180, 1180).cert.note, 'Код украли');
  shut({ t, code, num });
});

check('часткове повернення: порада й кнопка не сперечаються', () => {
  // послуга 100, доставка 80: з 180 від номіналу не лишилось нічого
  for (const [back, may] of [[200, true], [999, true], [1000, false], [1100, false], [1180, false]]) {
    const t = ledger();
    const { num } = born(t);
    const { note } = bank(t, num, 1180, back).cert;
    assert.equal(/розблокуйте/.test(note), may, note);
    assert.equal(t.run('unblock', { orderNum: num }).ok, may, String(back));
  }
  // рядок відновили руками: про гроші нічого не відомо
  const t = ledger();
  t.run('create', BUY);
  t.all("UPDATE certs SET state = 'blocked', code = 'RG-22222-33333'");
  assert.equal(t.run('unblock', { orderNum: BUY.orderNum }).ok, true);
});

/* ---------- Покупку оформили наново ---------- */

check('новий номер замість старого: за старим грошей не взяти', () => {
  const t = ledger();
  const { code } = born(t);
  // names: 'R-A' — із кодом, '-R-A' — спроба карткою, без коду
  const swap = (by, names, more = {}) => t.run('replace', {
    by, olds: names.map((n) => n[0] === '-' ? { orderNum: n.slice(1), code: '' } : { orderNum: n, code }), seen: [], sure: true, ...more
  });
  const hold = (orderNum, want = 700, more) => t.run('hold', { orderNum, code, want, shipping: 0, ...more });
  const st = (o) => { const s = t.run('order', { orderNum: o }).spend; return [s.state, s.gone]; };
  const skip = { ok: true, changed: false };

  hold('R-A');
  // чужий код, порожній, сам на себе, невідомий номер — поле не діє й мовчить
  for (const olds of [[{ orderNum: 'R-A', code: 'RG-22222-22222' }], [{ orderNum: 'R-A' }], [{ orderNum: 'R-B', code }], [{ orderNum: 'R-нема', code }], [null, 7], 'x', undefined]) {
    assert.deepEqual(t.run('replace', { by: 'R-B', olds }), skip);
  }
  assert.deepEqual(swap('', ['R-A']), skip);
  assert.deepEqual(st('R-A'), ['held', '']);
  assert.equal(swap('R-B', ['R-A']).changed, true);
  assert.deepEqual([st('R-A'), cert(t).left], [['back', 'R-B'], 1000], 'гроші вільні для нового');
  assert.deepEqual(swap('R-B', ['R-A']), skip, 'відповідь загубилась — повтор той самий');
  hold('R-B');
  assert.equal(swap('R-B', ['R-A']).ok, true);
  for (const admin of [false, true]) {
    const r = t.run('take', { orderNum: 'R-A', code, admin });
    assert.deepEqual([r.reason, r.gone, /R-B/.test(r.error)], ['back', true, admin], 'нового номера стороннім не кажемо');
  }
  assert.deepEqual([hold('R-A').gone, t.run('release', { orderNum: 'R-A', plain: 700 }).reason], [true, 'gone']);

  // третя спроба названа повністю: усі вказують на чинну
  assert.equal(swap('R-C', ['R-A', 'R-B']).changed, true);
  assert.deepEqual([st('R-A'), st('R-B')], [['back', 'R-C'], ['back', 'R-C']]);
  hold('R-C');
  // запізнілі запити: про №C вони не чули, тож нічого не міняють
  for (const [by, names] of [['R-B', ['R-A']], ['R-X', ['R-A']], ['R-X', ['R-A', 'R-B']], ['R-B', []]]) {
    const r = names.length ? swap(by, names) : hold(by);
    assert.deepEqual([r.ok, r.reason, r.gone], [false, 'num', true], by + ' ← ' + names);
  }
  assert.deepEqual([st('R-C'), cert(t).left], [['held', ''], 300], 'прийняте ціле');
  // заміна вдалась, а поки питали банк, прийшла ще новіша
  assert.equal(hold('R-Y', 100, { olds: [{ orderNum: 'R-A', code }] }).gone, true);
  assert.equal(t.run('order', { orderNum: 'R-Y' }).spend, undefined);

  // №D — картка, рядка не має; далі №E
  assert.equal(swap('R-D', ['R-A', 'R-B', 'R-C']).changed, true);
  const card = (list, sure = true) => swap('R-E', ['R-A', 'R-B', 'R-C', '-R-D'], { seen: [['R-D', list]], sure });
  assert.equal(card([], false).reason, 'look', 'банк промовчав — не вгадуємо');
  const paid = card([bill('x', 700)]);
  assert.deepEqual([paid.reason, paid.paid, paid.orderNum], ['before', true, 'R-D']);
  assert.equal(card([bill('x', 700, 700)]).ok, true);
  assert.deepEqual(['R-A', 'R-B', 'R-C'].map((n) => st(n)[1]), ['R-E', 'R-E', 'R-E'], 'на №D ніхто не вказує');
  assert.deepEqual(t.run('gone', { by: 'R-E', nums: ['R-C', 'R-A', 'R-A', 'R-D', 'x', null] }).nums, ['R-C', 'R-A']);
  assert.deepEqual([t.run('gone', { by: 'R-D', nums: ['R-A'] }).nums, t.run('gone', { by: '', nums: ['R-E'] }).nums], [[], []]);

  // списано — нового не буде, і решти названих теж не чіпаємо
  hold('R-E');
  t.run('take', { orderNum: 'R-E', code });
  hold('R-F', 100);
  const no2 = swap('R-G', ['R-F', 'R-E']);
  assert.deepEqual([no2.reason, no2.paid, no2.orderNum, st('R-E'), st('R-F')], ['before', true, 'R-E', ['spent', ''], ['held', '']]);
  // менеджер скасував — замовлення вже нічого не винне
  t.run('back', { orderNum: 'R-E' });
  assert.equal(swap('R-G', ['R-F', 'R-E']).ok, true);
  // і вирішив, що чинне таки старе
  t.run('apply', { orderNum: 'R-A', code, want: 100 });
  assert.deepEqual(st('R-A'), ['spent', '']);
});

check('заміна міняє лише рядки з доведеним кодом', () => {
  const t = ledger();
  const mine = born(t).code;
  const his = born(t, 1000, 'G-261224-00002').code;
  const st = (o) => { const s = t.run('order', { orderNum: o }).spend; return [s.state, s.plain, s.gone]; };
  const swap = (by, olds) => t.run('replace', { by, olds: olds.map(([orderNum, code]) => ({ orderNum, code })), seen: [], sure: true });
  // чоловік: P замінено на V, а за V він передумав і платить карткою
  t.run('hold', { orderNum: 'R-P', code: his, want: 500, shipping: 0 });
  swap('R-V', [['R-P', his]]);
  t.run('hold', { orderNum: 'R-V', code: his, want: 1500, shipping: 0 });
  const free = t.run('release', { orderNum: 'R-V', plain: 1500 });
  assert.equal(t.run('invoice', { orderNum: 'R-V', invoiceId: 'IV', rev: free.rev }).ok, true);
  // стороння: своя A → V → B
  t.run('hold', { orderNum: 'R-A', code: mine, want: 500, shipping: 0 });
  assert.equal(swap('R-V', [['R-A', mine]]).ok, true);
  assert.deepEqual(swap('R-B', [['R-A', mine], ['R-V', '']]), { ok: true, changed: true }, 'чужого рахунку гасити не просимо');
  assert.deepEqual([st('R-V'), st('R-P')], [['back', 1500, ''], ['back', 0, 'R-V']], 'чуже ціле, і веде куди вело');
  assert.equal(t.run('order', { orderNum: 'R-V' }).invoice, 'IV');
  assert.deepEqual(st('R-A'), ['back', 0, 'R-B']);
  // а за чужим номером уже заплачено — двічі не беремо
  swap('R-V', [['R-A', mine]]);
  t.run('hold', { orderNum: 'R-C', code: mine, want: 500, shipping: 0 });
  swap('R-V', [['R-C', mine]]);
  bank(t, 'R-V', 'IV', 1500);
  const r = swap('R-D', [['R-C', mine], ['R-V', '']]);
  assert.deepEqual([r.reason, r.orderNum], ['before', 'R-V']);
});

check('замінене з доплатою: рахунок, гроші в останню мить', () => {
  const t = ledger();
  const { code } = born(t);
  const swap = (more = {}) => t.run('replace', { by: 'R-B', olds: [{ orderNum: 'R-A', code }], seen: [['R-A', []]], sure: true, ...more });
  let h = t.run('hold', { orderNum: 'R-A', code, want: 1000, shipping: 80 });
  h = t.run('invoice', { orderNum: 'R-A', invoiceId: 'X', rev: h.rev });
  assert.deepEqual([swap().reason, swap().invoice], ['busy', 'X']);
  // оплату показала виписка, а вебхук іще в дорозі
  const u = ledger();
  const c = born(u).code;
  u.run('hold', { orderNum: 'R-A', code: c, want: 1000, shipping: 80 });
  const paid = u.run('replace', { by: 'R-B', olds: [{ orderNum: 'R-A', code: c }], seen: [['R-A', [bill('X', 80)]]], dead: ['X'] });
  assert.deepEqual([paid.reason, paid.paid, u.run('order', { orderNum: 'R-A' }).spend.state], ['before', true, 'spent']);

  assert.equal(swap({ dead: ['X'] }).changed, true);
  // рахунок, який саме робили за старим, уже зайвий
  assert.equal(t.run('invoice', { orderNum: 'R-A', invoiceId: 'Y', rev: h.rev }).reason, 'stale');
  // і доплата, і повна ціна — друга оплата тієї самої покупки, а не «знову списано»
  for (const [i, sum] of [80, 1080].entries()) {
    const r = bank(t, 'R-A', 'X' + i, sum);
    assert.deepEqual([evs(r), r.news[0].gone, r.spend.state, cert(t).left], ['lost', 'R-B', 'back', 1000]);
    t.run('sent', { ids: r.news.map((n) => n.id) });
  }
  // гроші там уже є: повтор нового другої оплати не починає
  assert.deepEqual([swap().reason, swap().paid], ['before', true]);
  assert.equal(t.run('sync', {}).spends['R-A'].gone, 'R-B');
  assert.equal(t.run('list').certs[0].spends[0].gone, 'R-B');
});

/* ---------- Кабінет покупця ---------- */

const G = (n) => 'G-261224-1' + String(n).padStart(4, '0');
/** Оплачена купівля з власною формою. */
function bought(t, n, over = {}) {
  const c = t.run('create', { ...BUY, orderNum: G(n), ...over });
  assert.equal(c.ok, true, c.error);
  return bank(t, G(n), 'I' + n, 5000).cert;
}
const SELF = { who: 'self', receiver: undefined, toName: 'Тарас' };
const MAIL = { kind: 'online', via: 'email', at: ' Olena@X.ua ', receiver: undefined };
const seen = (t, d) => t.run('wallet', d).certs.map((c) => c.code);

check('кабінет: чиє це і коли видно', () => {
  const t = ledger();
  const own = bought(t, 1, SELF);
  assert.deepEqual(seen(t, { mail: 'T@Example.com' }), [own.code], 'регістр пошти неважливий');
  assert.deepEqual(seen(t, { mail: 'x@example.com' }), []);
  assert.deepEqual(seen(t, { phone: buyer.phone, email: buyer.email }), [], 'за вписаним коду не показуємо');

  // електронний іншій людині: до надсилання — ані коду, ані натяку
  const gift = bought(t, 2, MAIL);
  assert.deepEqual([seen(t, { mail: 'olena@x.ua' }), t.run('wallet', { email: 'olena@x.ua' }).hint], [[], '']);
  assert.ok(!seen(t, { mail: buyer.email }).includes(gift.code), 'покупець коду подарунка не бачить');
  t.run('sync', { given: [G(2), G(9), '', null] });
  assert.deepEqual([seen(t, { mail: 'olena@x.ua' }), t.run('wallet', { email: 'OLENA@x.ua' }).hint], [[gift.code], 'mail']);
  assert.deepEqual(t.run('wallet', { mail: 'olena@x.ua' }).certs[0], {
    code: gift.code, nominal: 1000, left: 1000, state: 'active', toName: 'Олена', kind: 'online', paid: clock, mine: true
  });

  // друкований: лише телефон, і лише підказка
  bought(t, 3);
  assert.equal(t.run('wallet', { phone: '0501112233' }).hint, '', 'посилка ще їде');
  t.run('sync', { given: [G(3)] });
  assert.deepEqual(t.run('wallet', { phone: '+380 50 111-22-33' }), { ok: true, certs: [], hint: 'phone' });
  assert.equal(t.run('wallet', { phone: '0501112233', email: 'olena@x.ua' }).hint, 'mail', 'обидва збіглись');
  assert.equal(t.run('wallet', { phone: '501112' }).hint, '', 'шматок телефону — не телефон');

  // неоплачене не видно й не відкривається наперед
  t.run('create', { ...BUY, ...MAIL, orderNum: G(4), at: 'p@x.ua' });
  t.run('sync', { given: [G(4)] });
  bank(t, G(4), 'I4', 5000);
  assert.deepEqual(seen(t, { mail: 'p@x.ua' }), []);
  // given ставиться раз
  const at = cert(t, G(2)).given;
  clock += 5000;
  t.run('sync', { given: [G(2)] });
  assert.equal(cert(t, G(2)).given, at);
  t.run('create', { ...BUY, ...MAIL, orderNum: G(5) });
  for (const [via, to, tail] of [['telegram', '@olena', ''], ['telegram', 't.me/+380501112233', ''], ['viber', '+38 (050) 111-22-33', '501112233'], ['email', 'не пошта', '']]) {
    const n = G(6);
    t.run('create', { ...BUY, ...MAIL, via, at: to, orderNum: n });
    const [r] = t.all('SELECT mail, tail, given FROM certs WHERE order_num = ?', n);
    assert.deepEqual({ ...r }, { mail: '', tail, given: 0 }, to);
  }
});

check('кабінет: мій чи куплений у подарунок', () => {
  const t = ledger();
  let n = 0;
  for (const [name, toName, mine] of [
    ['Олена Ковальчук', 'Олена', true], ['Олена Ковальчук', ' ковальчук  ОЛЕНА ', true], ['Олена Ковальчук', 'Олена Ковальчук', true],
    ['Тарас Шевченко', 'Олена Шевченко', false], ['Тарас Шевченко', 'Тарас і Олена', false], ['Тарас Шевченко', 'Т. Шевченко', true],
    ['Марʼяна Нечуй-Левицька', "мар'яна", true], ['Мар’яна Нечуй–Левицька', 'МАР`ЯНА НЕЧУЙ-ЛЕВИЦЬКА', true], ['Марʼяна', 'Марина', false],
    ['Андрій', 'Андрі\u0438\u0306', true], ['Тарас Ковальчук', 'О. Ковальчук', false], ['Олена Ковальчук', 'О. Ковальчук', true],
    ['Олена Ковальчук', 'О.К.', true], ['Олена Ковальчук', 'О. Олена', false], ['Олена Ковальчук', 'К. К.', false], ['О. Ковальчук', 'Олена Ковальчук', false],
    ['Тарас', '🎄', false], ['Тарас', '…', false]
  ]) {
    const c = bought(t, n++, { ...SELF, toName, buyer: { ...buyer, name } });
    assert.equal(t.run('wallet', { mail: buyer.email }).certs.find((x) => x.code === c.code).mine, mine, name + ' ← ' + toName);
  }
  const u = ledger();
  const c = bought(u, 1, { ...SELF, toName: 'Олена' });
  assert.equal(u.run('wallet', { phone: buyer.phone, email: buyer.email }).hint, '', 'про чужий подарунок не нагадуємо');
  // увів код, щоб глянути залишок, — подарунок лишається подарунком
  const k = u.run('keep', { uid: 'u1', mail: buyer.email, code: c.code });
  assert.deepEqual([k.ok, k.had, k.cert.mine], [true, true, false]);
  assert.equal(u.run('wallet', { uid: 'u1', mail: buyer.email }).certs[0].mine, false);
  const v = ledger();
  bought(v, 1, SELF);
  assert.equal(v.run('wallet', { phone: buyer.phone }).hint, 'phone');
  assert.equal(v.run('wallet', { phone: buyer.phone, mail: buyer.email }).hint, '', 'уже перед очима');
});

check('кабінет: залишок, порядок, закриті й повернені', () => {
  const t = ledger();
  const all = [];
  for (let i = 1; i <= 5; i++) { clock += 1000; all.push(bought(t, i, SELF)); }
  const [a, b, c, d, e] = all;
  t.run('hold', { orderNum: 'R-1', code: a.code, want: 300, shipping: 0 });
  assert.equal(t.run('wallet', { mail: buyer.email }).certs.at(-1).left, 1000, 'відкладене ще його');
  t.run('hold', { orderNum: 'R-2', code: b.code, want: 1000, shipping: 0 });
  t.run('take', { orderNum: 'R-2', code: b.code });
  t.run('block', { orderNum: e.orderNum });
  const got = t.run('wallet', { mail: buyer.email }).certs;
  assert.deepEqual(got.map((x) => [x.code, x.left, x.state]), [
    [d.code, 1000, 'active'], [c.code, 1000, 'active'], [a.code, 1000, 'active'], [b.code, 0, 'active'], [e.code, 1000, 'blocked']
  ]);
  bank(t, G(3), 'I3', 5000, 5000);
  assert.ok(!seen(t, { mail: buyer.email }).includes(c.code), 'повернене не показуємо');
  // витрачений і закритий не нагадують про себе
  const u = ledger();
  const x = bought(u, 1, SELF);
  u.run('block', { orderNum: G(1) });
  assert.equal(u.run('wallet', { phone: buyer.phone }).hint, '');
  u.run('unblock', { orderNum: G(1) });
  u.run('hold', { orderNum: 'R-1', code: x.code, want: 1000, shipping: 0 });
  assert.equal(u.run('wallet', { phone: buyer.phone }).hint, 'phone');
  u.run('take', { orderNum: 'R-1', code: x.code });
  assert.equal(u.run('wallet', { phone: buyer.phone }).hint, '');
});

check('кабінет: купував, увійшовши', () => {
  const t = ledger();
  const a = t.run('create', { ...BUY, ...SELF, orderNum: G(1), buyer: { ...buyer, email: '' } });
  t.run('invoice', { orderNum: G(1), invoiceId: 'I1', rev: a.rev });
  assert.equal(t.run('own', { orderNum: G(1), invoice: 'чужий', uid: 'u1' }).changed, false, 'рахунок не цієї купівлі');
  assert.equal(t.run('own', { orderNum: G(1), invoice: 'I1', uid: 'a/b' }).changed, false);
  assert.equal(t.run('own', { orderNum: G(1), invoice: 'I1', uid: 'u1' }).changed, true);
  assert.equal(t.run('own', { orderNum: G(1), invoice: 'I1', uid: 'u2' }).changed, false, 'власника вже є');
  assert.deepEqual(seen(t, { uid: 'u1' }), [], 'не оплачено');
  const { code } = bank(t, G(1), 'I1', 5000).cert;
  assert.deepEqual([seen(t, { uid: 'u1' }), seen(t, { uid: 'u2' }), seen(t, { uid: '' }), seen(t, {})], [[code], [], [], []]);

  const b = t.run('create', { ...BUY, orderNum: G(2) });
  t.run('invoice', { orderNum: G(2), invoiceId: 'I2', rev: b.rev });
  assert.equal(t.run('own', { orderNum: G(2), invoice: 'I2', uid: 'u1' }).changed, false, 'купив іншому — не його');
  // повтор форми до рахунку — власника визначаємо заново
  t.run('create', { ...BUY, ...SELF, orderNum: G(3) });
  t.run('create', { ...BUY, ...MAIL, orderNum: G(3) });
  assert.deepEqual({ ...t.all('SELECT mail, tail, uid, given FROM certs WHERE order_num = ?', G(3))[0] }, { mail: 'olena@x.ua', tail: '', uid: '', given: 0 });
});

check('додати код у кабінет', () => {
  const t = ledger();
  const a = bought(t, 1);
  const keep = (code, uid = 'u1') => t.run('keep', { uid, code });
  assert.deepEqual(keep(a.code.toLowerCase().replace(/-/g, ' ')).cert, {
    code: a.code, nominal: 1000, left: 1000, state: 'active', toName: 'Олена', kind: 'print', paid: clock, mine: true
  });
  assert.equal(keep(a.code).ok, true, 'повтор');
  assert.equal(t.all('SELECT * FROM keeps').length, 1);
  assert.deepEqual([keep('RG-1').reason, keep('RG-22222-22222').reason, keep(a.code, '').reason, keep(a.code, '../x').reason], ['shape', 'missing', 'auth', 'auth']);
  assert.deepEqual([seen(t, { uid: 'u1' }), seen(t, { uid: 'u2' })], [[a.code], []], 'given ще 0, але код він знає');

  t.run('hold', { orderNum: 'R-1', code: a.code, want: 1000, shipping: 0 });
  assert.equal(keep(a.code, 'u2').ok, true, 'код щойно застосували');
  t.run('take', { orderNum: 'R-1', code: a.code });
  assert.deepEqual([keep(a.code, 'u3').reason, keep(a.code).cert.left], ['empty', 0]);
  t.run('block', { orderNum: G(1) });
  assert.deepEqual([keep(a.code, 'u3').reason, keep(a.code).cert.state], ['blocked', 'blocked']);
  bank(t, G(1), 'I1', 5000, 5000);
  assert.deepEqual([keep(a.code).reason, seen(t, { uid: 'u1' })], ['blocked', []]);
  assert.equal(t.run('list').certs[0].kept, 2);

  // тридцять, далі витісняється найдавніший
  const w = ledger();
  const codes = [];
  for (let i = 0; i < 32; i++) {
    clock += 1000;
    const num = 'G-261224-2' + String(i).padStart(4, '0');
    w.run('create', { ...BUY, orderNum: num });
    codes.push(bank(w, num, 'K' + i, 1180).cert.code);
    assert.equal(w.run('keep', { uid: 'u1', code: codes[i] }).ok, true);
  }
  assert.deepEqual(seen(w, { uid: 'u1' }), codes.slice(2).reverse());
  assert.equal(w.all('SELECT * FROM keeps').length, 30);
  // а за поштою їх буває й більше — у відповіді однаково тридцять
  w.all("UPDATE certs SET mail = 'o@x.ua', given = 1");
  assert.deepEqual(seen(w, { mail: 'o@x.ua' }), codes.slice(2).reverse());
});

check('куплений подарунок від уведеного коду своїм не стає', () => {
  // купив собі, на сертифікаті — брат; uid — купував, увійшовши
  const make = (over = {}, uid = '') => {
    const t = ledger();
    const r = t.run('create', { ...BUY, ...SELF, toName: 'Олена', orderNum: G(1), ...over });
    t.run('invoice', { orderNum: G(1), invoiceId: 'I1', rev: r.rev });
    if (uid) t.run('own', { orderNum: G(1), invoice: 'I1', uid });
    const { code } = bank(t, G(1), 'I1', 5000).cert;
    const keep = (who) => { const k = t.run('keep', { code, ...who }); return [k.ok, k.had, k.cert && k.cert.mine]; };
    return { t, code, keep, kept: () => t.all('SELECT * FROM keeps').length, mine: (who) => t.run('wallet', who).certs.map((c) => c.mine) };
  };
  const noMail = { buyer: { ...buyer, email: '' } };
  const him = { uid: 'u1', mail: buyer.email };

  // за входом під час купівлі й за підтвердженою поштою; повтор — те саме
  for (const [x, who] of [[make(noMail, 'u1'), { uid: 'u1', mail: '' }], [make(), { ...him, mail: ' T@Example.com ' }]]) {
    for (let i = 0; i < 2; i++) assert.deepEqual(x.keep(who), [true, true, false]);
    assert.deepEqual([x.kept(), x.mine(who)], [0, [false]]);
    // брат увів той самий код у себе: у нього — його, у покупця — подарунок
    const bro = { uid: 'u2', mail: 'bro@x.ua' };
    assert.deepEqual([x.keep(bro), x.keep(bro)], [[true, false, true], [true, true, true]]);
    assert.deepEqual([x.keep(who), x.mine(bro), x.mine(who), x.kept()], [[true, true, false], [true], [false], 1]);
  }
  // пошти не підтвердив — воркер її не каже, і це звичайний уведений код
  const a = make();
  assert.deepEqual([a.keep({ uid: 'u1', mail: '' }), a.mine({ uid: 'u1' })], [[true, false, true], [true]]);
  assert.deepEqual([a.keep(him), a.mine(him)], [[true, true, true], [true]], 'уже доданий лишається доданим');
  // купівля без пошти не належить кожному, хто без пошти
  const b = make(noMail);
  assert.deepEqual(b.keep({ uid: 'u1', mail: '' }), [true, false, true]);

  // менеджер віддав сертифікат братові: покупцеві це вже чужий код
  const c = make({}, 'u1');
  c.t.run('mail', { orderNum: G(1), mail: 'bro@x.ua' });
  assert.deepEqual([c.keep({ uid: 'u2', mail: 'bro@x.ua' }), c.keep(him)], [[true, true, true], [true, false, true]]);
  assert.equal(c.kept(), 2);

  // витрачений і закритий він однаково бачить у кабінеті, повернений — ні
  const d = make();
  d.t.run('hold', { orderNum: 'R-1', code: d.code, want: 1000, shipping: 0 });
  d.t.run('take', { orderNum: 'R-1', code: d.code });
  assert.deepEqual([d.keep(him), d.t.run('keep', { ...him, code: d.code }).cert.left], [[true, true, false], 0]);
  const e = make();
  e.t.run('block', { orderNum: G(1) });
  assert.deepEqual([e.keep(him), e.t.run('keep', { ...him, code: e.code }).cert.state], [[true, true, false], 'blocked']);
  bank(e.t, G(1), 'I1', 5000, 5000);
  assert.deepEqual([e.t.run('keep', { ...him, code: e.code }).reason, e.kept()], ['blocked', 0]);

  // на своє імʼя — його, як і було; подарунок, що ще їде, у кабінеті не був
  const f = make({ toName: 'Тарас' });
  assert.deepEqual([f.keep(him), f.kept()], [[true, true, true], 1]);
  const g = make({ ...MAIL, who: 'other' });
  const her = { uid: 'u3', mail: 'olena@x.ua' };
  assert.deepEqual([g.keep(her), g.mine(her)], [[true, false, true], [true]]);
});

check('власник надіслав сертифікат сам', () => {
  const t = ledger();
  const handed = (n) => t.run('handed', { orderNum: G(n) });
  const moves = () => t.all("SELECT order_num, code, amount, who FROM moves WHERE op = 'handed'").map((m) => ({ ...m }));
  t.run('create', { ...BUY, ...MAIL, orderNum: G(1) });
  assert.deepEqual([handed(1).reason, handed(9).reason, moves()], ['waiting', 'missing', []]);
  const c = bought(t, 2, MAIL);
  assert.deepEqual([c.handed, c.given], [0, 0]);
  const at = (clock += 5000);
  const r = handed(2);
  assert.deepEqual([r.ok, r.changed, r.cert.handed, r.cert.given, r.cert.left], [true, true, at, at, 1000]);
  assert.deepEqual(seen(t, { mail: 'olena@x.ua' }), [c.code], 'подарунок уже в руках');
  clock += 5000;
  const again = handed(2);
  assert.deepEqual([again.ok, again.changed, again.cert.handed, again.cert.given], [true, false, at, at]);
  assert.deepEqual(moves(), [{ order_num: G(2), code: c.code, amount: 0, who: 'admin' }]);
  assert.deepEqual([t.run('list').certs.find((x) => x.code === c.code).handed, t.run('row', { orderNum: G(2) }).cert.handed], [at, at]);
  // видно було й раніше — коли саме, не переписуємо; закритий теж могли надіслати
  const own = bought(t, 3, SELF);
  t.run('block', { orderNum: G(3) });
  clock += 5000;
  assert.deepEqual([handed(3).cert.given, handed(3).cert.handed, cert(t, G(3)).state], [own.given, clock, 'blocked']);
});

check('менеджер змінює пошту', () => {
  const t = ledger();
  const a = t.run('create', { ...BUY, ...SELF, toName: 'Олена', orderNum: G(1) });
  t.run('invoice', { orderNum: G(1), invoiceId: 'I1', rev: a.rev });
  t.run('own', { orderNum: G(1), invoice: 'I1', uid: 'u1' });
  const { code } = bank(t, G(1), 'I1', 5000).cert;
  const mail = (m, n = 1) => t.run('mail', { orderNum: G(n), mail: m });
  for (const bad of ['olena', 'a@b', 'a b@x.ua', 'a@x.ua, b@x.ua', 'x'.repeat(130) + '@x.ua']) assert.equal(mail(bad).reason, 'mail', bad);
  const r = mail(' Olena@X.ua');
  assert.deepEqual([r.ok, r.changed, r.cert.mail], [true, true, 'olena@x.ua']);
  assert.equal(mail('olena@x.ua').changed, false);
  // у кабінеті покупця коду вже немає: ні за uid, ні за поштою
  assert.deepEqual([seen(t, { uid: 'u1', mail: buyer.email }), t.run('wallet', { phone: buyer.phone, email: buyer.email }).hint], [[], '']);
  assert.deepEqual(t.run('wallet', { mail: 'olena@x.ua' }).certs.map((c) => [c.code, c.mine]), [[code, true]], 'прийшло як отримувачу');
  t.run('keep', { uid: 'u9', code });
  assert.deepEqual([mail('').cert.mail, seen(t, { mail: 'olena@x.ua' }), seen(t, { uid: 'u9' })], ['', [], [code]]);
  assert.equal(mail('a@x.ua', 7).reason, 'missing');
  assert.deepEqual(t.all("SELECT op, amount, who FROM moves WHERE op = 'mail'").map((m) => ({ ...m })), [{ op: 'mail', amount: 0, who: 'admin' }, { op: 'mail', amount: 0, who: 'admin' }]);

  // друкований ще їде: нова пошта відкриває, відвʼязана — ні
  bought(t, 2);
  assert.deepEqual([mail('', 2).cert.given, t.run('wallet', { phone: '0501112233' }).hint], [0, '']);
  assert.equal(mail('z@x.ua', 2).cert.given, clock);
});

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
    if (s.state === 'held') assert.ok(s.due === 0 || s.got < s.due, 'доплату внесли, а бронь стоїть');
  }
  // гроші в рядку — рівно ті, що за рахунками
  for (const r of t.all(`SELECT order_num, SUM(paid) AS p, SUM(back) AS b FROM pays GROUP BY order_num`)) {
    const row = t.all('SELECT took, got FROM certs WHERE order_num = ? UNION ALL SELECT took, got FROM spends WHERE order_num = ?', r.order_num, r.order_num)[0];
    assert.deepEqual([row.took * 100, row.got * 100], [r.p, r.p - r.b], 'рахунки не сходяться з рядком');
  }
}

/** Банк: рахунки за номером. Гроші лише додаються, а лист чи виписка
 *  може бути й учорашньою. */
function till(pick) {
  const all = new Map();
  let n = 0;
  return {
    nums: () => [...all.keys()],
    now: (num) => (all.get(num) || []).map((p) => p.at(-1)),
    step(num, sum) {
      if (!all.has(num)) all.set(num, []);
      const list = all.get(num);
      const p = list[pick(list.length + 1)];
      if (!p) { if (sum > 0) list.push([bill('B' + n++, sum)]); return; }
      const x = p.at(-1);
      const rest = x.paid - x.back;
      if (rest > 0 && pick(3) === 0) p.push({ ...x, back: x.back + (pick(2) ? rest : Math.min(rest, 100 * (1 + pick(300)))) });
    },
    // будь-який із колишніх станів
    old: (num) => (all.get(num) || []).filter(() => pick(4)).map((p) => p[pick(p.length)])
  };
}

let steps = 0;
const tally = {};
for (let seed = 1; seed <= 16; seed++) {
  const t = ledger();
  const pick = rng(seed);
  const born = new Map();
  const cash = till(pick);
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
      () => ['create', { ...BUY, orderNum: buy, nominal: 550 + pick(1500), }],
      () => { cash.step(buy, 550 + pick(2400)); return ['bank', { orderNum: buy, list: cash.old(buy) }]; },
      () => ['hold', { orderNum: num, code: anyCode(), want: pick(900), shipping: pick(2) * 80, dead }],
      () => ['hold', { orderNum: num, code: row.spend ? row.spend.code : anyCode(), want: pick(900), shipping: 80, dead }],
      () => ['invoice', { orderNum: num, invoiceId: 'I' + i, rev: pick(5) ? row.rev : 1 }],
      () => { cash.step(num, pick(3) ? (row.spend ? row.spend.due : 0) : pick(1500)); return ['bank', { orderNum: num, list: cash.old(num) }]; },
      () => ['release', { orderNum: num, dead, ...(pick(3) ? {} : { plain: 1 + pick(1500) }) }],
      () => ['back', { orderNum: num, dead, ...(pick(2) ? {} : { amount: pick(400) }) }],
      () => ['apply', { orderNum: num, code: anyCode(), want: pick(700) }],
      () => ['take', { orderNum: num, ...(pick(3) ? { code: row.spend ? row.spend.code : anyCode() } : { admin: true }) }],
      () => ['price', { orderNum: num, total: 80 + pick(1500), shipping: pick(2) * 80, dead }],
      () => ['replace', {
        by: orders[pick(orders.length)], dead: [dead], seen: orders.map((n) => [n, cash.old(n)]), sure: pick(8) > 0,
        olds: orders.filter(() => pick(3) === 0).map((n) => ({ orderNum: n, code: pick(4) ? (t.run('order', { orderNum: n }).spend || {}).code : anyCode() }))
      }],
      () => [pick(3) ? 'unblock' : 'block', { orderNum: buy, note: 'x' }],
      () => ['sync', { orders: cash.nums().map((n) => [n, cash.old(n)]) }]
    ][pick(14)]();
    const where = `зерно ${seed}, крок ${i}, ${op} ${JSON.stringify(data)}`;
    check(where, () => {
      const r = t.run(op, data);
      if (r.ok) for (const k of [op, ...(r.news || []).map((n) => 'news:' + n.event)]) tally[k] = (tally[k] || 0) + 1;
      invariants(t, born);
      if (r.ok && op === 'take') assert.ok(r.spend.state === 'spent' && (r.spend.due === 0 || r.spend.got >= r.spend.due), 'взяли без доплати');
      // «закрив усе» списує лише take: гроші, яких не чекали, — не підтвердження
      if (!['take', 'apply'].includes(op)) {
        for (const s of t.all(`SELECT * FROM spends WHERE state = 'spent' AND due = 0`)) assert.ok(before.has(s.order_num), op + ' списав недооформлене');
      }
      // сплачене зменшує лише адмінка
      if (op !== 'back') {
        const now = new Map(t.all(`SELECT order_num, amount - returned AS a FROM spends WHERE state = 'spent'`).map((x) => [x.order_num, x.a]));
        for (const [n, a] of before) assert.equal(now.get(n), a, 'сплачене списання змінилось: ' + n);
      }
      // за заміненим із сертифіката не беремо — хіба менеджер вирішив інакше
      for (const s of t.all("SELECT * FROM spends WHERE gone <> ''")) assert.equal(s.state, 'back', op + ' оживив замінене ' + s.order_num);
      // і вказує воно на чинне, а не на ще раз замінене
      assert.equal(t.all("SELECT * FROM spends a JOIN spends b ON b.order_num = a.gone WHERE b.gone <> ''").length, 0, op + ': gone веде в нікуди');
      // той самий виклик удруге нічого не міняє
      if (r.ok && ['bank', 'release', 'block', 'unblock', 'apply', 'take', 'price', 'replace'].includes(op)) {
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
  /* Наприкінці виписка наздогнала банк. Скільки б старих новин не
     було дорогою — у реєстрі рівно те, що в банку. */
  t.run('sync', { orders: cash.nums().map((n) => [n, cash.now(n)]) });
  for (const num of cash.nums()) {
    const b = t.run('order', { orderNum: num });
    if (!b.kind) continue;
    const got = cash.now(num).reduce((n, x) => n + x.paid - x.back, 0) / 100;
    assert.equal((b.cert || b.spend).got, got, `зерно ${seed}: ${num} — гроші розійшлись із банком`);
  }
}
for (const must of ['news:active', 'news:refunded', 'news:spent', 'news:lost', 'news:plain', 'news:short', 'news:covered', 'news:extra', 'back', 'apply', 'hold', 'release', 'take', 'price', 'replace']) {
  assert.ok(tally[must] > 0, 'випадкові кроки ні разу не дали ' + must);
}

console.log(`✓ Реєстр сертифікатів: таблиця випадків і ${steps} випадкових кроків`);
