import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';

/* ============================================================
   Сертифікат від рахунку до списання — у справжньому workerd
   ------------------------------------------------------------
   Воркер і реєстр тут справжні, а весь світ довкола підмінений:
   банк, Telegram, база, Resend, Meta. Назовні не йде нічого.

   Макет банку прискіпливий, як справжній: відкидає рахунок, у
   якому кошик не сходиться із сумою, памʼятає стани, видалити дає
   лише неоплачене, а повернення показує у cancelList.

   node gift-flow.test.mjs
   ============================================================ */

/* miniflare живе в app/node_modules. У worktree їх немає — шукаємо
   ще й у головній копії. */
function findMiniflare() {
  const here = new URL('../app/', import.meta.url);
  const places = [here.pathname];
  try {
    const git = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: new URL('.', import.meta.url).pathname, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
    places.push(git.replace(/\.git$/, 'app/'));
  } catch { /* без git — лише поруч */ }
  for (const p of places) {
    if (!existsSync(p + 'node_modules/miniflare')) continue;
    try { return createRequire(p + 'package.json')('miniflare'); } catch { /* шукаємо далі */ }
  }
  return null;
}
const mini = findMiniflare();
if (!mini) {
  console.log('– Сертифікат наскрізь: пропущено, немає miniflare (npm ci у теці app)');
  process.exit(0);
}
const { Miniflare, Response: Res } = mini;

/* ---------- Світ довкола ---------- */

const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const PEM = Buffer.from(publicKey.export({ type: 'spki', format: 'pem' })).toString('base64');

const bank = { inv: new Map(), n: 0, down: {}, onRemove: null, calls: [] };
const tg = { sent: [], down: false };
const mails = [];
const meta = [];
const json = (b, status = 200) => new Res(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json' } });
const bad = (errText) => json({ errCode: 'BAD_REQUEST', errText }, 400);

// fetch у воркері КИДАЄ: коло переадресацій — найпростіший спосіб це влаштувати
const broken = (url) => new Res(null, { status: 307, headers: { Location: url } });

function bankCall(path, q, body, url) {
  bank.calls.push(path);
  if (path === '/pubkey') return json({ key: PEM });
  if (bank.down[path]) return bank.down[path] === 'throw' ? broken(url) : json({ errText: 'банк ліг' }, 500);

  if (path === '/invoice/create') {
    const basket = body.merchantPaymInfo.basketOrder;
    let sum = 0;
    for (const r of basket) {
      const off = (r.discounts || []).reduce((n, x) => n + x.value, 0);
      const net = r.sum * r.qty - off;
      if (!Number.isInteger(r.sum) || r.sum <= 0 || net <= 0) return bad('рядок кошика на нуль: ' + r.code);
      sum += net;
    }
    if (!basket.length || sum !== body.amount) return bad(`кошик ${sum} ≠ сума ${body.amount}`);
    const id = 'inv' + ++bank.n;
    bank.inv.set(id, {
      invoiceId: id, status: 'created', amount: body.amount, ccy: 980, reference: body.merchantPaymInfo.reference,
      redirectUrl: body.redirectUrl, basket, cancelList: [], createdDate: new Date().toISOString()
    });
    return json({ invoiceId: id, pageUrl: 'https://pay.test/' + id });
  }
  if (path === '/statement') {
    return json({
      list: [...bank.inv.values()]
        .filter((x) => x.status === 'success' || x.status === 'reversed')
        .filter((x) => !x.hidden)
        // повне повернення у виписці лишається success — про нього каже cancelList
        .map((x) => ({ invoiceId: x.invoiceId, status: 'success', amount: x.amount, ccy: 980, reference: x.reference, cancelList: x.lag ? [] : x.cancelList }))
    });
  }
  const x = bank.inv.get(body ? body.invoiceId : q.get('invoiceId'));
  if (!x) return json({ errText: 'invoice not found' }, 404);
  if (path === '/invoice/status') return json({ ...face(x), ...x.says });
  if (path === '/invoice/remove') {
    if (bank.onRemove) { const f = bank.onRemove; bank.onRemove = null; f(x); }
    if (x.status !== 'created') return bad('рахунок не видалити');
    x.status = 'expired';
    return json({});
  }
  if (path === '/invoice/cancel') {
    const left = x.amount - x.cancelList.reduce((n, c) => n + c.amount, 0);
    const amount = body.amount || left;
    if (x.status !== 'success' || amount > left) return bad('wrong cancel amount or ccy');
    refund(x.invoiceId, amount / 100);
    return json({ status: 'success' });
  }
  return bad('невідомий шлях ' + path);
}
const face = ({ invoiceId, status, amount, reference, cancelList, createdDate }) => ({
  invoiceId, status, amount, ccy: 980, reference, createdDate, modifiedDate: new Date().toISOString(),
  finalAmount: amount - cancelList.reduce((n, c) => n + c.amount, 0),
  ...(cancelList.length ? { cancelList: cancelList.map((c) => ({ ...c, status: 'success' })) } : {})
});
const pay = (id) => {
  const x = bank.inv.get(id);
  assert.equal(x.status, 'created', 'платити можна лише за живим рахунком: ' + id);
  x.status = 'success';
};
function refund(id, uah) {
  const x = bank.inv.get(id);
  x.cancelList.push({ amount: uah * 100, ccy: 980 });
  if (x.cancelList.reduce((n, c) => n + c.amount, 0) === x.amount) x.status = 'reversed';
}

const fs = (v) => typeof v === 'string' ? { stringValue: v } : typeof v === 'boolean' ? { booleanValue: v }
  : typeof v === 'number' ? { integerValue: String(v) } : Array.isArray(v) ? { arrayValue: { values: v.map(fs) } }
  : { mapValue: { fields: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fs(x)])) } };
const DOCS = {
  'published/catalog': {
    products: [
      ...[1000, 700, 500, 50, 1, 333].map((price) => ({ id: 'T-' + price, name: 'Товар ' + price, category: 'c', price, images: ['https://img.test/1.jpg'] }))
    ]
  },
  'promos/ALL': { active: true, type: 'percent', value: 100, scope: 'all' },
  'promos/TEN': { active: true, type: 'percent', value: 10, scope: 'all' }
};

async function world(req) {
  const u = new URL(req.url);
  const body = req.method === 'POST' ? await req.json().catch(() => null) : null;
  if (u.host === 'api.monobank.ua') return bankCall(u.pathname.replace('/api/merchant', ''), u.searchParams, body, req.url);
  if (u.host === 'api.telegram.org') {
    if (tg.down) return json({ ok: false, description: 'телеграм ліг' }, 500);
    tg.sent.push(body);
    return json({ ok: true });
  }
  if (u.host === 'firestore.googleapis.com') {
    const doc = DOCS[decodeURIComponent(u.pathname.split('/documents/')[1])];
    return doc ? json(fs(doc).mapValue) : json({}, 404);
  }
  if (u.host === 'api.resend.com') { mails.push(body); return json({ id: 'm1' }); }
  if (u.host === 'graph.facebook.com') { meta.push(body.data[0]); return json({ events_received: 1 }); }
  throw new Error('зайвий запит назовні: ' + req.url);
}

/* ---------- Воркер ---------- */

const read = (f) => readFile(new URL('./' + f, import.meta.url), 'utf8');
/* Чекати хвилини в тесті нема коли: у копії, не у файлі, скорочуємо
   паузи й піднімаємо межу рахунків за хвилину. */
const swap = (src, a, b) => { assert.ok(src.includes(a), 'у коді вже немає: ' + a); return src.replace(a, b); };
let workerSrc = swap(await read('worker.js'), 'const PER_MINUTE = 60;', 'const PER_MINUTE = 9999;');
workerSrc = swap(workerSrc, 'const ORPHAN_MS = 2 * 60_000;', 'const ORPHAN_MS = 700;');
workerSrc = swap(workerSrc, 'setTimeout(done, ms)', 'setTimeout(done, ms / 50)');
const giftsSrc = swap(await read('gifts.js'), 'now - MINUTE, TELL_TRIES', 'now - 500, TELL_TRIES');
/* Реєстр, який уміє «падати» на замовлення: {op:'__fail', n, late}.
   late — операцію виконано, а відповідь загубилась. */
const ENTRY = `
export { default } from './worker.js';
import { GiftLedger as Real } from './gifts.js';
export class GiftLedger extends Real {
  async fetch(req) {
    const d = await req.clone().json();
    if (d.op === '__fail') { this.fail = d; return Response.json({ ok: true }); }
    if (d.op === '__moves') return Response.json(this.rows('SELECT * FROM moves'));
    if (this.fail && this.fail.n > 0 && (!this.fail.only || this.fail.only === d.op)) {
      this.fail.n--;
      if (this.fail.late) await super.fetch(req);
      return new Response('ліг', { status: 500 });
    }
    return super.fetch(req);
  }
}`;
const KEY = 'ключ-адміна';
const start = (over = {}, gifts = true) => new Miniflare({
  modules: [
    { type: 'ESModule', path: 'index.js', contents: gifts ? ENTRY : "export { default } from './worker.js';" },
    { type: 'ESModule', path: 'worker.js', contents: workerSrc },
    { type: 'ESModule', path: 'gifts.js', contents: giftsSrc }
  ],
  compatibilityDate: '2026-08-01',
  ...(gifts ? { durableObjects: { GIFTS: { className: 'GiftLedger', useSQLite: true } } } : {}),
  kvNamespaces: ['CAPI_PENDING'],
  bindings: { MONO_TOKEN: 'x', TG_TOKEN: 't', TG_CHAT: '1', ADMIN_KEY: KEY, RESEND_KEY: 'r', META_CAPI_TOKEN: 'm', ...over },
  cf: false,
  log: new mini.NoOpLog(),
  handleRuntimeStdio() {},
  outboundService: world
});

let mf = start();
let ip = 0;
const answers = []; // усі публічні відповіді — для перевірки на витік
const ADMIN = ['pay-link', 'pay-map', 'pay-refund', 'gift-list', 'gift-set'];
async function ask(type, body = {}, on = mf) {
  const res = await on.dispatchFetch('https://w.test/', {
    method: 'POST', body: JSON.stringify({ type, ...body }),
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.0.0.' + (ip++ % 250) }
  });
  const text = await res.text();
  if (!ADMIN.includes(type)) answers.push({ type, sent: JSON.stringify(body), text });
  return { http: res.status, ...JSON.parse(text) };
}
const admin = (type, body = {}, on = mf) => ask(type, { key: KEY, ...body }, on);

/** Вебхук. Справжній банк підписує в DER; поки воркер розуміє лише
 *  сирі r‖s, підписуємо так, щойно навчиться — як банк. */
const enc = workerSrc.includes('function rawSignature') ? 'der' : 'ieee-p1363';
async function hook(id, over = {}, on = mf) {
  return letter({ ...face(bank.inv.get(id)), ...over }, on);
}
/** Лист, який банк підписав, — про будь-який рахунок, і чужий теж:
 *  ключ у нього один на всіх. */
async function letter(data, on = mf) {
  const body = JSON.stringify(data);
  const res = await on.dispatchFetch('https://w.test/mono', {
    method: 'POST', body,
    headers: { 'X-Sign': sign('sha256', Buffer.from(body), { key: privateKey, dsaEncoding: enc }).toString('base64') }
  });
  await res.text();
  return res.status;
}
async function ledger(op, data = {}) {
  const ns = await mf.getDurableObjectNamespace('GIFTS');
  const res = await ns.get(ns.idFromName('main')).fetch('https://gifts/', { method: 'POST', body: JSON.stringify({ ...data, op }) });
  return res.json();
}
/** Повідомлення Telegram ідуть уже після відповіді — чекаємо, доки
 *  перестануть приходити. */
async function news() {
  let was = -1;
  while (was !== tg.sent.length) { was = tg.sent.length; await new Promise((r) => setTimeout(r, 120)); }
  return tg.sent.splice(0).map((m) => m.text);
}

let seq = 10000;
const num = (p) => `${p}-261224-${++seq}`;
const BUYER = { name: 'Тарас Шевченко', phone: '+380971112233', email: 'taras@example.com' };
const BUY = {
  nominal: 1000, kind: 'print', toName: 'Олена', who: 'other', receiver: { name: 'Леся Українка', phone: '+380501112233' },
  shipping: 80, buyer: BUYER, delivery: 'Київ, відділення №5', comment: 'з бантом', lang: 'uk'
};
const T = (price, qty = 1) => ({ id: 'T-' + price, qty });
const order = (o, items, gift, over = {}) =>
  ask('pay-create', { orderNum: o, items, shipping: 0, to: BUYER.email, ...(gift ? { gift } : {}), ...over });
const codes = [];

/** Оплачений сертифікат. */
async function born(nominal = 1000, over = {}) {
  const orderNum = num('G');
  const r = await ask('gift-create', { ...BUY, orderNum, nominal, ...over });
  assert.equal(r.ok, true, r.error);
  pay(r.invoiceId);
  assert.equal(await hook(r.invoiceId), 200);
  // дочекатись саме цього коду: інакше він спливе посеред чужої перевірки
  for (let i = 0; i < 100 && !tg.sent.some((m) => m.text.includes(orderNum)); i++) await new Promise((s) => setTimeout(s, 20));
  await news();
  const { code } = (await ledger('order', { orderNum })).cert;
  codes.push(code);
  return { orderNum, code, invoiceId: r.invoiceId };
}
const leftOf = async (code) => {
  const c = (await admin('gift-list')).certs.find((x) => x.code === code);
  return c.left;
};
const spendOf = async (o) => (await ledger('order', { orderNum: o })).spend;

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

/* ---------- Купівля ---------- */

test('купівля: рахунок, вебхук, код у Telegram', async () => {
  const orderNum = num('G');
  const r = await ask('gift-create', { ...BUY, orderNum, meta: {} });
  assert.deepEqual(
    [r.ok, r.orderNum, r.amount, r.nominal, r.fee, r.shipping], [true, orderNum, 1180, 1000, 100, 80]
  );
  const inv = bank.inv.get(r.invoiceId);
  assert.deepEqual(inv.basket.map((x) => [x.code, x.sum]), [['GIFT-CARD', 100000], ['GIFT-FEE', 10000], ['SHIPPING', 8000]]);
  assert.equal(inv.redirectUrl, 'https://reyter.men/thanks?num=' + orderNum);
  assert.equal((await ask('pay-paid', { orderNum })).paid, false);

  pay(r.invoiceId);
  assert.equal(await hook(r.invoiceId), 200);
  await news().then((m) => {
    assert.equal(m.length, 1);
    assert.match(m[0], /ОПЛАЧЕНО 1 180 грн\n🎁 СЕРТИФІКАТ №G-/);
    for (const s of ['Номінал: 1 000 грн', 'На імʼя: Олена', 'Київ, відділення №5', 'Леся Українка, +380501112233', 'сплачено онлайн, 80 грн', 'Тарас Шевченко', 'з бантом']) {
      assert.ok(m[0].includes(s), s);
    }
  });
  const p = await ask('pay-paid', { orderNum });
  assert.deepEqual([p.paid, p.buy, p.amount, p.gift], [true, true, 1180, undefined]);
  assert.equal((await ask('pay-create', { orderNum })).paidAlready, true);
  codes.push((await ledger('order', { orderNum })).cert.code);
});

test('код у Telegram копіюється тапом: зсув у UTF-16 після емодзі', async () => {
  const orderNum = num('G');
  const r = await ask('gift-create', { ...BUY, orderNum, toName: '🎄Оля🎄', kind: 'online', via: 'telegram', at: '+380501234567', who: 'self', lang: 'en' });
  assert.deepEqual([r.amount, r.fee, r.shipping], [1050, 50, 0]);
  assert.equal(bank.inv.get(r.invoiceId).redirectUrl, 'https://reyter.men/en/thanks?num=' + orderNum);
  pay(r.invoiceId);
  await hook(r.invoiceId);
  while (!tg.sent.length) await new Promise((s) => setTimeout(s, 20));
  const m = tg.sent[0];
  const { code } = (await ledger('order', { orderNum })).cert;
  codes.push(code);
  assert.deepEqual(m.entities.map((e) => [e.type, m.text.substr(e.offset, e.length)]), [['code', code]]);
  assert.match(m.text, /💻 Електронний → надіслати у Telegram \+380501234567/);
  await news();
});

test('форма: кожна відмова має reason і рахунку не створює', async () => {
  const before = bank.n;
  for (const [over, reason] of [
    [{ orderNum: 'R-1' }, 'num'], [{ nominal: 549 }, 'nominal'], [{ nominal: 900001 }, 'nominal'], [{ toName: '' }, 'name'],
    [{ receiver: null }, 'contact'], [{ shipping: 0 }, 'shipping'], [{ shipping: 5001 }, 'shipping']
  ]) {
    const r = await ask('gift-create', { ...BUY, orderNum: num('G'), ...over });
    assert.deepEqual([r.ok, r.reason, !!r.error], [false, reason, true]);
  }
  assert.equal(bank.n, before);
  bank.down['/invoice/create'] = true;
  assert.equal((await ask('gift-create', { ...BUY, orderNum: num('G') })).reason, 'bank');
  bank.down = {};
  await ledger('__fail', { n: 9 });
  assert.equal((await ask('gift-create', { ...BUY, orderNum: num('G') })).reason, 'off');
  await ledger('__fail', { n: 0 });
});

test('вебхук пʼять разів, разом із pay-paid і pay-map → один код, одне повідомлення', async () => {
  const orderNum = num('G');
  const r = await ask('gift-create', { ...BUY, orderNum });
  pay(r.invoiceId);
  await Promise.all([
    hook(r.invoiceId), hook(r.invoiceId), hook(r.invoiceId), ask('pay-paid', { orderNum }), ask('pay-paid', { orderNum }),
    admin('pay-map'), hook(r.invoiceId), hook(r.invoiceId, { status: 'processing' })
  ]);
  const m = await news();
  assert.equal(m.filter((x) => x.includes(orderNum)).length, 1, m.join('\n---\n'));
  const { code } = (await ledger('order', { orderNum })).cert;
  codes.push(code);
  await hook(r.invoiceId);
  assert.equal((await ledger('order', { orderNum })).cert.code, code);
  assert.equal((await news()).length, 0);
  assert.equal((await ledger('__moves')).filter((x) => x.order_num === orderNum && x.op === 'active').length, 1);
});

test('вебхук не дійшов — код народжує pay-paid або pay-map', async () => {
  for (const other of [(orderNum) => ask('pay-paid', { orderNum }), () => admin('pay-map')]) {
    const orderNum = num('G');
    const r = await ask('gift-create', { ...BUY, orderNum });
    pay(r.invoiceId);
    await other(orderNum);
    assert.equal((await news()).filter((x) => x.includes('Код: RG-')).length, 1);
    codes.push((await ledger('order', { orderNum })).cert.code);
  }
});

test('дешевим рахунком дорогий сертифікат не активувати', async () => {
  const orderNum = num('G');
  const cheap = await ask('gift-create', { ...BUY, orderNum, nominal: 550 });
  // рахунок гаситься разом зі зміною суми — оплатити старий уже не можна
  const dear = await ask('gift-create', { ...BUY, orderNum, nominal: 90000 });
  assert.equal(bank.inv.get(cheap.invoiceId).status, 'expired');
  // чужий кошик під цим номером нічого не важить: сума з реєстру
  const mine = await ask('pay-create', { orderNum, items: [T(1)], promo: 'ALL', shipping: 0, gift: codes[0] });
  assert.equal(mine.amount, 90180);
  assert.equal(bank.inv.get(dear.invoiceId).status, 'expired', 'живим лишається один рахунок');
  // навіть якби банк провів дешевий
  bank.inv.get(cheap.invoiceId).status = 'success';
  await hook(cheap.invoiceId);
  const { cert } = await ledger('order', { orderNum });
  assert.deepEqual([cert.state, cert.code], ['waiting', '']);
  assert.match((await news())[0], /менше за вартість/);
  // чужий телефон номера не перехопить
  assert.equal((await ask('gift-create', { ...BUY, orderNum, buyer: { ...BUYER, phone: '+380630000000' } })).reason, 'num');
  // у звичайному кошику сертифіката немає
  assert.equal((await order(num('R'), [{ id: 'GIFT-CARD', qty: 1 }])).ok, false);
  assert.equal((await ask('pay-create', { orderNum: num('G'), items: [T(1)] })).ok, false, 'G-номер, якого немає в реєстрі');
});

test('повторна оплата купівлі: за самим номером, уже оплачене — paidAlready', async () => {
  const orderNum = num('G');
  const a = await ask('gift-create', { ...BUY, orderNum });
  const b = await admin('pay-link', { orderNum, to: BUYER.email, name: 'Т' });
  assert.deepEqual([b.ok, b.amount, b.email.ok], [true, 1180, true]);
  assert.equal(bank.inv.get(a.invoiceId).status, 'expired');
  bank.inv.get(b.invoiceId).status = 'processing';
  assert.equal((await ask('pay-create', { orderNum })).paidAlready, true, 'гроші в дорозі');
  assert.equal(bank.inv.get(b.invoiceId).status, 'processing');
  bank.inv.get(b.invoiceId).status = 'success';
  assert.equal((await ask('pay-create', { orderNum })).paidAlready, true);
  assert.equal((await ledger('order', { orderNum })).cert.state, 'active', 'і заодно активували');
  codes.push((await ledger('order', { orderNum })).cert.code);
  await news();
});

test('Telegram лежав — код оголосить pay-map, рівно раз', async () => {
  const orderNum = num('G');
  const r = await ask('gift-create', { ...BUY, orderNum });
  pay(r.invoiceId);
  tg.down = true;
  await hook(r.invoiceId);
  await news();
  tg.down = false;
  await new Promise((s) => setTimeout(s, 600));
  await admin('pay-map');
  assert.equal((await news()).filter((x) => x.includes(orderNum)).length, 1);
  await admin('pay-map');
  assert.equal((await news()).length, 0);
  codes.push((await ledger('order', { orderNum })).cert.code);
});

/* ---------- Повернення за купівлю ---------- */

test('повернення купівлі: доставка — живий, усе — заблокований', async () => {
  const c = await born();
  assert.equal((await admin('pay-refund', { invoiceId: c.invoiceId, amount: 80 })).ok, true);
  assert.equal((await ledger('order', { orderNum: c.orderNum })).cert.state, 'active');
  await hook(c.invoiceId);
  assert.equal((await order(num('R'), [T(700)], c.code)).paid, true);
  // виписка ще не бачить повернення — код однаково вже не гроші
  bank.inv.get(c.invoiceId).lag = true;
  assert.equal((await admin('pay-refund', { invoiceId: c.invoiceId })).ok, true);
  let { cert } = await ledger('order', { orderNum: c.orderNum });
  assert.equal(cert.state, 'blocked');
  assert.match(cert.note, /700 грн/);
  await news();
  await hook(c.invoiceId, { status: 'reversed' });
  assert.match((await news())[0], /ПОВЕРНЕНО[\s\S]*заблоковано[\s\S]*700 грн/);
  await admin('pay-map');
  // запізнілий «success» по тому самому рахунку код не оживляє
  await hook(c.invoiceId, { status: 'success', cancelList: undefined });
  ({ cert } = await ledger('order', { orderNum: c.orderNum }));
  assert.equal(cert.state, 'blocked');
  const g = await order(num('R'), [T(1000)], c.code);
  assert.deepEqual([g.giftError, g.reason], [true, 'blocked']);
  assert.deepEqual([(await ask('gift-check', { code: c.code })).reason], ['blocked']);
  await news();
});

test('повернення з кабінету банку: лише вебхук reversed', async () => {
  const c = await born();
  refund(c.invoiceId, 1180);
  bank.inv.get(c.invoiceId).lag = true;
  await hook(c.invoiceId);
  assert.equal((await ledger('order', { orderNum: c.orderNum })).cert.state, 'blocked');
  await news();
});

test('«success» наздогнав після повернення — код не народжується', async () => {
  const orderNum = num('G');
  const r = await ask('gift-create', { ...BUY, orderNum });
  pay(r.invoiceId);
  const late = face(bank.inv.get(r.invoiceId));
  refund(r.invoiceId, 1180);
  await hook(r.invoiceId);
  await hook(r.invoiceId, { ...late, cancelList: undefined });
  assert.equal((await ledger('order', { orderNum })).cert.state, 'waiting');
  await news();
});

/* ---------- Оплата сертифікатом ---------- */

test('частина сертифікатом, решта карткою', async () => {
  const c = await born();
  assert.deepEqual((({ ok, valid, code, nominal, left }) => [ok, valid, code, nominal, left])(await ask('gift-check', { code: c.code.toLowerCase() })),
    [true, true, c.code, 1000, 1000]);
  const o = num('R');
  // 1000 + 700 − 10 % = 1530, сертифікат 1000, доставка 90
  const r = await order(o, [T(1000), T(700)], c.code, { promo: 'TEN', shipping: 90 });
  assert.deepEqual([r.ok, r.amount, r.gift, r.paid], [true, 620, { code: c.code, off: 1000, left: 0 }, undefined]);
  assert.equal((await ask('gift-check', { code: c.code })).left, 1000, 'неоплачена бронь не лякає');
  let p = await ask('pay-paid', { orderNum: o });
  assert.deepEqual([p.paid, p.gift], [false, undefined]);
  pay(r.invoiceId);
  await Promise.all([hook(r.invoiceId), hook(r.invoiceId), ask('pay-paid', { orderNum: o })]);
  const m = await news();
  assert.equal(m.length, 1);
  assert.match(m[0], /ОПЛАЧЕНО 620 грн[\s\S]*−1 000 грн · на балансі лишилось 0 грн/);
  p = await ask('pay-paid', { orderNum: o });
  assert.deepEqual([p.paid, p.amount, p.gift, p.buy], [true, 620, { off: 1000, left: 0 }, undefined]);
  assert.equal((await ask('gift-check', { code: c.code })).reason, 'empty');
  assert.equal((await order(o, [T(1)], c.code)).paidAlready, true);
});

test('закрив усе: без банку; повтор і менший кошик нічого не міняють', async () => {
  const c = await born();
  const o = num('R');
  const n = bank.n;
  const r = await order(o, [T(700)], c.code);
  assert.deepEqual([r.ok, r.paid, r.amount, r.gift], [true, true, 0, { code: c.code, off: 700, left: 300 }]);
  const again = await order(o, [T(700)], c.code);
  assert.deepEqual([again.ok, again.paid, again.gift], [true, true, r.gift]);
  const small = await order(o, [T(1)], c.code);
  assert.deepEqual(small.gift, r.gift, 'сплачене не зменшується');
  assert.equal((await order(o, [T(1)])).paidAlready, true, 'і без сертифіката теж');
  assert.equal(await leftOf(c.code), 300);
  assert.equal(bank.n, n, 'рахунків не було');
  assert.equal((await news()).filter((x) => x.includes('СПЛАЧЕНО СЕРТИФІКАТОМ 700 грн')).length, 1);
  bank.down['/statement'] = true;
  const p = await ask('pay-paid', { orderNum: o });
  bank.down = {};
  assert.deepEqual([p.paid, p.amount, p.gift], [true, 0, { off: 700, left: 300 }], 'банк тут ні до чого');
});

test('відповідь реєстру загубилась — повтор не списує вдруге', async () => {
  const c = await born();
  const o = num('R');
  await ledger('__fail', { n: 9, late: true, only: 'hold' });
  const lost = await order(o, [T(700)], c.code);
  assert.deepEqual([lost.giftError, lost.reason], [true, 'off']);
  await ledger('__fail', { n: 0 });
  assert.deepEqual((await order(o, [T(700)], c.code)).gift, { code: c.code, off: 700, left: 300 });
  // так само з записом рахунку: живий рахунок не можна погасити самим собою
  await ledger('__fail', { n: 1, late: true, only: 'invoice' });
  const r = await order(num('R'), [T(700)], c.code);
  assert.equal(r.ok, true, r.error);
  assert.equal(bank.inv.get(r.invoiceId).status, 'created');
  await news();
});

test('товари закрито, платиться лише доставка', async () => {
  const c = await born();
  const r = await order(num('R'), [T(700), T(50), T(1)], c.code, { shipping: 90 });
  assert.deepEqual([r.ok, r.amount, r.gift.off], [true, 90, 751]);
  assert.deepEqual(bank.inv.get(r.invoiceId).basket.map((x) => x.code), ['SHIPPING']);
});

test('кошик сходиться до копійки, коли сертифікат закрив майже все', async () => {
  /* Тут хвіст від округлень не влазить у перший рядок (він уже
     закритий) — копійку треба досипати далі. */
  const long = '1*2 700*3 1000*2 700*3 700*1 1*2 1*1 50*3 700*3 700*3 50*2 700*3 700*1 1000*2 333*1 700*1 1*3 1000*1 333*1 700*1 1000*2 500*2 1*2 333*1 50*2 700*2 1000*2 50*3 700*3 333*1 500*2 1000*3 1000*2 1*2 1000*2 700*1 700*2 333*2 1000*3 50*1 333*3'
    .split(' ').map((x) => T(...x.split('*').map(Number)));
  for (const [items, nominal] of [
    [long, 43458],
    [[T(1), T(1000), T(1)], 1001], [[T(1), T(1), T(1), T(333, 3)], 1001], [[T(1, 7), T(50, 3), T(333), T(700)], 1189],
    [[...Array(40).fill(T(1)), T(1000)], 1039], [[T(1), ...Array(30).fill(T(333))], 9990]
  ]) {
    const c = await born(nominal);
    const o = num('R');
    const r = await order(o, items, c.code);
    assert.equal(r.ok, true, JSON.stringify(items) + ' ' + r.error);
    assert.equal(r.gift.off, nominal);
  }
});

test('промокод закрив товари — поле gift однаково є', async () => {
  const c = await born();
  let r = await order(num('R'), [T(700)], c.code, { promo: 'ALL', shipping: 90 });
  assert.deepEqual([r.ok, r.amount, r.gift], [true, 90, { code: c.code, off: 0, left: 1000 }]);
  r = await order(num('R'), [T(700)], c.code, { promo: 'ALL' });
  assert.deepEqual([r.ok, r.paid, r.amount, r.gift.off], [true, true, 0, 0]);
  await news();
});

test('десять оформлень одним кодом в одну мить', async () => {
  const c = await born();
  const all = await Promise.all(Array.from({ length: 10 }, () => order(num('R'), [T(333)], c.code)));
  /* Пізніший міг перехопити бронь у ранішого — тоді рахунок
     ранішого вже погашено, і заплатити за ним не можна. */
  const good = all.filter((r) => r.paid || (r.invoiceId && bank.inv.get(r.invoiceId).status === 'created'));
  const off = good.reduce((n, r) => n + r.gift.off, 0);
  assert.equal(off, 1000);
  assert.equal(await leftOf(c.code), 0);
  for (const r of all) assert.ok(r.ok ? r.gift : r.giftError, JSON.stringify(r));
  await news();
});

test('той самий номер двічі водночас: бронь одна, живий рахунок не більш як один', async () => {
  const c = await born();
  const o = num('R');
  const two = await Promise.all([order(o, [T(1000), T(700)], c.code), order(o, [T(1000), T(500)], c.code)]);
  const alive = [...bank.inv.values()].filter((x) => x.reference === o && x.status === 'created');
  const s = await spendOf(o);
  assert.equal(s.amount, 1000);
  assert.ok(alive.length <= 1, 'живих рахунків: ' + alive.length);
  for (const x of alive) assert.equal(x.amount, s.due * 100, 'живий рахунок — на поточну доплату');
  for (const r of two) assert.ok(r.ok || r.giftError);
});

test('закрив банк, змінив кошик: старий рахунок гасне, залишок повний', async () => {
  const c = await born();
  const a = await order(num('R'), [T(1000), T(700)], c.code);
  assert.deepEqual([a.amount, a.gift.left], [700, 0]);
  const o = num('R');
  const b = await order(o, [T(1000), T(500)], c.code);
  assert.deepEqual([b.ok, b.amount, b.gift.off], [true, 500, 1000]);
  assert.equal(bank.inv.get(a.invoiceId).status, 'expired');
  // і під тим самим номером
  const d = await order(o, [T(700)], c.code);
  assert.deepEqual([d.paid, d.gift], [true, { code: c.code, off: 700, left: 300 }]);
  assert.equal(bank.inv.get(b.invoiceId).status, 'expired');
  await news();
});

test('банк каже processing / hold / success — чужого не чіпаємо', async () => {
  for (const state of ['processing', 'hold', 'success']) {
    const c = await born();
    const o = num('R');
    const a = await order(o, [T(1000), T(700)], c.code);
    Object.assign(bank.inv.get(a.invoiceId), { status: state, hidden: true });
    const b = await order(num('R'), [T(500)], c.code);
    assert.deepEqual([b.ok, b.giftError, b.reason, b.left], [false, true, 'empty', 0], state);
    assert.equal(bank.inv.get(a.invoiceId).status, state);
    assert.equal((await spendOf(o)).state, 'held');
    assert.equal((await order(o, [T(1)], c.code)).paidAlready, true, 'і свій номер теж');
    assert.equal((await order(o, [T(1)])).paidAlready, true, 'і без сертифіката');
    assert.equal((await spendOf(o)).amount, 1000);
  }
  // банк мовчить — теж не чіпаємо
  const c = await born();
  const o = num('R');
  await order(o, [T(1000), T(700)], c.code);
  bank.down['/invoice/status'] = true;
  assert.equal((await order(num('R'), [T(500)], c.code)).reason, 'empty');
  assert.equal((await order(o, [T(500)], c.code)).giftError, true);
  assert.equal((await order(o, [T(500)])).ok, false);
  bank.down = {};
  assert.equal((await spendOf(o)).state, 'held');
});

test('чужа бронь насправді оплачена, а вебхук загубився', async () => {
  const c = await born();
  const o = num('R');
  const a = await order(o, [T(1000), T(700)], c.code);
  pay(a.invoiceId);
  assert.equal((await order(num('R'), [T(500)], c.code)).reason, 'empty');
  assert.equal((await spendOf(o)).state, 'spent');
  assert.equal((await news()).filter((x) => x.includes(o)).length, 1);
});

test('бронь без рахунку: свіжу бережемо, покинуту звільняємо', async () => {
  const c = await born();
  const o = num('R');
  await ledger('hold', { orderNum: o, code: c.code, want: 1500, shipping: 0 });
  assert.equal((await order(num('R'), [T(500)], c.code)).reason, 'empty');
  await new Promise((r) => setTimeout(r, 800));
  assert.equal((await order(num('R'), [T(500)], c.code)).paid, true);
  assert.equal((await spendOf(o)).state, 'back');
  await news();
});

test('заплатив у ту мить, коли рахунок гасили', async () => {
  const c = await born();
  const o = num('R');
  const a = await order(o, [T(1000), T(700)], c.code);
  bank.onRemove = (x) => { x.status = 'success'; x.hidden = true; };
  assert.equal((await order(num('R'), [T(500)], c.code)).reason, 'empty');
  assert.equal((await spendOf(o)).state, 'held');
  bank.inv.get(a.invoiceId).hidden = false;
  await hook(a.invoiceId);
  assert.equal((await spendOf(o)).state, 'spent');
  await news();
});

test('старий рахунок оплатили після звільнення: або забрали знову, або тривога', async () => {
  const c = await born();
  const o = num('R');
  const a = await order(o, [T(1000), T(700)], c.code);
  await order(num('R'), [T(700)], c.code); // звільнив і забрав 700
  await news();
  bank.inv.get(a.invoiceId).status = 'success';
  await hook(a.invoiceId);
  await hook(a.invoiceId);
  const m = await news();
  assert.equal(m.length, 1);
  assert.match(m[0], /🚨[\s\S]*уже не списані: на балансі 300 грн/);
  assert.equal((await spendOf(o)).state, 'back');

  const e = await born();
  const o2 = num('R');
  const b = await order(o2, [T(1000), T(700)], e.code);
  await ledger('release', { orderNum: o2, dead: b.invoiceId });
  bank.inv.get(b.invoiceId).status = 'success';
  await hook(b.invoiceId);
  assert.match((await news())[0], /списано знову/);
  assert.deepEqual([(await spendOf(o2)).state, await leftOf(e.code)], ['spent', 0]);
});

test('те саме замовлення без сертифіката: бронь вертається, повна ціна не списує', async () => {
  const c = await born();
  const o = num('R');
  const a = await order(o, [T(1000), T(700)], c.code);
  const b = await order(o, [T(1000), T(700)]);
  assert.deepEqual([b.ok, b.amount, b.gift], [true, 1700, undefined]);
  assert.equal(bank.inv.get(a.invoiceId).status, 'expired');
  assert.equal(await leftOf(c.code), 1000);
  // і назад: повний рахунок гасне
  const d = await order(o, [T(1000), T(700)], c.code);
  assert.deepEqual([d.amount, bank.inv.get(b.invoiceId).status], [700, 'expired']);
  const f = await order(o, [T(1000), T(700)]);
  pay(f.invoiceId);
  await hook(f.invoiceId);
  assert.equal(await leftOf(c.code), 1000);
  assert.match((await news())[0], /^💳 ОПЛАЧЕНО 1 700 грн\nЗамовлення №\S+\nРахунок \S+$/);
});

test('чужий номер замовлення', async () => {
  const c = await born();
  const mine = await born();
  const o = num('R');
  const a = await order(o, [T(1000), T(700)], c.code);
  const other = await order(o, [T(1)], mine.code);
  assert.deepEqual([other.giftError, other.reason], [true, 'num']);
  // дешевий кошик без сертифіката не робить чуже замовлення сплаченим сертифікатом
  const cheap = await order(o, [T(1)]);
  pay(cheap.invoiceId);
  await hook(cheap.invoiceId);
  assert.equal(await leftOf(c.code), 1000);
  assert.equal((await spendOf(o)).state, 'back');
  assert.equal(bank.inv.get(a.invoiceId).status, 'expired');
  await news();
});

test('банк не дав рахунку — бронь вертається', async () => {
  const c = await born();
  for (const how of [true, 'throw']) {
    const o = num('R');
    bank.down['/invoice/create'] = how;
    const r = await order(o, [T(1000), T(700)], c.code);
    bank.down = {};
    assert.deepEqual([r.ok, r.giftError, !!r.error], [false, true, true]);
    assert.equal((await spendOf(o)).state, 'back');
    assert.equal(await leftOf(c.code), 1000);
  }
});

test('виписка мовчить — сертифікат усе одно рахує правильно', async () => {
  const c = await born();
  bank.down['/statement'] = 'throw';
  const r = await order(num('R'), [T(1000), T(700)], c.code);
  bank.down = {};
  assert.deepEqual([r.ok, r.amount], [true, 700]);
});

test('кожна відмова на запит із gift каже giftError або paidAlready', async () => {
  const c = await born();
  for (const [r, reason] of [
    [await order(num('R'), [T(1000)], 'RG-12'), 'shape'], [await order(num('R'), [T(1000)], 'RG-22222-22222'), 'missing'],
    [await order(num('R'), [], c.code), 'off'], [await order('', [T(1)], c.code), 'num']
  ]) assert.deepEqual([r.ok, r.giftError, r.reason, r.left, !!r.error], [false, true, reason, 0, true]);
  const o = num('R');
  let last;
  for (let i = 0; i < 6; i++) last = await order(o, [T(1000), T(700)], c.code);
  assert.deepEqual([last.http, last.giftError], [429, true]);
});

/* ---------- Лист банку — лише привід спитати ---------- */

const alien = (reference, uah, over = {}) => ({
  invoiceId: 'alien' + ++seq, status: 'success', amount: uah * 100, finalAmount: uah * 100, ccy: 980, reference, ...over
});

test('чужий рахунок, підписаний банком: сертифіката не дає', async () => {
  const orderNum = num('G');
  const r = await ask('gift-create', { ...BUY, orderNum, nominal: 100000 });
  meta.length = 0;
  for (const status of ['success', 'reversed']) {
    assert.equal(await letter(alien(orderNum, 100180, { status })), 200, 'повторювати нема чого');
  }
  let { cert } = await ledger('order', { orderNum });
  assert.deepEqual([cert.state, cert.code, cert.got], ['waiting', '', 0]);
  assert.deepEqual([await news(), meta], [[], []]);
  assert.equal((await ask('pay-paid', { orderNum })).paid, false);

  // живий сертифікат чужим «поверненням» не заблокувати
  const c = await born();
  assert.equal(await letter(alien(c.orderNum, 1180, { status: 'reversed', finalAmount: 0 })), 200);
  ({ cert } = await ledger('order', { orderNum: c.orderNum }));
  assert.deepEqual([cert.state, cert.got], ['active', 1180]);
  assert.deepEqual(await news(), []);
  assert.equal(bank.inv.get(r.invoiceId).status, 'created', 'справжній рахунок живий');
});

test('чужий рахунок не зараховується і як доплата', async () => {
  const c = await born();
  const o = num('R');
  await order(o, [T(1000), T(700)], c.code);
  meta.length = 0;
  assert.equal(await letter(alien(o, 700)), 200);
  assert.deepEqual((({ state, got }) => [state, got])(await spendOf(o)), ['held', 0]);
  assert.deepEqual([await news(), meta], [[], []]);
  assert.equal((await ask('pay-paid', { orderNum: o })).paid, false);
});

test('банк мовчить: 500, одна позначка без коду, а після повтору — рівно один код', async () => {
  for (const how of [true, 'throw']) {
    const orderNum = num('G');
    const r = await ask('gift-create', { ...BUY, orderNum });
    pay(r.invoiceId);
    meta.length = 0;
    bank.down['/invoice/status'] = how;
    const from = bank.calls.length;
    assert.equal(await hook(r.invoiceId), 500);
    // обрив у макеті — коло переадресацій, там рахувати нічого
    if (how === true) assert.equal(bank.calls.slice(from).filter((x) => x === '/invoice/status').length, 2, 'дві спроби, і відпускаємо банк');
    assert.equal(await hook(r.invoiceId), 500);
    const m = await news();
    assert.equal(m.length, 1, m.join('\n---\n'));
    assert.match(m[0], /^⚠️ НЕ ЗВІРЕНО З БАНКОМ: оплата 1180 грн\n/);
    assert.match(m[0], /коду ще немає/);
    assert.ok(!m[0].includes('RG-'));
    assert.equal(meta.length, 0, 'покупки ще немає');
    assert.equal((await ledger('order', { orderNum })).cert.state, 'waiting');
    bank.down = {};
    assert.deepEqual([await hook(r.invoiceId), await hook(r.invoiceId)], [200, 200]);
    const born = await news();
    assert.equal(born.length, 1);
    assert.equal(meta.length, 1);
    assert.match(born[0], /^💳 ОПЛАЧЕНО 1 180 грн\n🎁 СЕРТИФІКАТ[\s\S]*Код: RG-/);
    codes.push((await ledger('order', { orderNum })).cert.code);
  }
});

test('банк мовчав, а код усе одно народила сторінка подяки', async () => {
  const orderNum = num('G');
  const r = await ask('gift-create', { ...BUY, orderNum });
  pay(r.invoiceId);
  bank.down['/invoice/status'] = true;
  assert.equal(await hook(r.invoiceId), 500);
  await news();
  assert.equal((await ask('pay-paid', { orderNum })).paid, true);
  bank.down = {};
  assert.equal(await hook(r.invoiceId), 200);
  assert.equal((await news()).filter((x) => x.includes('Код: RG-')).length, 1);
  codes.push((await ledger('order', { orderNum })).cert.code);
});

test('рахунок наш, але банк ще каже інше, ніж у листі, — сума не з листа', async () => {
  for (const says of [{ status: 'processing' }, { status: 'created' }]) {
    const orderNum = num('G');
    const r = await ask('gift-create', { ...BUY, orderNum });
    Object.assign(bank.inv.get(r.invoiceId), { status: 'success', hidden: true, says });
    assert.equal(await hook(r.invoiceId), 500);
    assert.match((await news())[0], /^⚠️ НЕ ЗВІРЕНО З БАНКОМ[\s\S]*коду ще немає/);
    assert.equal((await ledger('order', { orderNum })).cert.state, 'waiting');
    delete bank.inv.get(r.invoiceId).says;
    assert.equal(await hook(r.invoiceId), 200);
    assert.equal((await news()).length, 1);
    codes.push((await ledger('order', { orderNum })).cert.code);
  }
  // сума в листі більша, ніж у банку, — рахуємо банкову
  const orderNum = num('G');
  await ask('gift-create', { ...BUY, orderNum, nominal: 5000 });
  bank.inv.set('small', { invoiceId: 'small', status: 'success', amount: 100, reference: orderNum, cancelList: [] });
  assert.equal(await hook('small', { amount: 518000, finalAmount: 518000 }), 200);
  assert.equal((await ledger('order', { orderNum })).cert.got, 1);
  assert.match((await news())[0], /ОПЛАЧЕНО 1 грн[\s\S]*менше за вартість/);
});

test('номер у листі не той, що в банку, — нікому не зараховуємо', async () => {
  const orderNum = num('G');
  await ask('gift-create', { ...BUY, orderNum });
  const o = num('R');
  const other = await order(o, [T(1000), T(700)]);
  pay(other.invoiceId);
  assert.equal(await hook(other.invoiceId, { reference: orderNum }), 200);
  assert.equal((await ledger('order', { orderNum })).cert.got, 0);
  assert.deepEqual(await news(), [`💳 ОПЛАЧЕНО 1700 грн\nЗамовлення №${o}\nРахунок ${other.invoiceId}`]);
});

test('доплата, а банк мовчить: 200 і позначка; отямився — списано', async () => {
  const c = await born();
  const o = num('R');
  const a = await order(o, [T(1000), T(700)], c.code);
  pay(a.invoiceId);
  bank.down['/invoice/status'] = true;
  assert.equal(await hook(a.invoiceId), 200);
  await new Promise((r) => setTimeout(r, 250));
  const m = await news();
  assert.equal(m.length, 1);
  assert.match(m[0], /^⚠️ НЕ ЗВІРЕНО З БАНКОМ: оплата 700 грн\n[\s\S]*Тут є сертифікат/);
  assert.ok(!m[0].includes('RG-'));
  assert.equal((await spendOf(o)).state, 'held');
  // банк отямився, поки ми допитувались у тлі, — повтору не треба
  bank.down = {};
  const o2 = num('R');
  const e = await born();
  const b = await order(o2, [T(1000), T(700)], e.code);
  Object.assign(bank.inv.get(b.invoiceId), { status: 'success', says: { status: 'processing' } });
  assert.equal(await hook(b.invoiceId), 200);
  delete bank.inv.get(b.invoiceId).says;
  await new Promise((r) => setTimeout(r, 250));
  assert.equal((await spendOf(o2)).state, 'spent');
  assert.match((await news())[0], /^💳 ОПЛАЧЕНО 700 грн[\s\S]*Сертифікат RG-/);
});

test('часткове повернення: названо повернене, повтор мовчить, сертифікат живий', async () => {
  const c = await born();
  refund(c.invoiceId, 80);
  for (let i = 0; i < 2; i++) assert.equal(await hook(c.invoiceId, { status: 'reversed' }), 200);
  assert.deepEqual(await news(), [
    `↩️ ПОВЕРНЕНО 80 грн із 1180, лишилось 1100 грн\nЗамовлення №${c.orderNum}\nРахунок ${c.invoiceId}` +
    `\n🎁 Сертифікат ${c.code}: діє далі, на балансі 1 000 грн`
  ]);
  refund(c.invoiceId, 1100);
  for (let i = 0; i < 2; i++) assert.equal(await hook(c.invoiceId), 200);
  const m = await news();
  assert.equal(m.length, 1, m.join('\n---\n'));
  assert.match(m[0], /^↩️ ПОВЕРНЕНО 1180 грн\n[\s\S]*заблоковано/);

  // доплата: про списане із сертифіката нагадуємо
  const e = await born();
  const o = num('R');
  const a = await order(o, [T(1000), T(700)], e.code);
  pay(a.invoiceId);
  await hook(a.invoiceId);
  await news();
  refund(a.invoiceId, 200);
  await hook(a.invoiceId, { status: 'reversed' });
  assert.match((await news())[0], /^↩️ ПОВЕРНЕНО 200 грн із 700, лишилось 500 грн\n[\s\S]*списано 1 000 грн/);
});

test('повернення бачить лише виписка, а рахунок ще ні — код не народжується', async () => {
  const orderNum = num('G');
  const r = await ask('gift-create', { ...BUY, orderNum });
  pay(r.invoiceId);
  const was = face(bank.inv.get(r.invoiceId));
  refund(r.invoiceId, 1180);
  bank.inv.get(r.invoiceId).says = { ...was, cancelList: undefined };
  assert.equal(await hook(r.invoiceId, { ...was, cancelList: undefined }), 200);
  const { cert } = await ledger('order', { orderNum });
  assert.deepEqual([cert.state, cert.got], ['waiting', 0]);
  await news();
});

test('повернення, а банк мовчить: 500, і повтор блокує та каже про це', async () => {
  const c = await born();
  refund(c.invoiceId, 1180);
  bank.down['/invoice/status'] = true;
  assert.equal(await hook(c.invoiceId), 500);
  assert.match((await news())[0], /^⚠️ НЕ ЗВІРЕНО З БАНКОМ: повернення 1180 грн[\s\S]*ще не заблоковано/);
  assert.equal((await ledger('order', { orderNum: c.orderNum })).cert.state, 'active');
  bank.down = {};
  assert.equal(await hook(c.invoiceId), 200);
  assert.match((await news())[0], /^↩️ ПОВЕРНЕНО 1180 грн[\s\S]*: заблоковано/);
});

test('звичайне замовлення при живому реєстрі: ті самі слова, що й без нього', async () => {
  const o = num('R');
  const r = await order(o, [T(700)], '', { shipping: 90 });
  const tail = `\nЗамовлення №${o}\nРахунок ${r.invoiceId}`;
  pay(r.invoiceId);
  meta.length = 0;
  for (let i = 0; i < 2; i++) assert.equal(await hook(r.invoiceId), 200);
  assert.deepEqual(await news(), ['💳 ОПЛАЧЕНО 790 грн' + tail]);
  assert.deepEqual(meta.map((x) => x.custom_data.value), [790]);
  refund(r.invoiceId, 200);
  for (let i = 0; i < 2; i++) assert.equal(await hook(r.invoiceId, { status: 'reversed' }), 200);
  assert.deepEqual(await news(), ['↩️ ПОВЕРНЕНО 200 грн із 790, лишилось 590 грн' + tail]);
  bank.down['/invoice/status'] = true;
  assert.equal(await hook(r.invoiceId, { invoiceId: 'mute' }), 200);
  await new Promise((s) => setTimeout(s, 150));
  bank.down = {};
  assert.deepEqual(await news(), [
    `⚠️ НЕ ЗВІРЕНО З БАНКОМ: оплата 790 грн\nЗамовлення №${o}\nРахунок mute\nПеревірте в адмінці, перш ніж відправляти`
  ]);
  assert.equal(await letter(alien(o, 790)), 200);
  assert.deepEqual(await news(), []);
});

test('реєстр моргнув саме на доплаті — допитуємо його вже після «ok»', async () => {
  const c = await born();
  const o = num('R');
  const a = await order(o, [T(1000), T(700)], c.code);
  pay(a.invoiceId);
  await ledger('__fail', { n: 1, only: 'order' });
  assert.equal(await hook(a.invoiceId), 200);
  const m = await news();
  assert.equal(m.length, 1);
  assert.match(m[0], /^💳 ОПЛАЧЕНО 700 грн[\s\S]*Сертифікат RG-/);
  assert.equal((await spendOf(o)).state, 'spent');
});

test('виписка мовчить: дешевий запізнілий рахунок не блокує оплаченого', async () => {
  const c = await born();
  bank.inv.set('late', { invoiceId: 'late', status: 'success', amount: 100, reference: c.orderNum, cancelList: [], hidden: true });
  bank.down['/statement'] = true;
  assert.equal(await hook('late'), 500);
  bank.down = {};
  const { cert } = await ledger('order', { orderNum: c.orderNum });
  assert.deepEqual([cert.state, cert.got], ['active', 1180]);
  await news();
  // а перша оплата обходиться й без виписки
  bank.down['/statement'] = 'throw';
  const d = await born();
  bank.down = {};
  assert.match(d.code, /^RG-/);
});

/* ---------- Адмінка ---------- */

test('повернення й списання руками', async () => {
  const c = await born();
  const o = num('R');
  const a = await order(o, [T(1000), T(700)], c.code);
  // ще не оплачено: рахунок гасимо разом із бронею
  let r = await admin('gift-set', { op: 'back', orderNum: o });
  assert.deepEqual([r.ok, r.cert.left, r.spend.state, bank.inv.get(a.invoiceId).status], [true, 1000, 'back', 'expired']);
  const o2 = num('R');
  await order(o2, [T(700)], c.code);
  r = await admin('gift-set', { op: 'back', orderNum: o2, amount: 200 });
  assert.deepEqual([r.cert.left, r.spend.returned], [500, 200]);
  r = await admin('gift-set', { op: 'back', orderNum: o2 });
  assert.equal(r.cert.left, 1000);
  const p = await ask('pay-paid', { orderNum: o2 });
  assert.deepEqual([p.paid, p.refunded], [false, true]);

  r = await admin('gift-set', { op: 'apply', orderNum: 'M-1', code: c.code, want: 1500 });
  assert.deepEqual([r.ok, r.spend.amount, r.spend.due], [true, 1000, 500]);
  const link = await admin('pay-link', { orderNum: 'M-1', items: [T(1000), T(500)], shipping: 70, to: BUYER.email });
  assert.deepEqual([link.ok, link.amount], [true, 570], 'посилання — лише на доплату');
  pay(link.invoiceId);
  await hook(link.invoiceId);
  assert.equal((await ask('pay-paid', { orderNum: 'M-1' })).paid, true);
  assert.equal((await admin('gift-set', { op: 'drop', orderNum: o })).ok, false);
  assert.equal((await admin('gift-set', { op: 'block', orderNum: c.orderNum, note: 'x' })).cert.state, 'blocked');
  await news();
});

test('список і pay-map', async () => {
  const c = await born();
  const o = num('R');
  await order(o, [T(700)], c.code);
  const m = await admin('pay-map');
  assert.deepEqual(m.gifts.certs[c.orderNum], { code: c.code, nominal: 1000, left: 300, state: 'active', kind: 'print', toName: 'Олена', note: '' });
  assert.deepEqual(m.gifts.spends[o], { code: c.code, off: 700, returned: 0, due: 0, state: 'spent' });
  assert.ok(m.map[c.orderNum].paid === 1180);
  const l = await admin('gift-list');
  const row = l.certs.find((x) => x.orderNum === c.orderNum);
  assert.deepEqual([row.left, row.held, row.info.buyer.name, row.spends[0].orderNum, typeof row.paid], [300, 0, BUYER.name, o, 'number']);
  assert.ok(l.totals.count > 1);
  await ledger('__fail', { n: 9 });
  const down = await admin('pay-map');
  await ledger('__fail', { n: 0 });
  assert.deepEqual([down.ok, down.gifts, down.map[c.orderNum].paid], [true, null, 1180]);
  await news();
});

test('ключ адміністратора: хибний, порожній, незаданий', async () => {
  for (const type of ['gift-list', 'gift-set']) {
    assert.equal((await ask(type, { op: 'back', orderNum: 'R' })).http, 403);
    assert.equal((await ask(type, { key: 'не той' })).http, 403);
  }
  const open = start({ ADMIN_KEY: '' });
  try {
    for (const key of ['', undefined, KEY]) {
      assert.equal((await ask('gift-list', { key }, open)).http, 403);
      assert.equal((await ask('gift-set', { key, op: 'block' }, open)).http, 403);
      assert.equal((await ask('pay-map', { key }, open)).gifts, null);
    }
  } finally { await open.dispose(); }
});

/* ---------- Реєстру немає ---------- */

test('реєстр упав: G — 500 і повтор, решта — як завжди', async () => {
  const g = num('G');
  const r = await ask('gift-create', { ...BUY, orderNum: g });
  pay(r.invoiceId);
  await ledger('__fail', { n: 3 });
  assert.equal(await hook(r.invoiceId), 500);
  assert.match((await news())[0], /Реєстр сертифікатів не відповів — коду ще немає/);
  assert.equal(await hook(r.invoiceId), 200);
  assert.equal((await news()).filter((x) => x.includes('Код: RG-')).length, 1);
  codes.push((await ledger('order', { orderNum: g })).cert.code);

  await ledger('__fail', { n: 99 });
  const o = 'R-261224-777';
  const a = await order(o, [T(700)], '', { shipping: 90 });
  assert.deepEqual([a.ok, a.amount], [true, 790]);
  pay(a.invoiceId);
  assert.equal(await hook(a.invoiceId), 200);
  assert.match((await news())[0], /ОПЛАЧЕНО 790 грн[\s\S]*Реєстр сертифікатів не відповів/);
  assert.equal((await ask('pay-paid', { orderNum: o })).paid, true);
  assert.deepEqual((({ giftError, reason }) => [giftError, reason])(await order(num('R'), [T(700)], codes[0])), [true, 'off']);
  assert.equal((await ask('gift-check', { code: codes[0] })).ok, false);
  await ledger('__fail', { n: 0 });
});

test('привʼязки немає зовсім: звичайні оплати рівно ті самі', async () => {
  const bare = start({}, false);
  try {
    const o = 'R-261224-778';
    const a = await ask('pay-create', { orderNum: o, items: [T(700)], shipping: 90 }, bare);
    assert.deepEqual([a.ok, a.amount, a.goods, 'gift' in a], [true, 790, 700, false]);
    pay(a.invoiceId);
    assert.equal(await hook(a.invoiceId, {}, bare), 200);
    assert.deepEqual(await news(), [`💳 ОПЛАЧЕНО 790 грн\nЗамовлення №${o}\nРахунок ${a.invoiceId}`]);
    assert.equal((await ask('pay-paid', { orderNum: o }, bare)).paid, true);
    assert.equal((await ask('pay-create', { orderNum: o, items: [T(700)] }, bare)).paidAlready, true);
    assert.equal((await admin('pay-refund', { invoiceId: a.invoiceId }, bare)).ok, true);
    assert.equal(await hook(a.invoiceId, {}, bare), 200);
    assert.deepEqual(await news(), [`↩️ ПОВЕРНЕНО 790 грн\nЗамовлення №${o}\nРахунок ${a.invoiceId}`]);
    assert.equal((await ask('gift-create', { ...BUY, orderNum: num('G') }, bare)).reason, 'off');
    assert.equal((await ask('gift-check', { code: 'RG-22222-22222' }, bare)).ok, false);
    assert.equal((await admin('gift-list', {}, bare)).ok, false);
    assert.equal((await admin('pay-map', {}, bare)).gifts, null);
    assert.equal((await ask('pay-create', { orderNum: num('R'), items: [T(1)], gift: codes[0] }, bare)).reason, 'off');
  } finally { await bare.dispose(); }
});

/* ---------- Лист, повідомлення, витоки ---------- */

test('лист і Telegram про замовлення', async () => {
  const items = [{ name: 'Подарунковий сертифікат', qty: 1, sum: '1 000 грн' }];
  const base = { orderNum: 'G-261224-1', items, total: '1 180 грн', to: BUYER.email, name: 'Тарас', phone: '+380971112233', delivery: 'Київ' };
  mails.length = 0;
  await ask('order', { ...base, giftBuy: { nominal: '1 000 грн', kind: 'online', toName: 'Олена', who: 'other', to: 'на пошту o@x.ua', shipNote: '' } });
  let [m] = await news();
  assert.match(m, /^🎁 НОВИЙ СЕРТИФІКАТ №G-261224-1\n⏳ Не оплачено/);
  assert.match(m, /💻 Електронний → надіслати на пошту o@x\.ua/);
  assert.ok(!m.includes('Доставка:'));
  assert.match(mails[0].html, /Щойно оплата пройде/);
  assert.ok(!/звʼяжеться з вами для підтвердження/.test(mails[0].html));

  await ask('order', { ...base, orderNum: 'R-1', gift: { code: codes[0], off: '700 грн', due: '480 грн', left: '' } });
  [m] = await news();
  assert.ok(m.includes(`🎁 Сертифікат ${codes[0]}: −700 грн\n💰 До сплати: 480 грн`));
  assert.match(mails[1].html, /Сертифікат[\s\S]*−700 грн[\s\S]*До сплати[\s\S]*480 грн/);
  assert.ok(!mails[1].html.includes('лишиться') && !mails[1].html.includes('RG-'), 'коду в листі немає');
  await ask('order', { ...base, orderNum: 'R-2', gift: { code: codes[0], off: '700 грн', due: '0 грн', left: '300 грн' } });
  assert.match((await news())[0], /−700 грн · лишилось 300 грн/);
  await ask('order', { ...base, orderNum: 'R-3' });
  assert.ok(!(await news())[0].includes('ертифікат R'));
});

test('gift-check: не частіше 20 на хвилину з однієї адреси', async () => {
  const one = () => mf.dispatchFetch('https://w.test/', {
    method: 'POST', body: JSON.stringify({ type: 'gift-check', code: 'RG-22222-22222' }), headers: { 'CF-Connecting-IP': '9.9.9.9' }
  }).then((r) => r.json());
  const all = [];
  for (let i = 0; i < 22; i++) all.push(await one());
  assert.deepEqual(all.map((r) => r.ok), [...Array(20).fill(true), false, false]);
});

test('публічні відповіді не віддають кодів, імен і контактів', async () => {
  const c = await born();
  const o = num('R');
  const half = await order(o, [T(1000), T(700)], c.code);
  const full = num('R');
  const c2 = await born();
  await order(full, [T(700)], c2.code);
  // без жодної підказки в запиті: тільки номери, які можна вгадати
  for (const orderNum of [c.orderNum, c2.orderNum, o, full]) {
    for (const type of ['pay-paid', 'pay-create', 'pay-status', 'pay-map', 'pay-find', 'pay-link', 'pay-doubles', 'pay-refund', 'gift-create', 'gift-check', 'gift-list', 'gift-set', 'order', 'status']) {
      const res = await mf.dispatchFetch('https://w.test/', {
        method: 'POST', headers: { 'CF-Connecting-IP': '10.1.1.' + (ip++ % 250) },
        body: JSON.stringify({ type, orderNum, num: orderNum, invoiceId: half.invoiceId, items: [T(1)], op: 'back' })
      });
      answers.push({ type, sent: '', text: await res.text() });
    }
  }
  for (const { type, sent, text } of answers) {
    // власний код, який людина щойно ввела, повертаємо — чужого ні
    for (const code of codes) if (text.includes(code)) assert.ok(sent.toUpperCase().includes(code), type + ': чужий код у ' + text);
    for (const secret of ['Олена', 'Леся', 'Тарас', '380971112233', '380501112233', 'taras@', 'відділення', 'бантом']) {
      assert.ok(!text.includes(secret), type + ' віддає «' + secret + '»: ' + text);
    }
  }
  await news();
});

test('наостанок: журнал сходиться із залишками, коди різні', async () => {
  const { certs } = await admin('gift-list');
  const moves = await ledger('__moves');
  const live = certs.filter((c) => c.code);
  assert.equal(new Set(live.map((c) => c.code)).size, live.length);
  for (const c of live) {
    assert.equal(moves.filter((m) => m.code === c.code).reduce((n, m) => n + m.amount, 0), c.left, c.code);
    assert.ok(c.left >= 0 && c.left <= c.nominal);
  }
});

try {
  await mf.ready;
  for (const [name, fn] of tests) {
    try { await fn(); } catch (e) { console.error('✗ ' + name); throw e; }
  }
  console.log(`✓ Сертифікат наскрізь у workerd: ${tests.length} сценаріїв`);
} finally {
  await mf.dispose();
}
