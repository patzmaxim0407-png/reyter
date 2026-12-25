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

const bank = { inv: new Map(), n: 0, down: {}, onRemove: null, onCancel: null, onCreate: null, calls: [], asked: [] };
const tg = { sent: [], down: false, deaf: [] };
const mails = [];
const meta = [];
/* Суми пишемо з нерозривними пробілами (на те окремий тест), а
   порівнюємо зі звичайними: інакше очікування не прочитати. */
const soft = (s) => String(s || '').replace(/\u00a0|&nbsp;/g, ' ');
const json = (b, status = 200) => new Res(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json' } });
const bad = (errText) => json({ errCode: 'BAD_REQUEST', errText }, 400);

// fetch у воркері КИДАЄ: коло переадресацій — найпростіший спосіб це влаштувати
const broken = (url) => new Res(null, { status: 307, headers: { Location: url } });

async function bankCall(path, q, body, url) {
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
    if (bank.onCreate) { const f = bank.onCreate; bank.onCreate = null; await f(); }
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
        .map((x) => ({ invoiceId: x.invoiceId, status: 'success', amount: x.amount, ccy: 980, reference: x.reference, cancelList: x.lag ? [] : x.cancelList.filter((c) => c.status !== 'failure') }))
    });
  }
  const x = bank.inv.get(body ? body.invoiceId : q.get('invoiceId'));
  if (!x) return json({ errText: 'invoice not found' }, 404);
  if (path === '/invoice/status') bank.asked.push(x.invoiceId);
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
    if (bank.onCancel) return bank.onCancel(x, amount, url);
    refund(x.invoiceId, amount / 100);
    return json({ status: 'success' });
  }
  return bad('невідомий шлях ' + path);
}
const done = (list) => list.reduce((n, c) => n + (!c.status || c.status === 'success' ? c.amount : 0), 0);
const face = ({ invoiceId, status, amount, reference, cancelList, createdDate }) => ({
  invoiceId, status, amount, ccy: 980, reference, createdDate, modifiedDate: new Date().toISOString(),
  finalAmount: amount - done(cancelList),
  ...(cancelList.length ? { cancelList: cancelList.map((c) => ({ status: 'success', ...c })) } : {})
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

/* База впізнає токен за підписом, а профіль показує лише його
   власникові. Тут підпис — чи видавали ми такий токен. */
const base = { tokens: new Map(), calls: [], down: 0, onUser: null };
const part = (x) => Buffer.from(JSON.stringify(x)).toString('base64url');
/** Токен Firebase. legit: false — підробка: тіло яке завгодно, а підпису немає. */
function token(sub, email, { legit = true, ...over } = {}) {
  const t = part({ alg: 'RS256', typ: 'JWT' }) + '.' + part({ sub, user_id: sub, email, email_verified: true, ...over }) + '.' + part(++seq);
  if (legit) base.tokens.set(t, sub);
  return t;
}
async function userDoc(req, url, path) {
  const sent = (req.headers.get('authorization') || '').replace('Bearer ', '');
  base.calls.push(path);
  if (base.onUser) await base.onUser();
  if (base.down) return base.down === 'throw' ? broken(url) : json({}, base.down);
  if (!base.tokens.has(sent)) return json({ error: { status: 'UNAUTHENTICATED' } }, 401);
  if ('users/' + base.tokens.get(sent) !== path) return json({ error: { status: 'PERMISSION_DENIED' } }, 403);
  return path.endsWith('new') ? json({}, 404) : json({ name: path });
}

async function world(req) {
  const u = new URL(req.url);
  const body = req.method === 'POST' ? await req.json().catch(() => null) : null;
  if (u.host === 'api.monobank.ua') return bankCall(u.pathname.replace('/api/merchant', ''), u.searchParams, body, req.url);
  if (u.host === 'api.telegram.org') {
    if (tg.down || tg.deaf.includes(String(body.chat_id))) return json({ ok: false, description: 'телеграм ліг' }, 500);
    tg.sent.push(body);
    return json({ ok: true });
  }
  if (u.host === 'firestore.googleapis.com') {
    const path = decodeURIComponent(u.pathname.split('/documents/')[1]);
    if (path.startsWith('users/')) return userDoc(req, req.url, path);
    const doc = DOCS[decodeURIComponent(u.pathname.split('/documents/')[1])];
    return doc ? json(fs(doc).mapValue) : json({}, 404);
  }
  if (u.host === 'api.resend.com') { mails.push({ ...body, html: soft(body.html), raw: body.html }); return json({ id: 'm1' }); }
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
const giftsSrc = swap(await read('gifts.js'), 'const MINUTE = 60_000;', 'const MINUTE = 500;');
/* Реєстр, який уміє «падати» на замовлення: {op:'__fail', n, late}.
   late — операцію виконано, а відповідь загубилась; ms — завис.
   Вхід лічить і те, що воркер лишив собі на «після відповіді». */
const DOOR = `
import worker from './worker.js';
let busy = 0;
const track = (p) => { busy++; const done = () => { busy--; }; Promise.resolve(p).then(done, done); return p; };
export default {
  fetch(req, env, ctx) {
    if (new URL(req.url).pathname === '/__busy') return Response.json(busy);
    return track(worker.fetch(req, env, { waitUntil: (p) => ctx.waitUntil(track(p)) }));
  }
};
`;
const ENTRY = DOOR + `
import { GiftLedger as Real } from './gifts.js';
export class GiftLedger extends Real {
  async fetch(req) {
    const d = await req.clone().json();
    if (d.op === '__fail') { this.fail = d; return Response.json({ ok: true }); }
    if (d.op === '__age') return Response.json(this.rows('UPDATE certs SET paid = paid - ? WHERE order_num = ? RETURNING paid', d.ms, d.orderNum));
    if (d.op === '__owner') return Response.json(this.rows('SELECT uid FROM certs WHERE order_num = ?', d.orderNum));
    if (d.op === '__moves') return Response.json(this.rows('SELECT * FROM moves'));
    if (this.fail && this.fail.n > 0 && (!this.fail.only || this.fail.only === d.op)) {
      this.fail.n--;
      if (this.fail.late) await super.fetch(req);
      if (this.fail.ms) await new Promise((r) => setTimeout(r, this.fail.ms));
      return new Response('ліг', { status: 500 });
    }
    return super.fetch(req);
  }
}`;
const KEY = 'ключ-адміна';
const live = []; // усі воркери тесту: новини чекаємо від кожного
const start = (over = {}, gifts = true, src = workerSrc) => { const one = new Miniflare({
  modules: [
    { type: 'ESModule', path: 'index.js', contents: gifts ? ENTRY : DOOR },
    { type: 'ESModule', path: 'worker.js', contents: src },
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
}); live.push(one); return one; };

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
  // увійшовши, людина бачить своє — на те окремі сценарії
  if (!ADMIN.includes(type) && !body.idToken) answers.push({ type, sent: JSON.stringify(body), text });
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
const busy = async () => {
  let n = 0;
  for (const on of live) n += await on.dispatchFetch('https://w.test/__busy').then((r) => r.json(), () => 0);
  return n;
};
/** Повідомлення Telegram ідуть уже після відповіді — чекаємо, доки
 *  воркер скінчить. Хто завис на банку чи реєстрі, того не
 *  дочекатись: тоді досить, що 120 мс нічого не приходить. */
async function news() {
  let was = tg.sent.length, since = performance.now();
  while (await busy() && performance.now() - since < 120) {
    await new Promise((r) => setTimeout(r, 5));
    if (was !== tg.sent.length) { was = tg.sent.length; since = performance.now(); }
  }
  return tg.sent.splice(0).map((m) => soft(m.text));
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
  ask('pay-create', { orderNum: o, items, shipping: 0, to: BUYER.email, phone: BUYER.phone, ...(gift ? { gift } : {}), ...over });
const codes = [];
/** Дочекатись повідомлення про цей номер. */
async function until(orderNum) {
  for (let i = 0; i < 200; i++) {
    const at = tg.sent.findIndex((m) => m.text.includes(orderNum));
    if (at >= 0) return soft(tg.sent.splice(at, 1)[0].text);
    await new Promise((r) => setTimeout(r, 20));
  }
  return '';
}
/** Замовлення записане — списати. */
const take = (o, code) => ask('gift-take', { orderNum: o, code });
/** Сертифікат закриває все: оформили, записали, списали. */
async function covered(o, items, code) {
  const r = await order(o, items, code);
  assert.deepEqual([r.covered, r.paid], [true, undefined], r.error);
  const t = await take(o, code);
  assert.equal(t.ok, true, t.error);
  return t;
}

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
  // суми під виставленим рахунком не змінити: для іншої — інший номер
  assert.equal((await ask('gift-create', { ...BUY, orderNum, nominal: 90000 })).reason, 'num');
  assert.equal(bank.inv.get(cheap.invoiceId).status, 'created', 'і рахунку чужа форма не гасить');
  const dear = num('G');
  await ask('gift-create', { ...BUY, orderNum: dear, nominal: 90000 });
  // чужий кошик під цим номером нічого не важить: сума з реєстру
  assert.equal((await ask('pay-create', { orderNum: dear, items: [T(1)], promo: 'ALL', shipping: 0, gift: codes[0] })).amount, 90180);
  // навіть якби банк провів дешевий рахунок під дорогим номером
  bank.inv.set('cheap', { invoiceId: 'cheap', status: 'success', amount: 73000, reference: dear, cancelList: [] });
  await hook('cheap');
  const { cert } = await ledger('order', { orderNum: dear });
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
  await covered(num('R'), [T(700)], c.code);
  // виписка ще не бачить повернення — код однаково вже не гроші
  bank.inv.get(c.invoiceId).lag = true;
  assert.equal((await admin('pay-refund', { invoiceId: c.invoiceId })).ok, true);
  let { cert } = await ledger('order', { orderNum: c.orderNum });
  assert.equal(cert.state, 'blocked');
  assert.match(cert.note, /700\sгрн/);
  const said = (await news()).at(-1);
  assert.match(said, /ПОВЕРНЕНО[\s\S]*заблоковано[\s\S]*700 грн/);
  // котре саме спинити — інакше довелось би шукати його за кодом
  assert.match(said, /\nНим платили: №R-\S+ — 700 грн\. Перевірте, перш ніж відправляти$/);
  // банк повторить те саме своїм листом — двічі не кажемо
  await hook(c.invoiceId, { status: 'reversed' });
  assert.deepEqual(await news(), []);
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
  assert.deepEqual([r.ok, r.covered, r.paid, r.amount, r.gift], [true, true, undefined, 0, { code: c.code, off: 700, left: 300 }]);
  assert.deepEqual([r.goods, r.discount, r.promoOff, r.loyalty, r.shipping, r.invoiceId, r.pageUrl], [700, 0, 0, 0, 0, '', '']);
  assert.deepEqual([await news(), (await ask('pay-paid', { orderNum: o })).paid, (await spendOf(o)).state], [[], false, 'held'], 'ще нічого не списано');
  assert.deepEqual((await take(o, c.code)).gift, { off: 700, left: 300 });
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
  await ledger('__fail', { n: 9, late: true, only: 'take' });
  assert.deepEqual([(await take(o, c.code)).reason], ['off']);
  await ledger('__fail', { n: 0 });
  assert.deepEqual((await take(o, c.code)).gift, { off: 700, left: 300 });
  // так само з записом рахунку: живий рахунок не можна погасити самим собою
  await ledger('__fail', { n: 1, late: true, only: 'invoice' });
  const r = await order(num('R'), [T(700)], c.code, { shipping: 90 });
  assert.equal(r.ok, true, r.error);
  assert.equal(bank.inv.get(r.invoiceId).status, 'created');
  // новина про списання, відповідь на яке загубилась, озветься за «хвилину»
  await new Promise((s) => setTimeout(s, 600));
  await admin('pay-map');
  assert.equal((await news()).filter((x) => x.includes(o)).length, 1);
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
  assert.deepEqual([r.ok, r.covered, r.amount, r.gift.off], [true, true, 0, 0]);
  await news();
});

test('десять оформлень одним кодом в одну мить', async () => {
  const c = await born();
  const all = await Promise.all(Array.from({ length: 10 }, async () => {
    const o = num('R');
    return { ...(await order(o, [T(333)], c.code)), num: o };
  }));
  /* Пізніший міг перехопити бронь у ранішого: відкладене — ще не
     списане. Списують усі водночас, і кожен — сповна або ніяк. */
  const live = all.filter((r) => r.covered || (r.invoiceId && bank.inv.get(r.invoiceId).status === 'created'));
  const took = await Promise.all(live.map((r) => r.covered && take(r.num, c.code)));
  const got = took.filter((r) => r && r.ok);
  assert.ok(got.length > 0 && got.every((r) => r.gift.off === 333), JSON.stringify(took));
  for (const r of took) assert.ok(!r || r.ok || r.reason === 'empty', JSON.stringify(r));
  const { cert } = await admin('gift-list', { orderNum: c.orderNum });
  assert.ok(cert.left >= 0 && cert.left + cert.held === 1000 - 333 * got.length, JSON.stringify(cert));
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
  assert.deepEqual([d.covered, d.gift], [true, { code: c.code, off: 700, left: 300 }]);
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
    assert.deepEqual([b.ok, b.giftError, b.reason, b.left], [false, true, 'empty', 1000], state);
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
  assert.equal((await order(num('R'), [T(500)], c.code)).covered, true);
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
  await covered(num('R'), [T(700)], c.code); // звільнив і забрав 700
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
  const b = await order(o, [T(1000), T(700)], '', { previousInvoiceId: a.invoiceId });
  assert.deepEqual([b.ok, b.amount, b.gift], [true, 1700, undefined]);
  assert.equal(bank.inv.get(a.invoiceId).status, 'expired');
  assert.equal(await leftOf(c.code), 1000);
  // і назад: повний рахунок гасне
  const d = await order(o, [T(1000), T(700)], c.code);
  assert.deepEqual([d.amount, bank.inv.get(b.invoiceId).status], [700, 'expired']);
  const f = await order(o, [T(1000), T(700)], '', { previousInvoiceIds: [d.invoiceId] });
  pay(f.invoiceId);
  await hook(f.invoiceId);
  assert.equal(await leftOf(c.code), 1000);
  assert.match((await news())[0], /^💳 ОПЛАЧЕНО 1 700 грн\nЗамовлення №\S+\nРахунок \S+\nℹ️ Заплатили повну ціну карткою, із сертифіката RG-\S+ нічого не списано$/);
});

test('чужий номер замовлення', async () => {
  const c = await born();
  const mine = await born();
  const o = num('R');
  const a = await order(o, [T(1000), T(700)], c.code);
  const other = await order(o, [T(1)], mine.code);
  assert.deepEqual([other.giftError, other.reason], [true, 'num']);
  // без коду й без номера рахунку чужої броні не зняти і рахунку не погасити
  for (const over of [{}, { items: [] }, { previousInvoiceId: 'inv999999' }]) {
    const cheap = await order(o, [T(1)], '', over);
    assert.deepEqual([cheap.ok, cheap.reason], [false, 'num']);
  }
  assert.equal(bank.inv.get(a.invoiceId).status, 'created');
  assert.deepEqual([(await spendOf(o)).state, await leftOf(c.code)], ['held', 0]);
  // та коли за рахунком уже платять, людина чує саме це
  bank.inv.get(a.invoiceId).status = 'processing';
  assert.equal((await order(o, [T(1)])).paidAlready, true);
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
  // банк живий, просто зайнятий
  bank.down['/statement'] = true;
  const r = await order(num('R'), [T(1000), T(700)], c.code);
  bank.down = {};
  assert.deepEqual([r.ok, r.amount], [true, 700]);
});

test('банк не відповів зовсім: другого рахунку за оплачене немає', async () => {
  const no = /Банк не відповів, тож рахунку поки немає/;
  // заплатили за посиланням із листа, а браузер про той рахунок не знає
  for (const o of ['R-261224-701', num('R')]) {
    const a = await admin('pay-link', { orderNum: o, items: [T(1000)], to: BUYER.email });
    pay(a.invoiceId);
    bank.down['/statement'] = 'throw';
    const n = bank.n;
    const r = await order(o, [T(1000)]);
    const l = await admin('pay-link', { orderNum: o, items: [T(1000)], to: BUYER.email });
    const p = await ask('pay-paid', { orderNum: o });
    const map = await admin('pay-map');
    bank.down = {};
    assert.deepEqual([r.ok, l.ok, bank.n], [false, false, n]);
    assert.match(r.error, no);
    assert.deepEqual([p.ok, p.paid, map.ok, map.map], [false, undefined, false, undefined], 'мовчанка — не «оплат немає»');
    assert.equal((await order(o, [T(1000)])).paidAlready, true);
  }
  // із сертифікатом — та сама відмова, яку сайт уже вміє показати
  const c = await born();
  bank.down['/statement'] = 'throw';
  const g = await order(num('R'), [T(1000), T(700)], c.code);
  assert.deepEqual([g.ok, g.giftError, g.reason, no.test(g.error)], [false, true, 'off', true]);
  assert.equal(await leftOf(c.code), 1000);
  bank.down = {};
  // відповів помилкою — платити можна, як і раніше
  bank.down['/statement'] = true;
  assert.equal((await order('R-261224-702', [T(1000)])).ok, true);
  bank.down = {};
  await news();
});

test('GIFT_STOP: покупцям зачинено, адмінка й звичайні оплати працюють', async () => {
  const off = start({ GIFT_STOP: 'так' });
  try {
    const words = 'Сертифікати тимчасово недоступні. Спробуйте трохи згодом';
    const o = num('R');
    const n = bank.n;
    for (const r of [
      await ask('gift-create', { ...BUY, orderNum: num('G') }, off), await ask('gift-check', { code: 'RG-22222-22222' }, off),
      await ask('gift-take', { orderNum: o, code: 'RG-22222-22222' }, off),
      await ask('pay-create', { orderNum: o, items: [T(500)], gift: 'RG-22222-22222' }, off)
    ]) assert.deepEqual([r.ok, r.reason, r.error], [false, 'off', words]);
    assert.equal(bank.n, n);
    assert.equal((await ask('pay-create', { orderNum: 'R-261224-703', items: [T(500)] }, off)).ok, true);
    // купівля, оформлена до вимикача: гроші прийшли — код народжується
    const reg = await off.getDurableObjectNamespace('GIFTS');
    const g = num('G');
    await reg.get(reg.idFromName('main')).fetch('https://gifts/', { method: 'POST', body: JSON.stringify({ op: 'create', ...BUY, orderNum: g }) });
    bank.inv.set('stop', { invoiceId: 'stop', status: 'success', amount: 118000, reference: g, cancelList: [] });
    assert.equal(await hook('stop', {}, off), 200);
    const { cert } = await admin('gift-list', { orderNum: g }, off);
    assert.equal(cert.state, 'active');
    codes.push(cert.code);
    const set = await admin('gift-set', { op: 'apply', orderNum: 'M-91', code: cert.code, want: 500, total: 500, card: 0 }, off);
    assert.equal(set.ok, true, set.error);
    assert.equal((await admin('gift-set', { op: 'back', orderNum: 'M-91' }, off)).cert.left, 1000);
    assert.match((await news()).join(), /СЕРТИФІКАТ №/);
  } finally { await off.dispose(); }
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
    assert.match(m[0], /^⚠️ НЕ ЗВІРЕНО З БАНКОМ: оплата 1 180 грн\n/);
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
  assert.deepEqual(await news(), [`💳 ОПЛАЧЕНО 1 700 грн\nЗамовлення №${o}\nРахунок ${other.invoiceId}`]);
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
    `↩️ ПОВЕРНЕНО 80 грн із 1 180, лишилось 1 100 грн\nЗамовлення №${c.orderNum}\nРахунок ${c.invoiceId}` +
    `\n🎁 Сертифікат ${c.code}: діє далі, на балансі 1 000 грн`
  ]);
  refund(c.invoiceId, 1100);
  for (let i = 0; i < 2; i++) assert.equal(await hook(c.invoiceId), 200);
  const m = await news();
  assert.equal(m.length, 1, m.join('\n---\n'));
  assert.match(m[0], /^↩️ ПОВЕРНЕНО 1 180 грн\n[\s\S]*заблоковано/);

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

test('повернення, а банк мовчить: 500, і повтор блокує та каже про це', async () => {
  const c = await born();
  refund(c.invoiceId, 1180);
  bank.down['/invoice/status'] = true;
  assert.equal(await hook(c.invoiceId), 500);
  assert.match((await news())[0], /^⚠️ НЕ ЗВІРЕНО З БАНКОМ: повернення 1 180 грн[\s\S]*ще не заблоковано/);
  assert.equal((await ledger('order', { orderNum: c.orderNum })).cert.state, 'active');
  bank.down = {};
  assert.equal(await hook(c.invoiceId), 200);
  assert.match((await news())[0], /^↩️ ПОВЕРНЕНО 1 180 грн[\s\S]*: заблоковано/);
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
  await ledger('__fail', { n: 1, only: 'bank' });
  assert.equal(await hook(a.invoiceId), 200);
  await new Promise((s) => setTimeout(s, 150));
  const m = await news();
  assert.equal(m.length, 1);
  assert.match(m[0], /^💳 ОПЛАЧЕНО 700 грн[\s\S]*Сертифікат RG-/);
  assert.equal((await spendOf(o)).state, 'spent');
});

test('виписка мовчить: вебхук обходиться без неї', async () => {
  const c = await born();
  bank.inv.set('late', { invoiceId: 'late', status: 'success', amount: 100, reference: c.orderNum, cancelList: [], hidden: true });
  bank.down['/statement'] = 'throw';
  assert.equal(await hook('late'), 200);
  const { cert } = await ledger('order', { orderNum: c.orderNum });
  assert.deepEqual([cert.state, cert.got], ['active', 1181], 'дешевий запізнілий рахунок оплаченого не блокує');
  assert.match((await news())[0], /уже був оплачений/);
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
  await covered(o2, [T(700)], c.code);
  r = await admin('gift-set', { op: 'back', orderNum: o2, amount: 200 });
  assert.deepEqual([r.cert.left, r.spend.returned], [500, 200]);
  r = await admin('gift-set', { op: 'back', orderNum: o2 });
  assert.equal(r.cert.left, 1000);
  const p = await ask('pay-paid', { orderNum: o2 });
  assert.deepEqual([p.paid, p.refunded], [false, true]);

  r = await admin('gift-set', { op: 'apply', orderNum: 'M-1', code: c.code, want: 1000, total: 1570, card: 0 });
  assert.deepEqual([r.ok, r.spend.amount, r.spend.due], [true, 1000, 570]);
  const link = await admin('pay-link', { orderNum: 'M-1', items: [T(1000), T(500)], shipping: 70, to: BUYER.email });
  assert.deepEqual([link.ok, link.amount], [true, 570], 'посилання — лише на доплату');
  pay(link.invoiceId);
  await hook(link.invoiceId);
  assert.equal((await ask('pay-paid', { orderNum: 'M-1' })).paid, true);
  assert.equal((await admin('gift-set', { op: 'drop', orderNum: o })).ok, false);
  assert.equal((await admin('gift-set', { op: 'block', orderNum: c.orderNum, note: 'x' })).cert.state, 'blocked');
  await news();
});

/** Купівля, за яку не заплатили. */
async function unpaid(over = {}) {
  const orderNum = num('G');
  const r = await ask('gift-create', { ...BUY, orderNum, ...over });
  assert.equal(r.ok, true, r.error);
  return { orderNum, id: r.invoiceId };
}
const forget = (orderNum, on) => admin('gift-set', { op: 'forget', orderNum }, on);
const listed = async (orderNum) => (await admin('gift-list')).certs.find((c) => c.orderNum === orderNum);

test('прибрати неоплачену: рахунок гасне, рядок зникає, повтор спокійний', async () => {
  await news();
  const { orderNum, id } = await unpaid();
  for (const key of ['', 'не той']) assert.equal((await ask('gift-set', { op: 'forget', orderNum, key })).http, 403);
  assert.deepEqual([bank.inv.get(id).status, !!(await listed(orderNum))], ['created', true]);
  const was = (await admin('gift-list')).totals.waiting;
  const twice = await Promise.all([forget(orderNum), forget(orderNum)]);
  assert.deepEqual(twice.map((r) => r.ok), [true, true]);
  assert.deepEqual([bank.inv.get(id).status, await listed(orderNum), (await admin('gift-list')).totals.waiting], ['expired', undefined, was - 1]);
  assert.equal(orderNum in (await admin('pay-map')).gifts.certs, false);
  assert.equal((await forget(orderNum)).ok, true);
  assert.equal((await ask('pay-create', { orderNum })).reason, 'missing', 'покупець, що вернувся платити, чує «оформіть ще раз»');
  // той самий номер можна купити знову
  assert.equal((await ask('gift-create', { ...BUY, orderNum })).ok, true);
  assert.equal((await forget(orderNum)).ok, true);
  // лише про цей номер: сусідні сценарії могли ще не договорити
  assert.deepEqual((await news()).filter((m) => m.includes(orderNum)), []);
});

test('прибрати не можна: платять, заплатили, банк чи реєстр мовчить', async () => {
  const { orderNum, id } = await unpaid();
  const stays = async (reason, name) => {
    const r = await forget(orderNum);
    assert.deepEqual([r.ok, r.reason, !!r.error, !!(await listed(orderNum))], [false, reason, true, true], name);
    return r;
  };
  for (const status of ['processing', 'hold']) {
    bank.inv.get(id).status = status;
    await stays('paying', status);
  }
  bank.inv.get(id).status = 'created';
  for (const how of [true, 'throw']) {
    for (const path of ['/invoice/status', '/invoice/remove', '/statement']) {
      bank.inv.get(id).status = 'created';
      bank.down = { [path]: how };
      await stays('bank', path);
    }
  }
  bank.down = {};
  await ledger('__fail', { n: 9 });
  assert.equal((await forget(orderNum)).reason, 'off');
  await ledger('__fail', { n: 0 });
  // рахунок уже погас, а рядок лишився — друга спроба доводить до кінця, хоч відповідь і загубиться
  await ledger('__fail', { n: 1, late: true, only: 'forget' });
  assert.equal((await forget(orderNum)).ok, true);
  assert.equal(await listed(orderNum), undefined);
  await news();
});

test('прибирають, а вже заплачено без вебхука: код народжується, рядок лишається', async () => {
  await news();
  // просто оплачено; заплатили в мить, коли гасили; рахунком, про який реєстр не знає
  const plain = await unpaid();
  pay(plain.id);
  const race = await unpaid();
  bank.onRemove = (x) => { x.status = 'success'; };
  const raced = await forget(race.orderNum);
  const other = await unpaid();
  const lost = 'inv' + ++bank.n;
  bank.inv.set(lost, { ...bank.inv.get(other.id), invoiceId: lost, status: 'success', cancelList: [] });
  for (const [x, r] of [[plain, await forget(plain.orderNum)], [race, raced], [other, await forget(other.orderNum)]]) {
    assert.deepEqual([r.ok, r.reason, r.cert.state], [false, 'paid', 'active'], JSON.stringify(r));
    const said = await until(x.orderNum);
    assert.ok(said.includes('СЕРТИФІКАТ №' + x.orderNum), said);
  }
  const { code } = await listed(plain.orderNum);
  assert.equal((await forget(plain.orderNum)).ok, false);
  assert.equal((await listed(plain.orderNum)).code, code);
  // повернене — теж гроші
  refund(plain.id, 1180);
  assert.equal(await hook(plain.id), 200);
  assert.equal((await forget(plain.orderNum)).reason, 'paid');
  assert.equal((await forget(num('R'))).reason, 'num');
  await news();
});

test('прибрали, поки робився рахунок: новий гасне, рядка немає', async () => {
  const orderNum = num('G');
  let gone;
  bank.onCreate = async () => { gone = await forget(orderNum); };
  const r = await ask('gift-create', { ...BUY, orderNum });
  assert.deepEqual([gone.ok, gone.changed, r.ok], [true, true, false]);
  assert.ok([...bank.inv.values()].filter((x) => x.reference === orderNum).every((x) => x.status === 'expired'));
  assert.equal(await listed(orderNum), undefined);
});

test('пізні гроші за прибраною купівлею: одна 🚨 з покупцем, повторюється до Telegram', async () => {
  await news();
  const { orderNum, id } = await unpaid();
  assert.equal((await forget(orderNum)).ok, true);
  bank.inv.get(id).status = 'success';
  tg.down = true;
  assert.equal(await hook(id), 200);
  await news();
  tg.down = false;
  await new Promise((r) => setTimeout(r, 1200));
  await admin('pay-map');
  const mine = async () => (await news()).filter((m) => m.includes(orderNum));
  const said = [await until(orderNum), ...(await mine())];
  assert.equal(await hook(id), 200);
  await admin('pay-map');
  said.push(...(await mine()));
  assert.equal(said.length, 1, said.join('\n---\n'));
  for (const part of ['🚨', 'ОПЛАЧЕНО 1 180 грн', '№' + orderNum, id, 'Коду немає', BUYER.name, BUYER.phone]) assert.ok(said[0].includes(part), said[0]);
  assert.equal(await listed(orderNum), undefined);
  // повернули в кабінеті банку — теж чути
  refund(id, 1180);
  assert.equal(await hook(id), 200);
  assert.ok((await until(orderNum)).includes('ПОВЕРНЕНО'));
  await news();
});

test('список і pay-map', async () => {
  const c = await born();
  const o = num('R');
  await covered(o, [T(700)], c.code);
  const m = await admin('pay-map');
  assert.deepEqual(m.gifts.certs[c.orderNum], {
    code: c.code, nominal: 1000, left: 300, state: 'active', kind: 'print', toName: 'Олена', note: '', who: 'other', via: '', at: '',
    buyer: { name: BUYER.name, phone: BUYER.phone }, receiver: { name: 'Леся Українка', phone: '+380501112233' },
    delivery: BUY.delivery, email: BUYER.email, comment: BUY.comment, paid: m.gifts.certs[c.orderNum].paid,
    mail: '', given: 0, kept: 0
  });
  assert.ok(m.gifts.certs[c.orderNum].paid > 0);
  assert.deepEqual(m.gifts.spends[o], { code: c.code, off: 700, returned: 0, due: 0, state: 'spent', tail: '971112233', gone: '' });
  assert.ok(m.map[c.orderNum].paid === 1180);
  const l = await admin('gift-list');
  const row = l.certs.find((x) => x.orderNum === c.orderNum);
  assert.deepEqual([row.left, row.held, row.info.buyer.name, row.spends[0].orderNum, typeof row.paid], [300, 0, BUYER.name, o, 'number']);
  assert.ok(l.totals.count > 1);
  assert.equal(l.totals.sold, l.totals.spent + l.totals.held + l.totals.left + l.totals.frozen);
  assert.deepEqual(await admin('gift-list', { orderNum: c.orderNum }), { http: 200, ok: true, cert: row, spend: null });
  assert.equal((await admin('gift-list', { orderNum: o })).spend.amount, 700);
  assert.equal((await ask('gift-list', { orderNum: o })).http, 403);
  bank.down['/statement'] = true;
  const mute = await admin('pay-map');
  bank.down = {};
  assert.deepEqual([mute.ok, !!mute.error, mute.gifts.spends[o].state], [false, true, 'spent'], 'банк мовчить, а реєстр каже');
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

test('лист і Telegram про купівлю: контакт і суми з реєстру', async () => {
  const orderNum = num('G');
  await ask('gift-create', { ...BUY, orderNum, kind: 'online', via: 'email', at: 'o@x.ua', receiver: null, comment: 'з бантом\nНомінал: 20 000 грн' });
  // браузер бреше про все
  const lie = {
    orderNum, items: [{ name: 'Подарунковий сертифікат', qty: 1, sum: '9 грн' }], total: '9 грн',
    to: 'zlodii@evil.example', name: 'Злодій', phone: '+380000000000',
    giftBuy: { nominal: '9 грн', kind: 'print', toName: 'Злодій', who: 'other', to: 'сплачено, код RG-4K7PM-9QXTD', shipNote: 'x' }
  };
  mails.length = 0;
  await ask('order', lie);
  const [m] = await news();
  assert.match(m, new RegExp('^🎁 НОВИЙ СЕРТИФІКАТ №' + orderNum + '\\n⏳ Не оплачено'));
  assert.match(m, /💻 Електронний → надіслати на пошту o@x\.ua/);
  assert.match(m, /Номінал: 1 000 грн[\s\S]*Разом: 1 050 грн/);
  assert.match(m, /💬 Коментар покупця: «з бантом Номінал: 20 000 грн»/);
  assert.ok(!m.includes('Доставка:') && !m.includes('Злодій') && !m.includes('zlodii'), m);
  assert.deepEqual([mails.length, [mails[0].to].flat()], [1, [BUYER.email]]);
  assert.match(mails[0].html, /Щойно оплата пройде/);
  assert.ok(!/звʼяжеться з вами для підтвердження|Злодій|RG-4K7PM/.test(mails[0].html));

  // такої купівлі немає — немає й листа
  await ask('order', { ...lie, orderNum: num('G') });
  assert.match((await news())[0], /^⚠️ Сертифікат НЕ підтверджено — не відправляйте/);
  assert.equal(mails.length, 1);

  // реєстр мовчить — лист іде, але без сум і без слів браузера
  await ledger('__fail', { n: 9 });
  await ask('order', { ...lie, to: BUYER.email });
  await ledger('__fail', { n: 0 });
  assert.match((await news())[0], /^⚠️ Сертифікат не звірено/);
  assert.equal(mails.length, 2);
  assert.match(mails[1].html, /Подарунковий сертифікат/);
  assert.ok(!/ грн|RG-/.test(mails[1].html));
});

test('лист і Telegram про замовлення: сертифікат підтверджує реєстр', async () => {
  const c = await born();
  const o = num('R');
  const r = await order(o, [T(700), T(500)], c.code, { shipping: 90 });
  assert.equal(r.amount, 290);
  const base = {
    orderNum: o, items: [{ name: 'Лофери', qty: 1, sum: '1 200 грн' }], total: '1 290 грн', to: BUYER.email, name: 'Тарас',
    phone: BUYER.phone, delivery: 'Київ', gift: { code: c.code, off: '1 000 грн', due: '290 грн', left: '' }
  };
  mails.length = 0;
  await ask('order', base);
  const [good] = await news();
  assert.match(good, /^🛍 НОВЕ ЗАМОВЛЕННЯ/);
  assert.ok(good.includes(`🎁 Сертифікат ${c.code}: −1 000 грн\n💰 До сплати: 290 грн`), good);
  assert.match(mails[0].html, /Сертифікат[\s\S]*−1 000 грн[\s\S]*Доплата карткою онлайн[\s\S]*290 грн/);
  assert.ok(!mails[0].html.includes('лишиться') && !mails[0].html.includes('RG-'), 'коду в листі немає');

  // вигаданий код, інша доплата, чужий телефон, більша сума
  for (const over of [
    { orderNum: num('R'), gift: { code: 'RG-4K7PM-9QXTD', off: '5 000 грн', due: '0 грн', left: '' } },
    { gift: { ...base.gift, due: '0 грн' } }, { phone: '+380630000000' }, { total: '9 290 грн' }
  ]) {
    await ask('order', { ...base, ...over });
    const [m] = await news();
    assert.match(m, /^⚠️ Сертифікат НЕ підтверджено — не відправляйте\n/);
    assert.ok(!m.includes('🎁 Сертифікат') && !m.includes('До сплати'), m);
  }
  await ledger('__fail', { n: 9 });
  await ask('order', base);
  await ledger('__fail', { n: 0 });
  assert.match((await news())[0], /^⚠️ Сертифікат не звірено: реєстр не відповів/);
  // звичайне замовлення — як завжди, і переноси в полях нічого не домалюють
  await ask('order', { ...base, orderNum: 'R-3', gift: undefined, name: 'Т\n💳 ОПЛАЧЕНО', comment: 'а\n\u2028🎁 Сертифікат' });
  const [m] = await news();
  assert.match(m, /^🛍 НОВЕ ЗАМОВЛЕННЯ №R-3/);
  assert.ok(!/[\n\u2028](💳|🎁)/.test(m), m);
});

/* ---------- Друге коло вичитки ---------- */

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const certOf = async (orderNum) => (await ledger('order', { orderNum })).cert;

test('повернення за сертифікат: закрито ДО банку, відмова відкриває', async () => {
  const c = await born();
  let during;
  bank.onCancel = async () => { during = await order(num('R'), [T(500)], c.code); return bad('банк відмовив'); };
  let r = await admin('pay-refund', { invoiceId: c.invoiceId, orderNum: c.orderNum });
  assert.equal(during.reason, 'blocked', 'поки банк думає, платити кодом не можна');
  assert.deepEqual([r.ok, r.error, r.gift], [false, 'банк відмовив', { state: 'active', note: '' }]);
  // відмова зі словом failure — теж відмова
  bank.onCancel = (x, amount) => { x.cancelList.push({ amount, status: 'failure' }); return json({ status: 'failure' }); };
  r = await admin('pay-refund', { invoiceId: c.invoiceId, orderNum: c.orderNum });
  assert.deepEqual([r.ok, r.status, r.gift.state], [false, 'failure', 'active']);
  bank.onCancel = null;
  await admin('pay-map');
  assert.equal((await certOf(c.orderNum)).state, 'active');
  assert.deepEqual(await news(), []);

  // реєстр мовчить — грошей не рушимо
  await ledger('__fail', { n: 1, only: 'refund' });
  r = await admin('pay-refund', { invoiceId: c.invoiceId, orderNum: c.orderNum });
  assert.deepEqual([r.ok, done(bank.inv.get(c.invoiceId).cancelList)], [false, 0]);
  assert.match(r.error, /^Кошти не повернуто/);
});

test('повернення processing: закрито, про пізню відмову кажемо, самі не відкриваємо', async () => {
  const c = await born();
  let item;
  bank.onCancel = (x, amount) => { x.cancelList.push(item = { amount, status: 'processing' }); return json({ status: 'processing' }); };
  const r = await admin('pay-refund', { invoiceId: c.invoiceId, orderNum: c.orderNum });
  bank.onCancel = null;
  assert.deepEqual([r.ok, r.status, r.gift], [true, 'processing', { state: 'blocked', note: 'Повернення ще йде' }]);
  const more = await admin('pay-refund', { invoiceId: c.invoiceId, orderNum: c.orderNum });
  assert.deepEqual([more.ok, more.error], [false, 'Повернення всієї суми вже йде: 1180 грн банк обробляє.']);
  await admin('pay-map');
  assert.deepEqual(await news(), []);
  // відмови у виписці не видно: pay-map мусить спитати про сам рахунок
  item.status = 'failure';
  await admin('pay-map');
  const m = await news();
  assert.equal(m.length, 1, m.join('\n---\n'));
  assert.match(m[0], /^⚠️ Банк ВІДХИЛИВ повернення/);
  const cert = await certOf(c.orderNum);
  assert.deepEqual([cert.state, cert.got], ['blocked', 1180]);
  assert.match(cert.note, /Банк відхилив/);
  const from = bank.asked.length;
  await admin('pay-map');
  assert.ok(!bank.asked.slice(from).includes(c.invoiceId), 'відповідь є — далі не питаємо');
});

test('відповідь на повернення загубилась: код закрито, 🚨, ok:false; виписка доводить до кінця', async () => {
  const c = await born();
  bank.onCancel = (x, amount) => { refund(x.invoiceId, amount / 100); return json({}, 502); };
  bank.inv.get(c.invoiceId).lag = true;
  const r = await admin('pay-refund', { invoiceId: c.invoiceId, orderNum: c.orderNum });
  bank.onCancel = null;
  assert.deepEqual([r.ok, r.gift.state], [false, 'blocked']);
  assert.match(r.error, /перш ніж повторювати/);
  assert.match((await news())[0], /^🚨 ПОВЕРНЕННЯ 1 180 грн: банк не відповів/);
  await admin('pay-map');
  await news();
  assert.deepEqual([(await certOf(c.orderNum)).got, (await certOf(c.orderNum)).state], [0, 'blocked']);
});

test('повернення без виписки: стара оплата, 40 днів, банк моргнув', async () => {
  for (const down of ['/invoice/status', '']) {
    const c = await born();
    bank.inv.get(c.invoiceId).hidden = true;
    if (down) bank.down[down] = true;
    const r = await admin('pay-refund', { invoiceId: c.invoiceId, orderNum: c.orderNum, amount: 1000 });
    bank.down = {};
    assert.deepEqual([r.ok, r.gift.state], [true, 'blocked'], down);
    assert.equal((await certOf(c.orderNum)).got, 180);
  }
  // номера не назвав ніхто — мовчати не можна
  const c = await born();
  bank.inv.get(c.invoiceId).hidden = true;
  bank.down['/invoice/status'] = true;
  await admin('pay-refund', { invoiceId: c.invoiceId });
  bank.down = {};
  assert.match((await news())[0], /^🚨 ПОВЕРНЕННЯ за рахунком/);
});

test('повернули зайву оплату — сертифікат живий', async () => {
  const c = await born();
  bank.inv.set('two' + seq, { invoiceId: 'two' + seq, status: 'success', amount: 118000, reference: c.orderNum, cancelList: [] });
  const two = 'two' + seq;
  await hook(two);
  assert.match((await news())[0], /уже був оплачений/);
  bank.inv.get(c.invoiceId).hidden = true;
  bank.down['/statement'] = true;
  const r = await admin('pay-refund', { invoiceId: two, orderNum: c.orderNum });
  bank.down = {};
  assert.deepEqual([r.ok, r.gift.state, (await certOf(c.orderNum)).got], [true, 'active', 1180]);
});

test('виписка відстає після повернення — жодного «ОПЛАЧЕНО»', async () => {
  const c = await born();
  const o = num('R');
  const a = await order(o, [T(1000), T(700)], c.code);
  pay(a.invoiceId);
  await hook(a.invoiceId);
  await news();
  for (const inv of [a.invoiceId, c.invoiceId]) bank.inv.get(inv).lag = true;
  await admin('pay-refund', { invoiceId: a.invoiceId, orderNum: o });
  await admin('pay-refund', { invoiceId: c.invoiceId, orderNum: c.orderNum });
  await admin('pay-map');
  const p = await ask('pay-paid', { orderNum: o });
  assert.deepEqual([p.paid, p.refunded], [false, true]);
  assert.equal((await ask('pay-paid', { orderNum: c.orderNum })).paid, false);
  assert.deepEqual((await news()).filter((x) => x.includes('ОПЛАЧЕНО')), []);
  assert.equal((await certOf(c.orderNum)).got, 0);
});

test('повернення показала лише виписка, а потім прийшов старий «success»', async () => {
  for (const mute of [false, true]) {
    const orderNum = num('G');
    const r = await ask('gift-create', { ...BUY, orderNum });
    pay(r.invoiceId);
    const old = face(bank.inv.get(r.invoiceId));
    refund(r.invoiceId, 1180);
    await admin('pay-map');
    if (mute) bank.down['/invoice/status'] = true;
    else bank.inv.get(r.invoiceId).says = { ...old, cancelList: undefined };
    await hook(r.invoiceId, { ...old, cancelList: undefined });
    bank.down = {};
    const cert = await certOf(orderNum);
    assert.deepEqual([cert.code, cert.got], ['', 0]);
    await news();
  }
});

test('повернення не обриваємо за часом: гроші не йдуть двічі', async () => {
  const slow = start({}, true, swap(workerSrc, 'init, ms = 10_000)', 'init, ms = 250)'));
  try {
    const o = 'R-261224-771';
    const a = await ask('pay-create', { orderNum: o, items: [T(700)] }, slow);
    pay(a.invoiceId);
    bank.onCancel = async (x, amount) => { await wait(700); refund(x.invoiceId, amount / 100); return json({ status: 'success' }); };
    const r = await admin('pay-refund', { invoiceId: a.invoiceId, orderNum: o, amount: 80 }, slow);
    bank.onCancel = null;
    assert.deepEqual([r.ok, done(bank.inv.get(a.invoiceId).cancelList)], [true, 8000]);
  } finally { await slow.dispose(); }
});

test('constructor і __proto__ у номері виписки не ламають', async () => {
  for (const reference of ['constructor', '__proto__', 'toString']) {
    for (const n of [1, 2]) bank.inv.set(reference + n, { invoiceId: reference + n, status: 'success', amount: 100, reference, cancelList: [] });
  }
  const orderNum = num('G');
  const r = await ask('gift-create', { ...BUY, orderNum });
  pay(r.invoiceId);
  const map = await admin('pay-map');
  assert.deepEqual([map.ok, map.map[orderNum].paid], [true, 1180]);
  const twice = await admin('pay-doubles');
  assert.deepEqual([twice.ok, twice.doubles.constructor.length], [true, 2]);
  assert.equal((await certOf(orderNum)).state, 'active');
  for (const k of [...bank.inv.keys()]) if (/^(constructor|__proto__|toString)/.test(k)) bank.inv.delete(k);
  await news();
});

const from = (address, body, on = mf) => on.dispatchFetch('https://w.test/', {
  method: 'POST', headers: { 'CF-Connecting-IP': address }, body: JSON.stringify(body)
}).then(async (r) => ({ http: r.status, ...(await r.json()) }));

test('чужі номери не перебрати, а свої кабінет питає скільки треба', async () => {
  const c = await born();
  for (const type of ['pay-paid', 'pay-create']) {
    const address = type === 'pay-paid' ? '8.8.8.1' : '2001:db8:1:1::1';
    for (let i = 0; i < 20; i++) await from(address, { type, orderNum: num('G') });
    // у IPv6 одна людина має цілу мережу
    const r = await from(type === 'pay-paid' ? address : '2001:db8:1:1:ffff::9', { type, orderNum: c.orderNum });
    assert.equal(r.http, 429, type);
    assert.notEqual((await from('8.8.8.3', { type, orderNum: c.orderNum })).http, 429);
  }
  const o = num('R');
  await covered(o, [T(500)], c.code);
  for (let i = 0; i < 30; i++) {
    assert.equal((await from('8.8.8.2', { type: 'pay-paid', orderNum: i % 2 ? o : c.orderNum })).paid, true);
  }
  for (let i = 0; i < 30; i++) assert.equal((await from('8.8.8.2', { type: 'pay-paid', orderNum: 'R-261224-' + (100 + i) })).ok, true);
  await news();
});

test('перебір номерів: скільки ізолятів, стільки не дізнаєшся', async () => {
  const c = await born();
  const at = Number(c.orderNum.slice(-5));
  // «ізоляти»: пʼять воркерів зі своєю памʼяттю й один реєстр на всіх
  const src = swap(workerSrc, 'function tooMany(kind, request, top = 20) {', 'function tooMany(kind, request, top = 20) {\n  if (kind === "num") return false;');
  const wide = start({}, true, src);
  try {
    const mine = 'G-261224-' + at;
    const other = await wide.getDurableObjectNamespace('GIFTS');
    const reg = (op, data) => other.get(other.idFromName('main')).fetch('https://gifts/', { method: 'POST', body: JSON.stringify({ op, ...data }) });
    await reg('create', { ...BUY, orderNum: mine });
    const from = async (address, orderNum) => {
      const res = await wide.dispatchFetch('https://w.test/', {
        method: 'POST', body: JSON.stringify({ type: 'pay-paid', orderNum }), headers: { 'CF-Connecting-IP': address }
      });
      await res.text();
      return res.status;
    };
    const seen = { 200: 0, 429: 0 };
    for (let i = 0; i < 800; i += 40) {
      const part = await Promise.all(Array.from({ length: 40 }, (_, k) => from('8.8.7.1', 'G-261224-' + (20000 + i + k))));
      for (const s of part) seen[s]++;
    }
    assert.deepEqual(seen, { 200: 20, 429: 780 });
    assert.equal(await from('8.8.7.1', mine), 429, 'і справжнього номера вже не видно');
    for (let i = 0; i < 30; i++) assert.equal(await from('8.8.7.2', mine), 200, 'свій номер — скільки треба');
  } finally { await wide.dispose(); }
});

test('купа хибних gift-create звичайних оплат не замикає', async () => {
  const few = start({}, true, swap(workerSrc, 'const PER_MINUTE = 9999;', 'const PER_MINUTE = 5;'));
  try {
    const got = [];
    for (let i = 0; i < 8; i++) got.push((await ask('gift-create', { ...BUY, orderNum: num('G') }, few)).ok);
    assert.deepEqual(got, [true, true, true, true, true, false, false, false]);
    const a = await ask('pay-create', { orderNum: 'R-261224-772', items: [T(700)] }, few);
    assert.equal(a.ok, true, a.error);
    // рядків — рівно стільки, скільки рахунків
    assert.equal((await admin('gift-list', {}, few)).certs.length, 5);
  } finally { await few.dispose(); }
});

test('оплата купівлі за номером: той самий рахунок, доки живий', async () => {
  const orderNum = num('G');
  const a = await ask('gift-create', { ...BUY, orderNum });
  for (let i = 0; i < 8; i++) {
    const b = await ask('pay-create', { orderNum });
    assert.deepEqual([b.ok, b.pageUrl, b.amount], [true, a.pageUrl, 1180]);
  }
  bank.inv.get(a.invoiceId).status = 'expired';
  const c = await ask('pay-create', { orderNum });
  assert.ok(c.ok && c.invoiceId !== a.invoiceId);
  // посилання з адмінки — навпаки: нове, а старе гасне
  const d = await admin('pay-link', { orderNum, to: BUYER.email });
  assert.deepEqual([d.ok, bank.inv.get(c.invoiceId).status, bank.inv.get(d.invoiceId).status], [true, 'expired', 'created']);
});

test('номер замовлення: що пускаємо', async () => {
  const c = await born();
  for (const o of ['R-261224-1\nСплачено 9 грн', 'R 1', 'Ж-1']) {
    assert.equal((await order(o, [T(1)])).ok, false, o);
  }
  assert.equal((await order('R-261224-123', [T(500)], c.code)).reason, 'num', 'сертифікат — лише на довгому номері');
  // менеджер списав руками за коротким: кабінет сам передає код далі
  const o = 'R-261224-124';
  await admin('gift-set', { op: 'apply', orderNum: o, code: c.code, want: 1000, total: 1500, card: 0 });
  const r = await order(o, [T(1000), T(500)], c.code);
  assert.deepEqual([r.ok, r.amount], [true, 500]);
  assert.equal((await admin('pay-link', { orderNum: 'M 7/12', items: [T(500)], to: BUYER.email })).ok, true, 'ручні номери бувають різні');
});

test('звичайний номер із восьми цифр: для воркера такий самий, як давній із трьох', async () => {
  const c = await born();
  for (const [i, o] of ['R-261224-48219307', 'R-261224-131'].entries()) {
    assert.equal((await order(o, [T(700)], c.code)).reason, 'num', o + ': код із кошика — лише на пʼяти цифрах');
    // реєстр мовчить, а звичайна оплата йде
    await ledger('__fail', { n: 99 });
    const a = await order(o, [T(700)]);
    const seen = await ask('pay-paid', { orderNum: o });
    await ledger('__fail', { n: 0 });
    assert.deepEqual([a.ok, a.amount, seen.ok, seen.paid], [true, 700, true, false], o);
    pay(a.invoiceId);
    assert.equal(await hook(a.invoiceId), 200);
    assert.equal((await order(o, [T(700)])).paidAlready, true, o + ': другого рахунку немає');
    assert.deepEqual([(await ask('pay-paid', { orderNum: o })).amount, (await admin('pay-map')).map[o].paid], [700, 700]);
    const back = await admin('pay-refund', { invoiceId: a.invoiceId, orderNum: o });
    assert.deepEqual([back.ok, (await ask('pay-paid', { orderNum: o })).refunded], [true, true], o);
    // менеджер списує сертифікат і за таким номером
    const hand = o.slice(0, -1) + '9';
    const set = await admin('gift-set', { op: 'apply', orderNum: hand, code: c.code, want: 300, total: 1000, card: 0 });
    assert.equal(set.ok, true, set.error);
    assert.deepEqual([(await order(hand, [T(1000)], c.code)).amount, await leftOf(c.code)], [700, 700 - i * 300], hand);
  }
  await news();
});

test('чужий дешевий запит рахунку не гасить', async () => {
  const c = await born();
  const o = num('R');
  const a = await order(o, [T(1000), T(700)], c.code);
  assert.equal((await order(o, [], c.code)).ok, false, 'кошика немає — і гасити нема за що');
  assert.equal(bank.inv.get(a.invoiceId).status, 'created');
  assert.equal((await order(num('R'), [T(500)], 'RG-22222-22222', { previousInvoiceId: a.invoiceId })).reason, 'missing');
  assert.equal(bank.inv.get(a.invoiceId).status, 'created', 'код хибний — теж');
});

test('реєстр мовчить: за номером із сертифікатом рахунку не даємо', async () => {
  const c = await born();
  const o = num('R');
  await order(o, [T(700)], c.code);
  await ledger('__fail', { n: 99 });
  for (const r of [await order(o, [T(700)]), await admin('pay-link', { orderNum: o, items: [T(700)], to: BUYER.email })]) {
    assert.deepEqual([r.ok, r.giftError, r.reason, r.error], [false, true, 'off', 'Спробуйте за кілька хвилин']);
  }
  assert.equal((await ask('pay-paid', { orderNum: o })).ok, false, '«не знаю» — це не «не оплачено»');
  // а хто заплатив карткою, чує саме це
  bank.inv.set('card' + seq, { invoiceId: 'card' + seq, status: 'success', amount: 70000, reference: 'R-261224-55555', cancelList: [] });
  assert.equal((await order('R-261224-55555', [T(700)])).paidAlready, true);
  assert.equal((await ask('pay-paid', { orderNum: 'R-261224-55555' })).paid, true);
  await ledger('__fail', { n: 0 });
  await news();
});

test('реєстр завис: вебхук звичайної оплати відповідає одразу, новина доходить', async () => {
  const a = await order('R-261224-773', [T(700)]);
  pay(a.invoiceId);
  await ledger('__fail', { n: 99, ms: 1200 });
  const t0 = Date.now();
  assert.equal(await hook(a.invoiceId), 200);
  assert.ok(Date.now() - t0 < 900, 'чекали ' + (Date.now() - t0));
  for (let i = 0; i < 100 && !tg.sent.length; i++) await wait(50);
  assert.match((await news())[0], /^💳 ОПЛАЧЕНО 700 грн/);
  await ledger('__fail', { n: 0 });
});

test('звичайне замовлення: старий рахунок, про який банк мовчить або який щойно оплатили', async () => {
  const o = 'R-261224-774';
  const a = await order(o, [T(700)]);
  bank.down['/invoice/status'] = true;
  const mute = await order(o, [T(700)], '', { previousInvoiceId: a.invoiceId });
  bank.down = {};
  assert.equal(mute.ok, false);
  assert.match(mute.error, /Банк не відповів/);
  // оплатили між «який стан» і «видалити»
  bank.onRemove = (x) => { x.status = 'success'; x.hidden = true; };
  assert.equal((await order(o, [T(700)], '', { previousInvoiceId: a.invoiceId })).paidAlready, true);
  assert.equal([...bank.inv.values()].filter((x) => x.reference === o).length, 1, 'другого рахунку не було');
});

test('без коду, а поки робили рахунок, за номером уже списали', async () => {
  const c = await born();
  const o = num('R');
  // перша вкладка з кодом дійшла до реєстру, коли друга вже просить банк
  bank.onCreate = () => ledger('hold', { orderNum: o, code: c.code, want: 700, shipping: 0 });
  let r = await order(o, [T(700)]);
  assert.equal(r.ok, false);
  assert.deepEqual([...bank.inv.values()].filter((x) => x.reference === o).map((x) => x.status), ['expired']);
  await take(o, c.code);
  assert.equal((await order(o, [T(700)])).paidAlready, true);
  // короткий номер і списання руками — так само
  const e = await born();
  bank.onCreate = () => ledger('apply', { orderNum: 'R-261224-125', code: e.code, want: 700, total: 700 });
  assert.equal((await order('R-261224-125', [T(700)])).ok, false);
  await news();
});

test('списане після читання замовлення не звільнити', async () => {
  const c = await born();
  const o = num('R');
  const a = await order(o, [T(1000), T(700)], c.code);
  // оплата прийшла, поки ми гасили рахунок
  bank.onRemove = (x) => { x.status = 'success'; };
  const r = await order(o, [T(1000), T(700)], '', { previousInvoiceId: a.invoiceId });
  assert.equal(r.paidAlready, true);
  await hook(a.invoiceId);
  assert.deepEqual([(await spendOf(o)).state, await leftOf(c.code)], ['spent', 0]);
  await news();
});

test('списання руками: рахунок гасне, доставка в доплаті, сплачене карткою не губиться', async () => {
  const c = await born(2000);
  const set = (over) => admin('gift-set', { op: 'apply', code: c.code, ...over });
  // відкрита сторінка оплати на повну ціну
  const a = await order('R-261224-126', [T(700)], '', { shipping: 90 });
  let r = await set({ orderNum: 'R-261224-126', want: 700, total: 790, card: 0, previousInvoiceId: a.invoiceId });
  assert.deepEqual([r.ok, r.spend.amount, r.spend.due, bank.inv.get(a.invoiceId).status], [true, 700, 90, 'expired']);
  assert.equal((await ask('pay-paid', { orderNum: 'R-261224-126' })).paid, false, 'доставку ще винні');
  const link = await admin('pay-link', { orderNum: 'R-261224-126', items: [T(700)], shipping: 90, to: BUYER.email });
  assert.equal(link.amount, 90);

  // банк бере гроші або мовчить — списання немає
  const b = await order('R-261224-127', [T(700)]);
  for (const status of ['processing', 'hold', 'success']) {
    bank.inv.get(b.invoiceId).status = status;
    r = await set({ orderNum: 'R-261224-127', want: 700, total: 700, card: 0, previousInvoiceId: b.invoiceId });
    assert.equal(r.ok, false, status);
  }
  assert.match(r.error, /щойно оплатили карткою — оновіть/);
  bank.down['/invoice/status'] = true;
  assert.equal((await set({ orderNum: 'R-261224-127', want: 700, total: 700, card: 0, previousInvoiceId: b.invoiceId })).ok, false);
  bank.down = {};
  assert.equal(await spendOf('R-261224-127'), undefined);

  // оплачене замовлення, менеджер додав товар на 500 і бере решту з коду
  const o = 'R-261224-128';
  const d = await order(o, [T(1000)]);
  pay(d.invoiceId);
  await hook(d.invoiceId);
  await news();
  r = await set({ orderNum: o, want: 500, total: 1500, card: 1000, previousInvoiceId: d.invoiceId });
  assert.deepEqual([r.ok, r.spend.amount, r.spend.due, r.spend.got], [true, 500, 1000, 1000]);
  assert.equal((await ask('pay-paid', { orderNum: o })).paid, true);
  await admin('pay-map');
  assert.deepEqual((await news()).filter((x) => x.includes(o)), [], 'про старі гроші вдруге не кажемо');
  // бракує навіть після списання — борг видно
  const e = await order('R-261224-129', [T(333)]);
  pay(e.invoiceId);
  r = await set({ orderNum: 'R-261224-129', want: 100, total: 1000, card: 333, previousInvoiceId: e.invoiceId });
  assert.deepEqual([r.spend.due, r.spend.got], [900, 333]);
  assert.equal((await ask('pay-paid', { orderNum: 'R-261224-129' })).paid, false);
  await news();
});

test('доплату повернули — її можна внести ще раз, хоч на коді вже нуль', async () => {
  const c = await born(1000);
  const o = num('R');
  const a = await order(o, [T(1000), T(700)], c.code);
  pay(a.invoiceId); await hook(a.invoiceId);
  await admin('pay-refund', { invoiceId: a.invoiceId, orderNum: o });
  const b = await order(o, [T(1000), T(700)], c.code, { previousInvoiceId: a.invoiceId });
  assert.deepEqual([b.ok, b.amount, b.gift && b.gift.off], [true, 700, 1000], b.error);
  await news();
  pay(b.invoiceId); await hook(a.invoiceId); // старий лист про повернення — уже після нової оплати
  await hook(b.invoiceId); await admin('pay-map');
  const m = await news();
  assert.equal(m.filter((t) => t.includes('ОПЛАЧЕНО 700')).length, 1, m.join('\n'));
  assert.equal((await spendOf(o)).state, 'spent');
});

test('списання у два кроки: без gift-take не зникає ні гривні', async () => {
  const c = await born();
  // закрили вкладку, почали спочатку — і так десять разів
  for (let i = 0; i < 10; i++) {
    const r = await order(num('R'), [T(1000)], c.code);
    assert.deepEqual([r.covered, r.gift.off, r.gift.left], [true, 1000, 0], r.error);
  }
  const { totals } = await admin('gift-list');
  assert.equal(totals.sold, totals.spent + totals.held + totals.left + totals.frozen);
  assert.equal((await ask('gift-check', { code: c.code })).left, 1000);
  assert.deepEqual(await news(), []);

  // з іншим телефоном — лише за дві хвилини (тут — 0,7 с)
  const last = 'R-261224-' + seq;
  const other = { phone: '+380630000001' };
  const o = num('R');
  const wait1 = await order(o, [T(1000)], c.code, other);
  assert.deepEqual([wait1.reason, wait1.left], ['empty', 1000]);
  assert.equal((await spendOf(last)).state, 'held');
  await wait(800);
  assert.equal((await order(o, [T(1000)], c.code, other)).covered, true);
  assert.equal((await spendOf(last)).state, 'back');

  // бронь першого забрали: повна відмова, а чужої не чіпаємо
  const lost = await take(last, c.code);
  assert.deepEqual([lost.ok, lost.reason, lost.left, !!lost.error], [false, 'empty', 1000, true]);
  assert.deepEqual([(await spendOf(o)).state, await news()], ['held', []]);

  // двоє натисків разом — одне списання й одна новина
  const two = await Promise.all([take(o, c.code), take(o, c.code), take(o, c.code)]);
  for (const r of two) assert.deepEqual([r.ok, r.gift], [true, { off: 1000, left: 0 }]);
  const said = await news();
  assert.equal(said.length, 1, said.join('\n'));
  assert.match(said[0], /^🎁 СПЛАЧЕНО СЕРТИФІКАТОМ 1 000 грн/);
  assert.equal((await order(o, [T(1000)], c.code, other)).paid, true, 'повтор каже «оплачено»');
  assert.equal((await ask('pay-paid', { orderNum: o })).paid, true);
});

test('gift-take: чужий, без коду, з доплатою, скасований, заблокований', async () => {
  const c = await born();
  const o = num('R');
  await order(o, [T(700)], c.code);
  for (const code of ['', undefined, null, 'RG-22222-22222', { a: 1 }]) assert.equal((await take(o, code)).reason, 'missing');
  assert.equal((await take(num('R'), c.code)).reason, 'missing');
  assert.equal((await take(c.orderNum, c.code)).reason, 'missing');
  // підкинуте поле адміна з публічного запиту не діє
  assert.equal((await ask('gift-take', { orderNum: o, admin: true })).reason, 'missing');
  await admin('gift-set', { op: 'block', orderNum: c.orderNum, note: 'x' });
  assert.deepEqual([(await take(o, c.code)).reason, (await spendOf(o)).state], ['blocked', 'held']);
  await admin('gift-set', { op: 'unblock', orderNum: c.orderNum });
  const due = num('R');
  const r = await order(due, [T(700)], c.code, { shipping: 90 });
  assert.equal(r.gift.off, 700, r.error); // той самий телефон — попередню бронь відпущено
  assert.deepEqual([(await take(due, c.code)).reason, (await admin('gift-set', { op: 'take', orderNum: due })).reason], ['due', 'due']);
  assert.equal((await take(o, c.code)).reason, 'empty');
  await admin('gift-set', { op: 'back', orderNum: due, returned: 0 });

  // менеджер — без коду й без новини
  const m = await admin('gift-set', { op: 'take', orderNum: o });
  assert.deepEqual([m.ok, m.spend.state, m.cert.left, await news()], [true, 'spent', 300, []]);
  assert.equal((await ask('gift-set', { op: 'take', orderNum: o })).http, 403);
  await admin('gift-set', { op: 'back', orderNum: o, returned: 0 });
  assert.equal((await take(o, c.code)).reason, 'back');
  await ledger('__fail', { n: 2, only: 'take' });
  assert.deepEqual([(await take(o, c.code)).reason], ['off']);
  await ledger('__fail', { n: 0 });

  // промахи лічимо, справжні номери — ні
  const from = async (address, body) => {
    const res = await mf.dispatchFetch('https://w.test/', {
      method: 'POST', body: JSON.stringify({ type: 'gift-take', ...body }), headers: { 'CF-Connecting-IP': address }
    });
    await res.text();
    return res.status;
  };
  for (let i = 0; i < 25; i++) assert.equal(await from('8.8.9.1', { orderNum: o, code: c.code }), 200);
  let last;
  for (let i = 0; i < 21; i++) last = await from('8.8.9.2', { orderNum: 'R-261224-' + (50000 + i), code: c.code });
  assert.equal(last, 429);
});

test('передумав і платить карткою: рахунок гасить лише той, хто щось знає', async () => {
  const cart = [T(1000), T(700)];
  // бронь відпущено, живий рахунок на повну ціну
  const back = async () => {
    const c = await born();
    const o = num('R');
    const a = await order(o, cart, c.code);
    const b = await order(o, cart, '', { previousInvoiceId: a.invoiceId });
    assert.equal(b.amount, 1700);
    return { c, o, id: b.invoiceId, status: () => bank.inv.get(b.invoiceId).status };
  };
  const thief = { phone: '+380509999999', to: 'x@example.com' };
  const spy = await born();
  const x = await back();
  const n = bank.n;
  for (const [items, gift, more] of [
    [[T(50)], '', thief], [cart, '', thief], [cart, '', { ...thief, phone: '' }], [cart, spy.code, thief],
    // телефон можна знати: під дрібницю чи інший сертифікат його замало
    [[T(700)], '', {}], [cart, spy.code, {}], [cart, '', { ...thief, previousInvoiceId: 'inv-чужий' }]
  ]) {
    const r = await order(x.o, items, gift, more);
    assert.deepEqual([r.ok, r.reason, x.status(), bank.n], [false, 'num', 'created', n], JSON.stringify([gift, more, r]));
  }
  // своя спроба, потім чужий номер у replaces
  const [a, b] = [num('R'), num('R')];
  await order(a, [T(50)], spy.code, thief);
  assert.equal((await order(x.o, [T(50)], '', { ...thief, ...was(a, spy.code) })).reason, 'num');
  assert.equal((await order(b, [T(50)], '', { ...thief, replaces: [{ orderNum: a, code: spy.code }, { orderNum: x.o }] })).ok, true);
  assert.deepEqual([x.status(), (await spendOf(x.o)).gone], ['created', '']);

  // свій: інший пристрій, та сама вкладка, код — і кошик може бути хоч який
  for (const [items, gift, more, off] of [
    [cart, '', {}, 0], [[T(1000)], '', {}, 0], [[T(50)], '', (y) => ({ ...thief, previousInvoiceId: y.id }), 0],
    [cart, (y) => y.c.code, thief, 1000], [[T(1000), T(50)], (y) => y.c.code, thief, 1000]
  ]) {
    const y = await back();
    const r = await order(y.o, items, gift && gift(y), typeof more === 'function' ? more(y) : more);
    assert.deepEqual([r.ok, r.gift ? r.gift.off : 0, y.status()], [true, off, 'expired'], r.error);
  }
  // рахунок уже мертвий — гасити нічого, і питати теж
  const y = await back();
  bank.inv.get(y.id).status = 'expired';
  assert.equal((await order(y.o, [T(50)], '')).ok, true);
  const z = await back();
  bank.inv.get(z.id).status = 'expired';
  assert.equal((await order(z.o, cart, '', thief)).ok, true);
  // а відкладене на сертифікаті мертвий рахунок стереже й далі
  const h = num('R');
  const held = await order(h, cart, (await born()).code);
  bank.inv.get(held.invoiceId).status = 'expired';
  assert.equal((await order(h, cart, '', thief)).reason, 'num');
  assert.equal((await spendOf(h)).state, 'held');
  // саме платять — чують про це; банк мовчить — не вгадуємо
  bank.inv.get(x.id).status = 'processing';
  assert.equal((await order(x.o, cart, '', thief)).status, 'processing');
  bank.inv.get(x.id).status = 'created';
  bank.down['/invoice/status'] = true;
  assert.equal((await order(x.o, cart, '', thief)).reason, 'off');
  bank.down = {};
  await news();
});

test('передумав і платить карткою: менша сума «повною ціною» не зветься', async () => {
  const c = await born();
  const o = num('R');
  const a = await order(o, [T(1000), T(700)], c.code);
  const b = await order(o, [T(500)], '', { previousInvoiceId: a.invoiceId });
  assert.equal(b.amount, 500);
  pay(b.invoiceId);
  await hook(b.invoiceId);
  const [m] = await news();
  assert.ok(m.startsWith('⚠️ 💳 ОПЛАЧЕНО 500 грн\n') && !m.includes('повну ціну'), m);
  assert.ok(m.endsWith('Заплатили карткою, із сертифіката ' + c.code + ' нічого не списано. Але з ним замовлення було на 1 700 грн: звірте суму, перш ніж відправляти'), m);
});

test('власник надіслав сертифікат сам: лише з ключем, повтор нічого не міняє', async () => {
  const c = await born();
  const set = { op: 'handed', orderNum: c.orderNum };
  assert.equal((await ask('gift-set', set)).http, 403);
  const r = await admin('gift-set', set);
  assert.deepEqual([r.ok, r.changed, r.cert.orderNum, r.cert.handed > 0, r.cert.given > 0], [true, true, c.orderNum, true, true]);
  assert.deepEqual(await admin('gift-set', set), { ...r, changed: false });
  assert.equal((await admin('gift-list')).certs.find((x) => x.code === c.code).handed, r.cert.handed);
  assert.equal((await admin('gift-list', { orderNum: c.orderNum })).cert.handed, r.cert.handed);
  const g = num('G');
  await ask('gift-create', { ...BUY, orderNum: g });
  for (const [orderNum, reason, error] of [[g, 'waiting', 'Цей сертифікат ще не оплачено'], [num('G'), 'missing', 'Такого сертифіката немає']]) {
    const bad = await admin('gift-set', { op: 'handed', orderNum });
    assert.deepEqual([bad.ok, bad.reason, bad.error], [false, reason, error]);
  }
  await ledger('__fail', { n: 9 });
  assert.equal((await admin('gift-set', set)).reason, 'off');
  await ledger('__fail', { n: 0 });
  await news();
});

test('листи адмінки: ключа немає зовсім — це стара вкладка', async () => {
  for (const type of ['ttn', 'promo']) {
    const old = await ask(type, {});
    assert.deepEqual([old.http, old.error], [403, 'Адмінку відкрито до оновлення сайту: перезавантажте сторінку й надішліть ще раз']);
    for (const key of ['', 'ні', null]) assert.deepEqual((await ask(type, { key })).error, 'Невірний ключ адміністратора (ADMIN_KEY)');
  }
});

test('сертифікат закривав усе, а людина платить карткою', async () => {
  const c = await born();
  const o = num('R');
  await order(o, [T(700)], c.code);
  assert.equal((await order(o, [T(700)], '', { phone: '+380630000001' })).reason, 'num', 'чужий номер');
  const r = await order(o, [T(700)]);
  assert.deepEqual([r.ok, r.amount], [true, 700], r.error);
  // стара вкладка вдруге не списує
  assert.equal((await take(o, c.code)).reason, 'due');
  pay(r.invoiceId); await hook(r.invoiceId);
  assert.equal(await leftOf(c.code), 1000);
  assert.deepEqual([(await news()).length, (await ask('pay-paid', { orderNum: o })).paid], [1, true]);
});

test('замовлення подорожчало після списання: посилання на різницю', async () => {
  const c = await born();
  const o = num('R');
  await covered(o, [T(700)], c.code);
  await news();
  const cart = { orderNum: o, items: [T(700), T(500)], shipping: 90, to: BUYER.email };
  const same = await admin('pay-link', cart);
  assert.deepEqual([same.paidAlready, same.ok], [true, false], 'без total — як досі');
  assert.equal((await ask('pay-create', { ...cart, total: 1290 })).paidAlready, true, 'без ключа теж');
  assert.equal((await admin('pay-link', { ...cart, total: 5000 })).ok, false, 'більше за кошик рахунку не буде');
  assert.equal((await spendOf(o)).due, 0);
  const a = await admin('pay-link', { ...cart, total: 1290 });
  assert.deepEqual([a.ok, a.amount], [true, 590], a.error);
  // ще одна річ, код названо: старий рахунок гасне
  const b = await admin('pay-link', { ...cart, items: [T(700), T(500), T(50)], total: 1340, gift: c.code });
  assert.deepEqual([b.ok, b.amount, bank.inv.get(a.invoiceId).status], [true, 640, 'expired'], b.error);
  assert.equal((await ask('pay-paid', { orderNum: o })).paid, false);
  pay(b.invoiceId); await hook(b.invoiceId);
  assert.equal((await ask('pay-paid', { orderNum: o })).paid, true);
  assert.match((await news())[0], /ОПЛАЧЕНО 640 грн/);
  assert.equal((await admin('pay-link', { ...cart, total: 9000 })).paidAlready, true, 'карткою вже платили');
  assert.equal(await leftOf(c.code), 300);
});

test('замовлення змінили після списання: рахунок на нову суму, вгору і вниз', async () => {
  const c = await born();
  const o = num('R');
  await covered(o, [T(1000)], c.code);
  await news();
  const link = (items, total) => admin('pay-link', { orderNum: o, items, shipping: 0, total, to: BUYER.email });
  const a = await link([T(1000), T(700)], 1700);
  assert.equal(a.amount, 700, a.error);
  // річ прибрали: рахунку вже не треба, старий гасне
  const b = await link([T(1000)], 1000);
  assert.deepEqual([b.paidAlready, b.amount, bank.inv.get(a.invoiceId).status], [true, 0, 'expired'], b.error);
  assert.equal((await ask('pay-paid', { orderNum: o })).paid, true);
  // доплатили, повернули, додали ще — різниця повна
  const d = await link([T(1000), T(700)], 1700);
  pay(d.invoiceId); await hook(d.invoiceId);
  assert.equal((await link([T(1000), T(700), T(500)], 2200)).paidAlready, true);
  assert.equal((await admin('pay-refund', { invoiceId: d.invoiceId, orderNum: o })).ok, true);
  const e = await link([T(1000), T(700), T(500)], 2200);
  assert.equal(e.amount, 1200, e.error);
  pay(e.invoiceId); await hook(e.invoiceId);
  assert.equal((await ask('pay-paid', { orderNum: o })).paid, true);
  assert.ok((await news()).every((x) => !x.includes('⚠️')));
});

test('gift-set price: адмінка каже нову суму, живий рахунок гасне', async () => {
  const c = await born();
  const o = num('R');
  const price = (total, shipping = 0, n = o) => admin('gift-set', { op: 'price', orderNum: n, total, shipping });
  assert.deepEqual(await price(500), { http: 200, ok: true, changed: false }, 'номера в реєстрі немає');
  await admin('gift-set', { op: 'apply', orderNum: o, code: c.code, want: 1000, total: 1700 });
  const cart = { orderNum: o, items: [T(1000), T(700)], shipping: 0, phone: BUYER.phone };
  const a = await admin('pay-link', { ...cart, total: 1700, to: BUYER.email });
  assert.equal(a.amount, 700, a.error);
  const r = await price(1290, 90);
  assert.deepEqual([r.ok, r.changed, r.spend.due, r.spend.amount, bank.inv.get(a.invoiceId).status], [true, true, 290, 1000, 'expired']);
  assert.equal((await price(1290, 90)).changed, false);
  // кабінет бере нову доплату
  const b = await ask('pay-create', { ...cart, items: [T(700), T(500)], shipping: 90, previousInvoiceIds: [a.invoiceId] });
  assert.equal(b.amount, 290, b.error);
  for (const [status, reason] of [['processing', 'paying'], ['success', 'paying']]) {
    bank.inv.get(b.invoiceId).status = status;
    const x = await price(2000);
    assert.deepEqual([x.ok, x.reason, (await spendOf(o)).due], [false, reason, 290]);
  }
  bank.inv.get(b.invoiceId).status = 'created';
  bank.down['/invoice/status'] = 500;
  assert.equal((await price(2000)).reason, 'bank');
  bank.down = {};
  for (const [total, shipping] of [['x', 0], [-1, 0], [100, 200], [10.5, 0]]) assert.equal((await price(total, shipping)).reason, 'amount');
  assert.deepEqual([(await price(700)).spend.due, (await price(700, 90)).spend.due], [0, 90], 'списаного досить на весь товар');
  await price(1700);
  const e = await ask('pay-create', cart);
  pay(e.invoiceId); await hook(e.invoiceId);
  assert.equal((await price(3000)).changed, false, 'карткою вже платили');
  assert.equal((await ask('gift-set', { op: 'price', orderNum: o, total: 1, shipping: 0, key: 'не той' })).reason, 'key');
  // бронь: наступний рахунок порахується сам
  const h = num('R');
  const f = await born();
  await order(h, [T(700), T(500)], f.code);
  assert.deepEqual([(await price(900, 0, h)).changed, (await spendOf(h)).state], [false, 'held']);
  await ledger('__fail', { n: 2, only: 'price' });
  assert.equal((await price(3000)).reason, 'off');
  await news();
});

test('ручне списання: рівно стільки або нічого', async () => {
  const c = await born();
  const idle = num('R');
  await order(idle, [T(700)], c.code);
  const less = await admin('gift-set', { op: 'apply', orderNum: 'M-61', code: c.code, want: 500, total: 500, card: 0 });
  assert.deepEqual([less.ok, less.reason, less.left, less.holder, !!less.error, less.others], [false, 'less', 300, idle, true, undefined]);
  assert.equal(await spendOf('M-61'), undefined);
  // відмова не лишає покупця без його рахунку
  const o = num('R');
  const live = await order(o, [T(1000), T(500)]);
  const no = await admin('gift-set', { op: 'apply', orderNum: o, code: c.code, want: 1500, total: 1500, card: 0, previousInvoiceId: live.invoiceId });
  assert.deepEqual([no.reason, bank.inv.get(live.invoiceId).status], ['less', 'created']);
  await wait(800); // покинуте звільняємо самі
  const r = await admin('gift-set', { op: 'apply', orderNum: 'M-61', code: c.code, want: 500, total: 500, card: 0 });
  assert.deepEqual([r.ok, r.spend.amount, (await spendOf(idle)).state], [true, 500, 'back'], r.error);
  assert.equal((await admin('gift-set', { op: 'apply', orderNum: 'M-62', code: c.code, want: 501, total: 501, card: 0 })).left, 500);
});

test('купівлю змінили після рахунку: старий гасне, сплачений — ні', async () => {
  const a = num('G');
  const first = await ask('gift-create', { ...BUY, orderNum: a });
  const again = (over) => ask('gift-create', { ...BUY, orderNum: num('G'), nominal: 2000, ...over });
  const st = () => bank.inv.get(first.invoiceId).status;
  // не збіглось — мовчки ігноруємо
  for (const replaces of [{ orderNum: a, invoiceId: 'inv1' }, { orderNum: num('G'), invoiceId: first.invoiceId }, 'x', { orderNum: a }]) {
    assert.equal((await again({ replaces })).ok, true);
    assert.equal(st(), 'created');
  }
  const replaces = { orderNum: a, invoiceId: first.invoiceId };
  bank.down['/invoice/status'] = true;
  const mute = await again({ replaces });
  bank.down = {};
  assert.deepEqual([mute.ok, mute.reason, st()], [false, 'bank', 'created']);
  assert.equal((await again({ replaces, nominal: 1 })).reason, 'nominal');
  assert.equal(st(), 'created', 'хибна форма рахунку не гасить');
  const n = bank.n;
  bank.onRemove = (x) => { x.status = 'success'; };
  const paid = await again({ replaces });
  assert.deepEqual([paid.ok, paid.paidAlready, paid.orderNum, bank.n], [false, true, a, n]);
  await hook(first.invoiceId);
  assert.equal((await again({ replaces })).paidAlready, true, 'і коли код уже народився');
  await news();

  const b = await ask('gift-create', { ...BUY, orderNum: num('G') });
  const c = await again({ replaces: { orderNum: b.orderNum, invoiceId: b.invoiceId } });
  assert.deepEqual([c.ok, bank.inv.get(b.invoiceId).status], [true, 'expired']);
  assert.equal((await ledger('order', { orderNum: b.orderNum })).cert.state, 'waiting', 'рядка не чіпаємо');
});

test('доставка при отриманні в листі; Telegram — завжди українською', async () => {
  const c = await born();
  const o = num('R');
  await order(o, [T(1000), T(500)], c.code);
  mails.length = 0;
  const body = {
    to: BUYER.email, name: 'Taras', phone: BUYER.phone, orderNum: o, lang: 'en', items: [{ name: 'Товар', qty: 1, sum: 'UAH 1\u00a0500' }],
    total: 'UAH 1\u00a0500', subtotal: 'UAH 1\u00a0600', discount: 'UAH 100', shipLater: '≈94 грн',
    gift: { code: c.code, off: 'UAH 1\u00a0000', due: 'UAH 500', left: '' }
  };
  await ask('order', body);
  await ask('order', { ...body, lang: 'uk', shipLater: '≈1\u00a0094\u00a0грн' });
  await ask('order', { ...body, gift: undefined, orderNum: 'R-261224-990' });
  assert.match(mails[0].html, /Delivery \(≈UAH\s94\) is paid at the branch on pickup/);
  assert.match(mails[1].html, /Доставку \(≈1\s094\sгрн\) оплатите/);
  assert.ok(!mails[2].html.includes('≈94'), 'без сертифіката рядка немає');
  const m = await news();
  assert.equal(m.length, 3);
  assert.match(m[0], /— 1 500 грн[\s\S]*Товари: 1 600 грн[\s\S]*−100 грн[\s\S]*Разом: 1 500 грн[\s\S]*−1 000 грн[\s\S]*До сплати: 500 грн/);
  for (const t of m) assert.ok(!/UAH/.test(t), t);

  // купівля: числа й слова з реєстру — теж українською
  const g = num('G');
  await ask('gift-create', { ...BUY, orderNum: g, who: 'self', shipping: 0, lang: 'en' });
  mails.length = 0;
  const toBuyer = 'Kyiv, branch <5>' + 'z'.repeat(500);
  await ask('order', { ...body, orderNum: g, gift: undefined, giftBuy: { nominal: 'x', to: 'чуже', toBuyer } });
  assert.match(mails[0].html, /is paid at the branch/);
  assert.match(mails[0].html, /Kyiv, branch &lt;5&gt;/);
  assert.ok(!mails[0].html.includes('z'.repeat(300)));
  const [t] = await news();
  assert.ok(!t.includes('Kyiv') && !t.includes('чуже'), t);
  // номер угадали, а пошту й телефон — ні: своїх слів у наш лист не вписати
  await ask('order', { ...body, phone: '+380630000001', orderNum: g, gift: undefined, giftBuy: { toBuyer } });
  assert.ok(!mails[1].html.includes('Kyiv'));
  await news();
  assert.match(t, /1 000 грн/);
  assert.ok(!/UAH|Recipient|by email/.test(t), t);

  // замовлення записали, а списання ще не було
  const h = num('R');
  const e = await born();
  await order(h, [T(700)], e.code);
  await ask('order', { ...body, orderNum: h, total: 'UAH 700', gift: { code: e.code, off: '700', due: '0' } });
  assert.match((await news())[0], /^ℹ️ Із сертифіката ще не списано/);
});

test('повернути на сертифікат: рахунок на доплату і глухі кути', async () => {
  const c = await born(3000);
  const set = (over) => admin('gift-set', { op: 'back', ...over });
  // списано, доплати ще немає: повне повернення гасить її рахунок, часткове — ні
  await admin('gift-set', { op: 'apply', orderNum: 'M-21', code: c.code, want: 1000, total: 1500, card: 0 });
  const a = await admin('pay-link', { orderNum: 'M-21', items: [T(1000), T(500)], to: BUYER.email });
  assert.equal((await set({ orderNum: 'M-21', amount: 200, returned: 0 })).ok, true);
  assert.equal(bank.inv.get(a.invoiceId).status, 'created');
  const again = await set({ orderNum: 'M-21', amount: 200, returned: 0 });
  assert.deepEqual([again.ok, again.reason], [false, 'stale']);
  assert.equal((await set({ orderNum: 'M-21', returned: 200 })).cert.left, 3000);
  assert.equal(bank.inv.get(a.invoiceId).status, 'expired');

  // доплату внесли, частину повернули картці, замовлення скасовують
  const o = num('R');
  const b = await order(o, [T(1000), T(1000), T(1000), T(700)], c.code);
  pay(b.invoiceId);
  await hook(b.invoiceId);
  await admin('pay-refund', { invoiceId: b.invoiceId, orderNum: o, amount: 100 });
  assert.equal((await set({ orderNum: o, returned: 0 })).cert.left, 3000);

  // повернення випередило вебхук: бронь із частиною грошей
  const o2 = num('R');
  const d = await order(o2, [T(1000), T(1000), T(1000), T(700)], c.code);
  pay(d.invoiceId);
  refund(d.invoiceId, 100);
  await hook(d.invoiceId, { status: 'success' });
  assert.deepEqual((({ state, got }) => [state, got])(await spendOf(o2)), ['held', 600]);
  assert.equal((await set({ orderNum: o2, returned: 0 })).cert.left, 3000);
  await news();
});

test('Telegram лежав — новини про доплату, тривогу й повне покриття доходять', async () => {
  const c = await born();
  const o = num('R');
  const a = await order(o, [T(1000), T(700)], c.code);
  tg.down = true;
  const o2 = num('R');
  await covered(o2, [T(700)], c.code);              // забрав гроші броні
  bank.inv.get(a.invoiceId).status = 'success';     // а її рахунок таки оплатили
  await hook(a.invoiceId);
  await wait(300);
  tg.down = false;
  await wait(1100);
  await admin('pay-map');
  const m = await news();
  assert.deepEqual([m.filter((x) => x.startsWith('🚨')).length, m.filter((x) => x.includes('СПЛАЧЕНО СЕРТИФІКАТОМ') && x.includes(o2)).length], [1, 1], m.join('\n---\n'));
});

test('обидві відповіді на списання загубились — магазин однаково знає', async () => {
  const c = await born();
  const o = num('R');
  await order(o, [T(700)], c.code);
  await ledger('__fail', { n: 2, late: true, only: 'take' });
  assert.equal((await take(o, c.code)).reason, 'off');
  await wait(600);
  await admin('pay-map');
  assert.equal((await news()).filter((x) => x.includes('СПЛАЧЕНО СЕРТИФІКАТОМ 700 грн') && x.includes(o)).length, 1);
});

test('листи з адмінки — лише з ключем; великі тіла — лише розсилці', async () => {
  mails.length = 0;
  const body = { to: BUYER.email, code: 'XMAS', ttn: '204500' };
  for (const type of ['promo', 'ttn']) {
    assert.equal((await ask(type, body)).http, 403);
    assert.equal((await admin(type, body)).ok, true);
  }
  assert.equal(mails.length, 2);
  const text = 'ї'.repeat(70_000);
  assert.equal((await ask('gift-check', { code: text })).http, 413);
  assert.equal((await admin('gift-list', { text })).http, 413);
  assert.equal((await ask('mk-preview', { text })).http, 413);
  assert.notEqual((await admin('mk-preview', { subject: 'т', text })).http, 413);
  assert.equal((await ask('null')).http, 400);
});

test('gift-check: не частіше 20 на хвилину з однієї адреси', async () => {
  const one = () => mf.dispatchFetch('https://w.test/', {
    method: 'POST', body: JSON.stringify({ type: 'gift-check', code: 'RG-22222-22222' }), headers: { 'CF-Connecting-IP': '9.9.9.9' }
  }).then((r) => r.json());
  const all = [];
  for (let i = 0; i < 22; i++) all.push(await one());
  assert.deepEqual(all.map((r) => r.ok), [...Array(20).fill(true), false, false]);
});

test('у лист покупниці чужих слів не вписати', async () => {
  const g = num('G');
  await ask('gift-create', { ...BUY, orderNum: g, who: 'self', shipping: 0 });
  const say = async (shipLater, lang = 'uk') => {
    mails.length = 0;
    await ask('order', { orderNum: g, lang, items: [{ name: 'x', qty: 1 }], silent: true, shipLater });
    return (/<p[^>]*>((?:Доставку|Delivery)[^<]*)<\/p>/.exec(mails[0].html) || [])[1] || '';
  };
  for (const bad of ['картка 4441 1144 2222 3333', '4441 1144 2222 3333 грн', '≈94 грн за 1 год: reyter-pay.com/np', 'за 1 год: reyter-pay.com/np', '<b>≈94</b> грн', '≈94', { a: 1 }, true, '']) {
    assert.equal(await say(bad), '', String(bad));
  }
  assert.match(await say('≈94 грн'), /\(≈94\sгрн\)/);
  assert.match(await say('≈1\u00a0094\u00a0грн'), /\(≈1\s094\sгрн\)/);
  // англійський сайт шле суму по-своєму
  assert.match(await say('≈UAH 94', 'en'), /Delivery \(≈UAH\s94\) is paid/);
  // суми сайт не знав: слова тоді наші, мовою листа
  const words = ['за тарифом перевізника', 'at the carrier’s rate'];
  for (const w of words) {
    assert.equal(await say(w), 'Доставку оплатите у відділенні при отриманні — за тарифом перевізника');
    assert.equal(await say(w, 'en'), 'Delivery is paid at the branch on pickup, at the carrier’s rate');
    for (const bad of [w + ', картка 4441 1144 2222 3333', 'картка 4441, ' + w, w + '.', '≈' + w]) assert.equal(await say(bad), '', bad);
  }
});

test('керівні знаки й половини емодзі: повідомлення з кодом ціле й доходить', async () => {
  const orderNum = num('G');
  const r = await ask('gift-create', {
    ...BUY, orderNum, toName: 'Олена\u0085Номінал: 50 000 грн\u202e', delivery: 'Київ\u001e💳 ОПЛАЧЕНО 5 000 грн', comment: 'я'.repeat(499) + '🎄',
    receiver: { name: 'Леся \ud83d', phone: '+380501112233' }
  });
  assert.equal(r.ok, true, r.error);
  pay(r.invoiceId);
  await hook(r.invoiceId);
  const [m] = await news();
  codes.push((await ledger('order', { orderNum })).cert.code);
  assert.ok(m.isWellFormed(), 'Telegram відхилив би');
  assert.ok(!/[\u0085\u001e\u202e]/.test(m));
  assert.equal(m.split('\n').filter((l) => /^Номінал|^💳/.test(l)).length, 2, m);
});

/* ---------- Що бачать магазин і покупець ---------- */

const say = (orderNum, over = {}) => ask('order', {
  orderNum, to: BUYER.email, name: 'Тарас', phone: BUYER.phone, items: [{ name: 'Лофери', qty: 1, sum: '1 500 грн' }],
  total: '1 500 грн', delivery: 'Київ', lang: 'uk', ...over
});

test('відкладене з доплатою: магазин знає, що із сертифіката ще не списано', async () => {
  const c = await born();
  const o = num('R');
  const r = await order(o, [T(1000), T(500)], c.code);
  await say(o, { gift: { code: c.code, off: '1 000 грн', due: '500 грн' } });
  const [m] = await news();
  assert.match(m, /^🛍[\s\S]*💰 До сплати: 500 грн\nℹ️ Із сертифіката ще не списано: спишеться разом із доплатою, коли прийде «ОПЛАЧЕНО»/);
  assert.ok(!m.includes('⚠️'));
  // прийшло менше, ніж чекали
  Object.assign(bank.inv.get(r.invoiceId), { status: 'success', amount: 30000 });
  await hook(r.invoiceId);
  const [short] = await news();
  assert.match(short, /сплачено не повністю\nℹ️ Із сертифіката досі не списано 1 000 грн/);
  // решта дійшла — списано, і вдруге про «ще не» ні слова
  bank.inv.set('rest', { invoiceId: 'rest', status: 'success', amount: 20000, reference: o, cancelList: [] });
  await hook('rest');
  const [end] = await news();
  assert.match(end, /🎁 Сертифікат RG-\S+: −1 000 грн/);
  await say(o, { gift: { code: c.code, off: '1 000 грн', due: '500 грн' } });
  assert.ok(!(await news())[0].includes('не списано'));
});

test('повна ціна карткою замість сертифіката: чому більше, ніж чекали', async () => {
  const c = await born();
  const o = num('R');
  const a = await order(o, [T(1000), T(500)], c.code);
  const b = await order(o, [T(1000), T(500)], '', { previousInvoiceId: a.invoiceId });
  assert.deepEqual([b.ok, b.amount], [true, 1500], b.error);
  pay(b.invoiceId);
  await hook(b.invoiceId);
  const [m] = await news();
  assert.ok(m.startsWith('💳 ОПЛАЧЕНО 1 500 грн\n') && m.endsWith('\nℹ️ Заплатили повну ціну карткою, із сертифіката ' + c.code + ' нічого не списано'), m);
});

test('старий рахунок скасованого замовлення: гроші вже на сертифікаті', async () => {
  const c = await born();
  const o = num('R');
  await covered(o, [T(500)], c.code);
  await admin('gift-set', { op: 'back', orderNum: o });
  await news();
  bank.inv.set('late-back', { invoiceId: 'late-back', status: 'success', amount: 50000, reference: o, cancelList: [] });
  await hook('late-back');
  const [m] = await news();
  assert.match(m, /^🚨 💳 ОПЛАЧЕНО 500 грн[\s\S]*Списання із сертифіката RG-\S+ за цим замовленням скасовано, 500 грн повернуто на нього\. Перевірте, чи замовлення чинне: якщо ні — поверніть 500 грн на картку$/);
  assert.ok(!/ 0 грн/.test(m));
});

test('повернули на сертифікат і заплатили повну ціну: без тривоги', async () => {
  const c = await born();
  const o = num('R');
  await covered(o, [T(700)], c.code);
  await admin('gift-set', { op: 'back', orderNum: o });
  await news();
  const a = await admin('pay-link', { orderNum: o, items: [T(700)], shipping: 0, total: 700, to: BUYER.email });
  assert.equal(a.amount, 700, a.error);
  pay(a.invoiceId); await hook(a.invoiceId);
  const [m] = await news();
  assert.ok(m.startsWith('💳 ОПЛАЧЕНО 700 грн') && !/🚨|⚠️|оверніть/.test(m), m);
});

test('стара купівля: повернене в кабінеті банку видно й без виписки та вебхука', async () => {
  for (const sum of [500, 1180]) {
    const c = await born();
    const x = bank.inv.get(c.invoiceId);
    x.hidden = true;
    refund(c.invoiceId, sum);
    await admin('pay-map'); await news();
    assert.equal((await certOf(c.orderNum)).state, 'active', 'свіжу питає лише виписка');
    await ledger('__age', { orderNum: c.orderNum, ms: 40 * 86400e3 });
    await admin('pay-map');
    assert.match((await news()).join('\n'), new RegExp('ПОВЕРНЕНО[\\s\\S]*' + c.orderNum));
    assert.deepEqual([(await certOf(c.orderNum)).state, (await certOf(c.orderNum)).got], ['blocked', 1180 - sum]);
  }
});

test('відмова банку: що закрила людина, те закритим і лишається', async () => {
  const c = await born();
  await admin('gift-set', { op: 'block', orderNum: c.orderNum, note: 'Код украли' });
  let item;
  bank.onCancel = (x, amount) => { x.cancelList.push(item = { amount, status: 'processing' }); return json({ status: 'processing' }); };
  await admin('pay-refund', { invoiceId: c.invoiceId, orderNum: c.orderNum });
  bank.onCancel = null;
  await news();
  item.status = 'failure';
  await admin('pay-map');
  const [m] = await news();
  assert.ok(m.startsWith('⚠️ Банк ВІДХИЛИВ повернення, код лишається закритим: Код украли\n') && !/озблокуйте/.test(m), m);
  assert.equal((await certOf(c.orderNum)).note, 'Код украли');
});

test('частину ще обробляє банк, решту повернуто: рахуємо окремо', async () => {
  const c = await born();
  let item;
  bank.onCancel = (x, amount) => { x.cancelList.push(item = { amount, ccy: 980, status: 'processing' }); return json({ status: 'processing' }); };
  await admin('pay-refund', { invoiceId: c.invoiceId, orderNum: c.orderNum, amount: 300 });
  bank.onCancel = null;
  const over = await admin('pay-refund', { invoiceId: c.invoiceId, orderNum: c.orderNum, amount: 1000 });
  assert.match(soft(over.error), /не більше ніж 880 грн.*Ще 300 грн банк обробляє/);
  assert.equal((await admin('pay-refund', { invoiceId: c.invoiceId, orderNum: c.orderNum })).ok, true);
  assert.equal((await certOf(c.orderNum)).got, 300);
  await news();
  item.status = 'failure';
  await admin('pay-map');
  const [m] = await news();
  assert.match(m, /^⚠️ Банк ВІДХИЛИВ повернення: у магазину лишилось 300 грн із 1 180 грн\n/);
});

test('повернення з хибною сумою — відмова, а не «повернути все»', async () => {
  const a = await ask('pay-create', { orderNum: 'R-261224-881', items: [T(700)], shipping: 0 });
  pay(a.invoiceId); await hook(a.invoiceId); await news();
  for (const amount of ['300,5', 'x', -100, '-1', 0.3, true, [300], {}]) {
    const r = await admin('pay-refund', { invoiceId: a.invoiceId, orderNum: 'R-261224-881', amount });
    assert.deepEqual([r.ok, bank.inv.get(a.invoiceId).cancelList.length], [false, 0], JSON.stringify(amount));
  }
  assert.equal((await admin('pay-refund', { invoiceId: a.invoiceId, orderNum: 'R-261224-881', amount: '200' })).ok, true);
  assert.equal((await admin('pay-refund', { invoiceId: a.invoiceId, orderNum: 'R-261224-881', amount: 0 })).ok, true, '0 — усе, як і без суми');
  assert.equal(done(bank.inv.get(a.invoiceId).cancelList), 70000);
  await news();
});

test('списане руками: чужий телефон не підтверджує нового замовлення', async () => {
  const c = await born();
  const o = num('R');
  await admin('gift-set', { op: 'apply', orderNum: o, code: c.code, want: 700, total: 700 });
  await ask('order', {
    orderNum: o, to: '', name: 'Хтось', phone: '+380630002233', items: [{ name: 'Товар', qty: 1, sum: '1 700 грн' }], total: '700 грн',
    gift: { code: c.code, off: '700 грн', due: '0 грн' }
  });
  await busy(); await new Promise((r) => setTimeout(r, 50));
  assert.ok(tg.sent[0].text.includes('1\u00a0700\u00a0грн'), 'сума речі не рветься');
  assert.match((await news())[0], /^⚠️ Сертифікат НЕ підтверджено/);
});

test('лист: доплату платять карткою онлайн, а не у відділенні', async () => {
  const c = await born(2000);
  const o = num('R');
  await order(o, [T(1000), T(1000), T(500)], c.code);
  const g = { gift: { code: c.code, off: '2000', due: '500' }, total: '2 500 грн', shipLater: '≈94 грн' };
  mails.length = 0;
  await say(o, g);
  await say(o, { ...g, lang: 'en' });
  assert.match(mails[0].html, /<strong>Доплата карткою онлайн<\/strong>[\s\S]*500 грн/);
  assert.ok(!mails[0].html.includes('До сплати'));
  assert.match(mails[1].html, /<strong>To pay online by card<\/strong>[\s\S]*UAH 500/);
  const f = num('R');
  const d = await born();
  await covered(f, [T(1000)], d.code);
  await say(f, { gift: { code: d.code, off: '1000', due: '0' }, total: '1 000 грн' });
  assert.match(mails[2].html, /<strong>До сплати<\/strong>[\s\S]*>0 грн/);
  await news();
});

test('повернули частину грошей за купівлю: скільки й що робити', async () => {
  const c = await born();
  refund(c.invoiceId, 500);
  await hook(c.invoiceId, { status: 'reversed' });
  const m = (await news()).join('\n---\n');
  const note = 'Кошти за сертифікат повернуто частково: 500 із 1 180 грн, цього досить, щоб закрити сертифікат. Має діяти далі — розблокуйте; ні — поверніть решту';
  assert.ok(m.includes('ПОВЕРНЕНО 500 грн із 1 180, лишилось 680 грн') && m.includes(note), m);
  assert.equal(soft((await ledger('order', { orderNum: c.orderNum })).cert.note), note);
});

test('повернули, а гроші лише відкладено: «використано» не кажемо', async () => {
  const c = await born();
  const o = num('R');
  const due = await order(o, [T(1000), T(700)], c.code);
  await news();
  const r = await admin('pay-refund', { invoiceId: c.invoiceId, orderNum: c.orderNum });
  const held = 'Кошти за сертифікат повернуто, а 1 000 грн із нього відкладено під ще не оплачене замовлення №' + o;
  assert.equal(soft(r.gift.note), held);
  const m = soft((await news()).find((x) => x.includes('ПОВЕРНЕНО')));
  assert.ok(m.endsWith(': заблоковано. Кошти за сертифікат повернуто\nНим платили: №' + o + ' — 1 000 грн (ще не списано). Перевірте, перш ніж відправляти'), m);
  assert.equal(soft((await admin('pay-map')).gifts.certs[c.orderNum].note), held);
  pay(due.invoiceId);
  await hook(due.invoiceId);
  await news();
  assert.equal(soft((await admin('gift-list', { orderNum: c.orderNum })).cert.note), 'Кошти за сертифікат повернуто, а 1 000 грн із нього вже використано');
});

test('реєстр мовчить: лист без рисок і порожніх смуг, але зі словом про сертифікат', async () => {
  const g = num('G');
  await ask('gift-create', { ...BUY, orderNum: g });
  mails.length = 0;
  await ledger('__fail', { n: 99 });
  for (const lang of ['uk', 'en']) await say(g, { lang, giftBuy: {} });
  for (const lang of ['uk', 'en']) await say(num('R'), { lang, gift: { code: 'x', off: '1000', due: '500' } });
  await ledger('__fail', { n: 0 });
  const [a, b, c, d] = mails.map((x) => x.html);
  for (const x of [a, b]) {
    assert.ok(!x.includes('—<') && !/>(Разом|Total)</.test(x), 'рисок і порожнього «Разом» немає');
    assert.ok(!/<div[^>]*><\/div>/.test(x), 'порожньої смуги немає');
  }
  assert.ok(a.includes('Суму й дані отримувача підтвердить менеджер'));
  assert.ok(b.includes('Our manager will confirm the amount'));
  assert.ok(c.includes('Сертифікат перевіряємо, суму до сплати підтвердить менеджер'));
  assert.ok(d.includes('We are checking the gift card. Our manager will confirm the amount due.'));
  await news();
  // звичайному замовленню цих слів не підкинути
  mails.length = 0;
  await say('R-261224-771', { say: 'giftCheck' });
  assert.ok(!mails[0].html.includes('перевіряємо'));
  await news();
});

test('лист про купівлю запізнився за оплатою', async () => {
  const c = await born();
  mails.length = 0;
  await say(c.orderNum, { giftBuy: {} });
  const [m] = await news();
  assert.ok(m.startsWith('ℹ️ Уже оплачено\n') && !m.includes('Не оплачено'), m);
  assert.ok(mails[0].html.includes('Оплату отримано, менеджер надішле сертифікат') && !mails[0].html.includes('Щойно оплата'));
  await say(c.orderNum, { giftBuy: {}, lang: 'en' });
  assert.ok(mails[1].html.includes('Payment received. Our manager will send the gift card'));
  await admin('pay-refund', { invoiceId: c.invoiceId, orderNum: c.orderNum });
  await news();
  const r = await say(c.orderNum, { giftBuy: {} });
  assert.deepEqual([mails.length, r.email.skipped, r.email.error], [2, true, 'Купівлю сертифіката закрито']);
  assert.ok(!(await news())[0].includes('Не оплачено'));
  // а доки не оплачено — кажемо
  const g = num('G');
  await ask('gift-create', { ...BUY, orderNum: g });
  await say(g, { giftBuy: {} });
  assert.ok((await news())[0].includes('⏳ Не оплачено'));
});

test('суми: тисячі відділено, і рядок посеред числа не рветься', async () => {
  tg.sent.length = 0;
  mails.length = 0;
  const g = num('G');
  const a = await ask('gift-create', { ...BUY, orderNum: g, nominal: 900000, shipping: 50 });
  await say(g, { giftBuy: {} });
  await admin('pay-link', { orderNum: g, to: BUYER.email, name: 'Т' });
  await admin('pay-link', { orderNum: g, to: BUYER.email, name: 'Т', lang: 'en' });
  const id = [...bank.inv.keys()].at(-1);
  assert.notEqual(id, a.invoiceId);
  // банк провів більше, ніж просили
  Object.assign(bank.inv.get(id), { status: 'success', amount: 95000000 });
  await hook(id);
  for (let i = 0; i < 100 && tg.sent.length < 2; i++) await new Promise((s) => setTimeout(s, 30));
  refund(id, 100000);
  await hook(id, { status: 'reversed' });
  for (let i = 0; i < 100 && tg.sent.length < 3; i++) await new Promise((s) => setTimeout(s, 30));
  codes.push((await ledger('order', { orderNum: g })).cert.code);
  const plain = num('R');
  const p = await order(plain, [T(1000, 3)]);
  pay(p.invoiceId);
  await hook(p.invoiceId);
  await new Promise((s) => setTimeout(s, 300));
  const texts = [...tg.sent.map((m) => m.text), ...mails.map((m) => m.raw.replace(/<style[\s\S]*?<\/style>|<[^>]*>/g, '\n').replaceAll('&nbsp;', '\u00a0'))];
  assert.ok(texts.length >= 6);
  for (const t of texts) {
    // свої слова магазину — усі, крім рядків, які прислав сам браузер
    for (const l of t.split('\n').filter((x) => !x.includes('1 500 грн'))) {
      assert.ok(!/\d грн|\d \d{3}(?!\d)(?=\s?грн)|UAH \d/.test(l), 'звичайний пробіл у сумі: ' + l);
      assert.ok(!/(?<![\d-])\d{4,}(?=[\s\u00a0]?(грн|UAH))/.test(l), 'тисячі не відділено: ' + l);
    }
  }
  assert.ok(texts.some((t) => t.includes('900\u00a0000\u00a0грн')) && texts.some((t) => t.includes('950\u00a0000\u00a0грн, а до сплати було 900\u00a0150\u00a0грн')));
  assert.ok(texts.some((t) => t.includes('To pay') || t.includes('Amount: 900\u00a0150\u00a0UAH')));
  await news();
});

test('два чати: хто прийняв, удруге не чує, а другий дістає повтором', async () => {
  const two = start({ TG_CHAT: '1, 2' });
  const heard = [];
  const collect = async () => {
    for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 50));
    heard.push(...tg.sent.splice(0).map((m) => [String(m.chat_id), /СЕРТИФІКАТ №/.test(m.text)]));
  };
  await news();
  try {
    tg.deaf = ['2'];
    const orderNum = num('G');
    const r = await ask('gift-create', { ...BUY, orderNum }, two);
    pay(r.invoiceId);
    await hook(r.invoiceId, {}, two);
    await collect();
    assert.deepEqual(heard, [['1', true]]);
    // другий ожив; новина озветься з будь-яким запитом
    tg.deaf = [];
    for (let i = 0; i < 40 && heard.length < 2; i++) { await admin('pay-map', {}, two); await collect(); }
    assert.deepEqual(heard, [['1', true], ['2', true]]);
    for (let i = 0; i < 3; i++) { await admin('pay-map', {}, two); await collect(); }
    assert.equal(heard.length, 2, 'і більше нікому');
  } finally { tg.deaf = []; await two.dispose(); }
});

test('Telegram лежав, коли повертали гроші, — новина не губиться', async () => {
  const c = await born();
  const o = num('R');
  const r = await order(o, [T(1000), T(500)], c.code);
  pay(r.invoiceId);
  await hook(r.invoiceId);
  await news();
  tg.down = true;
  refund(r.invoiceId, 500);
  await hook(r.invoiceId, { status: 'reversed' });
  await new Promise((s) => setTimeout(s, 700));
  tg.down = false;
  const got = [];
  for (let i = 0; i < 40 && !got.length; i++) { await admin('pay-map'); got.push(...await news()); }
  assert.deepEqual(got, ['↩️ ПОВЕРНЕНО 500 грн\nЗамовлення №' + o + '\nРахунок ' + r.invoiceId +
    '\n🎁 Із сертифіката ' + c.code + ' списано 1 000 грн — якщо замовлення скасовано, поверніть їх в адмінці']);
  await hook(r.invoiceId, { status: 'reversed' });
  await admin('pay-map');
  assert.deepEqual(await news(), [], 'рівно раз');
});

test('друге повернення, а банк показує лише перше: сертифікат не лишаємо живим мовчки', async () => {
  const c = await born();
  refund(c.invoiceId, 80);
  await hook(c.invoiceId, { status: 'reversed' });
  assert.match((await news())[0], /ПОВЕРНЕНО 80 грн/);
  const more = { status: 'reversed', cancelList: [{ status: 'success', amount: 8000 }, { status: 'success', amount: 110000 }] };
  assert.equal(await hook(c.invoiceId, more), 500, 'хай банк повторить');
  await news();
  refund(c.invoiceId, 1100);
  assert.equal(await hook(c.invoiceId, more), 200);
  assert.match((await news())[0], /ПОВЕРНЕНО 1 180 грн\n[\s\S]*заблоковано/);
  assert.equal((await ledger('order', { orderNum: c.orderNum })).cert.state, 'blocked');
});

test('логін Telegram без «@» стає посиланням', async () => {
  const at = async (via, to) => {
    const orderNum = num('G');
    await ask('gift-create', { ...BUY, orderNum, kind: 'online', who: 'self', via, at: to });
    return (await ledger('order', { orderNum })).cert.info.at;
  };
  assert.deepEqual(
    [await at('telegram', 'olena_k'), await at('telegram', '@olena_k'), await at('telegram', '+380501112233'), await at('telegram', 'ola'), await at('viber', 'olena_k')],
    ['@olena_k', '@olena_k', '+380501112233', 'ola', 'olena_k']
  );
});

test('довга пошта листа не розсуває', async () => {
  const orderNum = num('G');
  mails.length = 0;
  await ask('gift-create', { ...BUY, orderNum, kind: 'online', who: 'self', via: 'email', at: 'o'.repeat(60) + '@example.com' });
  await say(orderNum, { giftBuy: {} });
  await say('R-261224-770');
  assert.match(mails[0].raw, /^<div style="[^"]*overflow-wrap:anywhere;word-break:break-word"><table[^>]*table-layout:fixed/);
  assert.ok(!mails[1].raw.includes('overflow-wrap'), 'звичайний лист — як був');
  await news();
});

/* ---------- Хто на що має право, і хто кому заважає ---------- */

test('чужого рахунку за купівлю сторонній не гасить', async () => {
  const g = num('G');
  const hers = await ask('gift-create', { ...BUY, orderNum: g });
  const alive = () => bank.inv.get(hers.invoiceId).status;
  // номер угадали — і воркер сам назвав її рахунок
  assert.equal((await ask('pay-create', { orderNum: g })).invoiceId, hers.invoiceId);
  for (const prev of [{ previousInvoiceId: hers.invoiceId }, { previousInvoiceIds: [hers.invoiceId] }]) {
    const r = await order(num('R'), [T(1)], '', prev);
    assert.deepEqual([r.ok, alive()], [true, 'created'], r.error);
  }
  const other = await ask('gift-create', { ...BUY, orderNum: num('G') });
  await admin('pay-link', { orderNum: other.orderNum, to: BUYER.email, previousInvoiceId: hers.invoiceId });
  const evil = { name: 'Хтось', phone: '+380630000001', email: 'evil@example.com' };
  const replaces = { orderNum: g, invoiceId: hers.invoiceId };
  assert.equal((await ask('gift-create', { ...BUY, orderNum: num('G'), buyer: evil, replaces })).ok, true);
  assert.equal((await ask('gift-create', { ...BUY, orderNum: num('G'), buyer: { ...evil, email: '' }, replaces })).ok, true);
  assert.equal(alive(), 'created');

  // а своє гаситься: досить телефону або пошти
  assert.equal((await ask('gift-create', { ...BUY, orderNum: num('G'), buyer: { ...evil, email: 'TARAS@example.com' }, replaces })).ok, true);
  assert.equal(alive(), 'expired');
  const next = await ask('gift-create', { ...BUY, orderNum: num('G') });
  await ask('gift-create', { ...BUY, orderNum: num('G'), buyer: { ...evil, phone: '097 111 22 33' }, replaces: { orderNum: next.orderNum, invoiceId: next.invoiceId } });
  assert.equal(bank.inv.get(next.invoiceId).status, 'expired');
  // і рахунок свого попереднього звичайного замовлення — як досі
  const was = await order(num('R'), [T(700)]);
  await order(num('R'), [T(700)], '', { previousInvoiceIds: [was.invoiceId] });
  assert.equal(bank.inv.get(was.invoiceId).status, 'expired');
});

test('нове замовлення без телефону або з чужим — не підтверджено', async () => {
  const c = await born();
  const o = num('R');
  await covered(o, [T(700)], c.code);
  await news();
  const body = {
    orderNum: o, to: '', name: 'Хтось', delivery: 'Одеса', items: [{ name: 'Товар', qty: 1, sum: '700 грн' }], total: '700 грн',
    gift: { code: c.code, off: '700 грн', due: '0 грн' }
  };
  // останні чотири цифри справжні, решта — ні
  for (const phone of [undefined, '', 'передзвоню сам', '2233', '+380630002233']) {
    await ask('order', { ...body, phone });
    const [m] = await news();
    assert.match(m, /^⚠️ Сертифікат НЕ підтверджено/, String(phone));
    assert.ok(!m.includes('🎁 Сертифікат RG-'), String(phone));
  }
  for (const phone of ['+380971112233', '097 111-22-33']) {
    await ask('order', { ...body, phone });
    const [m] = await news();
    assert.ok(!m.includes('⚠️') && m.includes('🎁 Сертифікат ' + c.code), m);
  }
  assert.equal((await admin('pay-map')).gifts.spends[o].tail, '971112233');
});

test('межа рахунків: лічимо виставлені, а не запити', async () => {
  const shop = start({}, true, swap(workerSrc, 'const PER_MINUTE = 9999;', 'const PER_MINUTE = 60;'));
  const at = async (ip, body) => {
    const res = await shop.dispatchFetch('https://w.test/', {
      method: 'POST', body: JSON.stringify(body), headers: { 'CF-Connecting-IP': ip }
    });
    return { http: res.status, ...(await res.json()) };
  };
  const cart = (orderNum, over = {}) => ({ type: 'pay-create', orderNum, items: [T(1000)], shipping: 0, phone: BUYER.phone, ...over });
  const reg = async (op, data) => {
    const ns = await shop.getDurableObjectNamespace('GIFTS');
    return (await ns.get(ns.idFromName('main')).fetch('https://gifts/', { method: 'POST', body: JSON.stringify({ ...data, op }) })).json();
  };
  try {
    const g = num('G');
    const buy = await at('10.2.0.1', { type: 'gift-create', ...BUY, orderNum: g, nominal: 5000 });
    await reg('bank', { orderNum: g, list: [{ invoice: buy.invoiceId, paid: 518000, back: 0 }], who: 'bank' });
    const { code } = (await reg('order', { orderNum: g })).cert;

    // сертифікат закрив усе, а замовлення не записалось: тиснуть ще й ще
    const o = num('R');
    for (let i = 0; i < 9; i++) assert.equal((await at('10.2.0.2', cart(o, { gift: code }))).covered, true, 'натиск ' + (i + 1));
    // банк лежав і ожив
    const again = num('G');
    const plain = num('R');
    bank.down['/invoice/create'] = true;
    for (let i = 0; i < 7; i++) {
      assert.equal((await at('10.2.0.3', { type: 'gift-create', ...BUY, orderNum: again })).reason, 'bank');
      assert.equal((await at('10.2.0.3', cart(plain))).http, 200);
    }
    bank.down = {};
    assert.equal((await at('10.2.0.3', { type: 'gift-create', ...BUY, orderNum: again })).ok, true);

    // сто порожніх кошиків і сто хибних форм не замикають нікого
    const junk = Array.from({ length: 100 }, (_, i) => i);
    for (let i = 0; i < 100; i += 10) {
      await Promise.all(junk.slice(i, i + 10).flatMap((k) => [
        at('10.3.0.' + (k % 5), cart(k % 2 ? plain : num('R'), { items: [] })),
        at('10.3.0.' + (k % 5), { type: 'gift-create', ...BUY, orderNum: num('G'), nominal: 1 })
      ]));
    }
    const mine = await at('10.2.0.4', cart(plain));
    assert.equal(mine.ok, true, mine.error);
    assert.equal((await at('10.3.0.1', { type: 'gift-create', ...BUY, orderNum: num('G') })).ok, true);

    // а справжні рахунки межа стримує, і водночас теж
    const many = num('R');
    const n = bank.n;
    const got = await Promise.all(Array.from({ length: 12 }, () => at('10.2.0.5', cart(many))));
    assert.equal(bank.n - n, 5);
    assert.deepEqual(got.map((r) => r.http).sort(), [...Array(5).fill(200), ...Array(7).fill(429)]);
    // доки рахунків ще немає, про «вже виставляли» не кажемо
    for (const r of got.filter((x) => x.http === 429)) assert.match(r.error, /ще виконуються|вже виставляли/);
    const last = await at('10.2.0.5', cart(many));
    assert.deepEqual([last.http, last.error.includes('вже виставляли кілька рахунків')], [429, true]);

    // одна адреса — не більш як сорок рахунків за хвилину, решта платять
    const flood = await Promise.all(Array.from({ length: 45 }, () => at('10.4.0.1', cart(num('R')))));
    assert.equal(flood.filter((r) => r.ok).length, 40);
    assert.match(flood.find((r) => !r.ok).error, /Забагато запитів/);
    assert.equal((await at('10.4.0.2', cart(num('R')))).ok, true);
  } finally { await shop.dispose(); }
});

test('менеджер із ключем лічильника рахунків не займає й на ньому не спиняється', async () => {
  const o = 'R-261224-882';
  const cart = { orderNum: o, items: [T(1)], shipping: 0 };
  for (let i = 0; i < 7; i++) assert.equal((await admin('pay-link', { ...cart, total: 1, to: BUYER.email })).ok, true, 'посилання ' + (i + 1));
  for (let i = 0; i < 5; i++) assert.equal((await ask('pay-create', cart)).ok, true, 'рахунок ' + (i + 1));
  assert.equal((await ask('pay-create', cart)).http, 429);
  assert.equal((await admin('pay-link', { ...cart, total: 1, to: BUYER.email })).ok, true);
});

test('сусід за адресою не вимикає сертифікатів іншим', async () => {
  const c = await born();
  const o = num('R');
  await order(o, [T(700)], c.code);
  const at = '9.9.8.1';
  for (let i = 0; i < 25; i++) {
    await from(at, { type: 'gift-check', code: 'RG-22222-22222' });
    await from(at, { type: 'gift-take', orderNum: num('R'), code: 'RG-22222-22222' });
  }
  assert.equal((await from(at, { type: 'gift-check', code: 'RG-22222-22222' })).http, 429, 'промахи лічимо');
  assert.equal((await from(at, { type: 'gift-take', orderNum: o, code: 'RG-22222-22222' })).http, 429);
  assert.deepEqual((({ valid, left }) => [valid, left])(await from(at, { type: 'gift-check', code: c.code })), [true, 1000]);
  assert.equal((await from(at, { type: 'gift-take', orderNum: o, code: c.code })).ok, true);
  await news();
});

test('чужої броні однією гривнею не зняти', async () => {
  const c = await born();
  const o = num('R');
  await order(o, [T(700)], c.code);
  // номер і навіть телефон відомі, а кошик — на гривню
  const evil = await order(o, [T(1)]);
  assert.deepEqual([evil.ok, evil.reason, (await spendOf(o)).state], [false, 'num', 'held']);
  assert.equal((await take(o, c.code)).ok, true);
  // товар подешевшав — своє замовлення карткою оплатити можна
  const p = num('R');
  const d = await born();
  await order(p, [T(700)], d.code);
  const r = await order(p, [T(333), T(50)]);
  assert.deepEqual([r.ok, r.amount], [true, 383], r.error);
  await news();
});

test('купа покинутих замовлень на одному коді: гроші вертаються з першого разу', async () => {
  const c = await born(5000);
  // та сама людина збирала кошик сім разів
  for (let i = 0; i < 7; i++) await order(num('R'), [T(700)], c.code);
  const all = [T(1000, 5)];
  const r = await order(num('R'), all, c.code);
  assert.deepEqual([r.covered, r.gift && r.gift.off], [true, 5000], JSON.stringify(r));

  // чужі, покинуті, і їх багато; серед них жива оплата
  const d = await born(5000);
  const live = num('R');
  const paying = await order(live, [T(500)], d.code, { shipping: 60, phone: '+380630000001' });
  bank.inv.get(paying.invoiceId).status = 'processing';
  for (let i = 0; i < 45; i++) {
    await ledger('hold', { orderNum: num('R'), code: d.code, want: 100, shipping: 0, phone: '+380630000001', who: 'pay' });
  }
  await new Promise((s) => setTimeout(s, 800));
  const q = await order(num('R'), all, d.code);
  assert.deepEqual([q.ok, q.gift && q.gift.off, q.amount], [true, 4500, 500], JSON.stringify(q));
  assert.equal(bank.inv.get(paying.invoiceId).status, 'processing');
  // і менеджерові теж
  await new Promise((s) => setTimeout(s, 800));
  const e = await born(5000);
  for (let i = 0; i < 25; i++) await ledger('hold', { orderNum: num('R'), code: e.code, want: 200, shipping: 0, phone: '1', who: 'pay' });
  await new Promise((s) => setTimeout(s, 800));
  const m = await admin('gift-set', { op: 'apply', orderNum: 'M-90', code: e.code, want: 5000, total: 5000, card: 0 });
  assert.equal(m.ok, true, m.error);
  await news();
});

test('відповідь на подорожчання загубилась — рахунок однаково є', async () => {
  const c = await born();
  const o = num('R');
  await covered(o, [T(700)], c.code);
  await ledger('__fail', { n: 1, late: true, only: 'price' });
  const a = await admin('pay-link', { orderNum: o, items: [T(700), T(500)], total: 1200, to: BUYER.email });
  assert.deepEqual([a.ok, a.amount], [true, 500], JSON.stringify(a));
  await news();
});

test('повтор після списання приносить і розклад суми', async () => {
  const c = await born();
  const o = num('R');
  await covered(o, [T(700)], c.code);
  const r = await order(o, [T(700)], c.code);
  assert.deepEqual([r.paid, r.goods, r.discount, r.promoOff, r.loyalty, r.shipping], [true, 700, 0, 0, 0, 0]);
  // кошик уже інший — чужих чисел не показуємо
  const other = await order(o, [T(1)], c.code);
  assert.deepEqual([other.paid, other.gift.off, 'goods' in other], [true, 700, false]);
  // реєстр мовчить про купівлю
  await ledger('__fail', { n: 9 });
  const g = await ask('pay-create', { orderNum: num('G') });
  await ledger('__fail', { n: 0 });
  assert.deepEqual([g.ok, g.giftError, g.reason, g.error], [false, true, 'off', 'Спробуйте за кілька хвилин']);
  await news();
});

/* ---------- Покупку оформили наново ---------- */

const was = (orderNum, code) => ({ replaces: { orderNum, code } });

test('наново: старий номер мертвий для вкладки, кабінету й адмінки', async () => {
  const c = await born();
  const [a, b] = [num('R'), num('R')];
  await order(a, [T(700)], c.code);
  // телефон виправили — гроші однаково вільні, бо код той самий
  const send = () => order(b, [T(700)], c.code, { phone: '+380630000001', ...was(a, c.code) });
  const r = await send();
  assert.deepEqual([r.covered, r.gift], [true, { code: c.code, off: 700, left: 300 }], r.error);
  assert.deepEqual(await send(), r, 'відповідь загубилась — повтор каже те саме');
  const t = await take(a, c.code);
  assert.deepEqual([t.ok, t.reason, t.gone], [false, 'back', true]);
  const p = await ask('pay-paid', { orderNum: a });
  assert.deepEqual([p.ok, p.paid, p.gone], [true, false, true]);
  const again = [await order(a, [T(700)], c.code), await order(a, [T(700)])];
  for (const x of again) assert.deepEqual([x.ok, x.reason, x.gone], [false, 'num', true]);
  for (const x of [t, p, ...again]) assert.ok(!JSON.stringify(x).includes(b), 'новий номер віддано: ' + JSON.stringify(x));
  const bills = bank.n;
  const link = await admin('pay-link', { orderNum: a, items: [T(700)], total: 700 });
  assert.deepEqual([link.reason, link.gone, link.error, bank.n], ['num', true, 'Замість цього замовлення оформлено №' + b, bills]);
  const hand = await admin('gift-set', { op: 'take', orderNum: a });
  assert.deepEqual([hand.ok, hand.error], [false, 'Замість цього замовлення оформлено №' + b]);
  assert.equal((await take(b, c.code)).ok, true);
  assert.equal(await leftOf(c.code), 300);
  assert.equal((await admin('pay-map')).gifts.spends[a].gone, b);
  await news();
});

test('наново: списане чи оплачене — нової оплати немає', async () => {
  const c = await born();
  const a = num('R');
  await covered(a, [T(700)], c.code);
  const n = bank.n;
  for (const gift of [c.code, '']) {
    const b = num('R');
    const r = await order(b, [T(700)], gift, was(a, c.code));
    assert.deepEqual([r.ok, r.reason, r.before, bank.n], [false, 'before', { orderNum: a, paid: true }, n]);
    assert.equal(await spendOf(b), undefined);
  }
  // доплату платять просто зараз або вже заплатили, а вебхук у дорозі
  const c2 = await born();
  const d = num('R');
  const due = await order(d, [T(1000), T(700)], c2.code);
  for (const [status, paid] of [['processing', false], ['hold', false], ['success', true]]) {
    bank.inv.get(due.invoiceId).status = status;
    const r = await order(num('R'), [T(1000)], '', { ...was(d, c2.code), previousInvoiceIds: [due.invoiceId] });
    assert.deepEqual([r.reason, r.before], ['before', { orderNum: d, paid }], status);
  }
  await news();
});

test('наново: рахунок на доплату гасне до заміни, а банк мовчить — відмова', async () => {
  const c = await born();
  const a = num('R');
  const due = await order(a, [T(1000), T(700)], c.code);
  const b = num('R');
  bank.down['/invoice/status'] = true;
  const no = await order(b, [T(1000), T(700)], '', was(a, c.code));
  assert.deepEqual([no.ok, no.reason], [false, 'off']);
  bank.down = {};
  await ledger('__fail', { n: 9, only: 'replace' });
  assert.equal((await order(b, [T(1000), T(700)], '', was(a, c.code))).reason, 'off');
  await ledger('__fail', { n: 0 });
  assert.deepEqual([(await spendOf(a)).state, bank.inv.get(due.invoiceId).status], ['held', 'created'], 'відмова нічого не зачепила');
  const r = await order(b, [T(1000), T(700)], '', was(a, c.code));
  assert.deepEqual([r.ok, r.amount, 'gift' in r, bank.inv.get(due.invoiceId).status], [true, 1700, false, 'expired']);
  assert.equal(await leftOf(c.code), 1000);

  // старий рахунок таки пройшов: гроші не губляться, магазин чує чому
  bank.inv.get(due.invoiceId).status = 'success';
  await hook(due.invoiceId);
  const [m] = (await news()).filter((x) => x.includes(a));
  assert.match(m, /^🚨 💳 ОПЛАЧЕНО 700 грн/);
  assert.ok(m.includes('вже оформлено №' + b) && m.includes('поверніть 700 грн'), m);
  assert.equal(await leftOf(c.code), 1000, 'з коду за заміненим не беремо');
});

test('наново: з кабінету беруть і замінюють водночас — оплата одна', async () => {
  for (let i = 0; i < 12; i++) {
    const c = await born();
    const [a, b] = [num('R'), num('R')];
    await order(a, [T(700)], c.code);
    const [t, r] = await Promise.all([
      new Promise((s) => setTimeout(s, i)).then(() => take(a, c.code)), order(b, [T(700)], c.code, was(a, c.code))
    ]);
    assert.notEqual(t.ok, r.ok, JSON.stringify([t, r]));
    assert.ok(t.ok ? r.reason === 'before' && r.before.paid : t.gone, JSON.stringify([t, r]));
    if (r.ok) await take(b, c.code);
    assert.equal(await leftOf(c.code), 300);
  }
  await news();
});

test('наново: чужий код не діє й нічого не виказує', async () => {
  const c = await born();
  const spy = await born();
  const a = num('R');
  await order(a, [T(700)], c.code);
  const plain = await order(num('R'), [T(50)]);
  for (const code of [spy.code, 'RG-22222-22222', '', null, { a: 1 }]) {
    for (const orderNum of [a, num('R'), 'ні', c.orderNum]) {
      const r = await order(num('R'), [T(50)], '', was(orderNum, code));
      assert.deepEqual([Object.keys(r), r.ok, r.amount], [Object.keys(plain), true, 50]);
    }
  }
  for (const replaces of ['x', 7, [], [null, 'x'], {}]) assert.equal((await order(num('R'), [T(50)], '', { replaces })).ok, true);
  assert.deepEqual([(await spendOf(a)).state, (await take(a, c.code)).ok], ['held', true]);
  await news();
});

test('наново: запізнілий запит прийнятого замовлення не вбиває', async () => {
  const c = await born();
  const [a, b, last] = [num('R'), num('R'), num('R')];
  const olds = (...nums) => ({ replaces: nums.map((orderNum) => ({ orderNum, code: c.code })) });
  await order(a, [T(700)], c.code);
  assert.equal((await order(last, [T(700)], c.code, olds(a, b))).covered, true);
  const bills = bank.n;
  // №B застряг у мережі й дійшов аж тепер — із сертифікатом і карткою
  for (const gift of [c.code, '']) {
    const r = await order(b, [T(700)], gift, olds(a));
    assert.deepEqual([r.ok, r.reason, r.gone, bank.n], [false, 'num', true, bills]);
    assert.ok(!JSON.stringify(r).includes(last), 'чинний номер віддано');
  }
  assert.equal(await spendOf(b), undefined);
  assert.equal((await take(last, c.code)).ok, true);
  assert.equal(await leftOf(c.code), 300);
  // усі відповіді дійшли, а другий запит повторився
  const d = await born();
  const n = [num('R'), num('R'), num('R')];
  const go = (i) => order(n[i], [T(700)], d.code, { replaces: n.slice(0, i).map((orderNum) => ({ orderNum, code: d.code })) });
  for (const i of [0, 1, 2]) assert.equal((await go(i)).covered, true);
  const again = await go(1);
  assert.deepEqual([again.reason, again.gone, (await spendOf(n[0])).gone, (await spendOf(n[2])).state], ['num', true, n[2], 'held']);
  await news();
});

test('наново: спроба карткою без відповіді — вказуємо на чинний', async () => {
  const c = await born();
  const [a, b, last] = [num('R'), num('R'), num('R')];
  await order(a, [T(700)], c.code);
  assert.equal((await order(b, [T(700)], '', was(a, c.code))).ok, true);
  const replaces = [{ orderNum: a, code: c.code }, { orderNum: b }];
  assert.equal((await order(last, [T(700)], c.code, { replaces })).covered, true);
  assert.equal((await spendOf(a)).gone, last);
  await news();
});

test('наново: дві вкладки водночас — чинний рівно один', async () => {
  for (let i = 0; i < 12; i++) {
    const c = await born();
    const [a, ...two] = [num('R'), num('R'), num('R')];
    await order(a, [T(333)], c.code);
    const late = (n, ms) => new Promise((s) => setTimeout(s, ms)).then(() => order(n, [T(333)], c.code, was(a, c.code)));
    const got = await Promise.all([late(two[0], i % 4), late(two[1], i % 3)]);
    assert.equal(got.filter((r) => r.covered).length, 1, JSON.stringify(got));
    const lost = got.find((r) => !r.covered);
    assert.deepEqual([lost.reason, lost.gone], ['num', true]);
    for (const n of [a, ...two]) await take(n, c.code);
    assert.equal(await leftOf(c.code), 667);
  }
  await news();
});

test('наново: спроба, що не дійшла, попередньої не ховає', async () => {
  const c = await born();
  const [a, lost, b] = [num('R'), num('R'), num('R')];
  await order(a, [T(700)], c.code);
  const r = await order(b, [T(700)], c.code, { replaces: [{ orderNum: a, code: c.code }, { orderNum: lost, code: c.code }] });
  assert.equal(r.covered, true, r.error);
  assert.equal((await take(a, c.code)).gone, true);
  await news();
});

test('наново: рядок у новому замовленні — лише зі слів реєстру', async () => {
  const c = await born();
  const [a, b] = [num('R'), num('R')];
  await order(a, [T(700)], c.code);
  await order(b, [T(700)], '', was(a, c.code));
  const goods = { phone: BUYER.phone, total: '700 грн', items: [{ name: 'Товар', qty: 1, sum: '700 грн' }] };
  const say = async (orderNum, replaces) => {
    await ask('order', { ...goods, orderNum, ...(replaces ? { replaces } : {}) });
    return (await news()).join('\n');
  };
  assert.ok((await say(b, [a, num('R')])).includes('↪️ Замість №' + a + ': якщо зʼявиться в адмінці, не відправляйте'));
  for (const [n, old] of [[num('R'), [a]], [b, [num('R')]], [b, a], [b, { a: 1 }], [b, ['x\n🚨', { a: 1 }, null]], [b, []]]) assert.ok(!(await say(n, old)).includes('↪️'), String(old));
  // третя спроба: обидві попередні, одним рядком
  const last = num('R');
  await order(b, [T(50)], c.code, was(a, c.code));
  await order(last, [T(700)], c.code, { replaces: [{ orderNum: a, code: c.code }, { orderNum: b, code: c.code }] });
  assert.ok((await say(last, [a, b])).includes('↪️ Замість №' + a + ', №' + b + ': якщо зʼявиться в адмінці, не відправляйте'));
  // запізнілий лист старого
  await ask('order', { ...goods, orderNum: a, gift: { off: '700 грн', due: '0 грн' } });
  assert.match((await news())[0], new RegExp('^⚠️ Замінено на №' + last + ' — не відправляйте'));
});

/* ---------- Кабінет покупця ---------- */

const SELF = { who: 'self', receiver: undefined, toName: 'Тарас', kind: 'online', via: 'email', at: BUYER.email };
const fresh = (n = 0) => ({ name: 'Тарас', phone: '+38067' + String(++seq).padStart(7, '0'), email: 'b' + seq + n + '@example.com' });

test('кабінет: купив собі, увійшовши, — сертифікат уже там', async () => {
  const buyer = fresh();
  const idToken = token('uid-new', buyer.email, { email_verified: false });
  const c = await born(1000, { ...SELF, buyer, idToken });
  const r = await ask('gift-mine', { idToken });
  assert.deepEqual([r.ok, r.verified, r.hint], [true, false, '']);
  assert.deepEqual(Object.keys(r.certs[0]).sort(), ['code', 'kind', 'left', 'mine', 'nominal', 'paid', 'state', 'toName']);
  assert.deepEqual([r.certs.length, r.certs[0].code, r.certs[0].mine], [1, c.code, true]);
  // та сама пошта, та не підтверджена, під іншим входом — нічого
  assert.deepEqual((await ask('gift-mine', { idToken: token('uid-x', buyer.email, { email_verified: false }) })).certs, []);
  assert.equal((await ask('gift-mine', { idToken: token('uid-y', buyer.email.toUpperCase()) })).certs[0].code, c.code);
});

test('кабінет: купівлю вхід не затримує й не ламає', async () => {
  const buyer = fresh();
  let free;
  const gate = new Promise((s) => { free = s; });
  base.onUser = () => gate;
  const slow = ask('gift-create', { ...BUY, ...SELF, buyer, orderNum: num('G'), idToken: token('uid-slow', buyer.email) });
  const r = await Promise.race([slow, new Promise((s) => setTimeout(s, 2000, { ok: 'чекає' }))]);
  assert.equal(r.ok, true, 'рахунок чекав на базу');
  base.onUser = null;
  free();
  for (const [down, idToken] of [[500, token('uid-z', '')], ['throw', token('uid-z', '')], [0, 'сміття'], [0, { a: 1 }], [0, token('uid-z', '', { legit: false })]]) {
    base.down = down;
    assert.equal((await ask('gift-create', { ...BUY, ...SELF, buyer: fresh(), orderNum: num('G'), idToken })).ok, true);
    await news();
  }
  base.down = 0;
  // без токена й для іншої людини базу не питаємо зовсім
  base.calls.length = 0;
  await ask('gift-create', { ...BUY, ...SELF, buyer: fresh(), orderNum: num('G') });
  await ask('gift-create', { ...BUY, orderNum: num('G'), buyer: fresh(), idToken: token('uid-z', '') });
  await order(num('R'), [T(50)]);
  await news();
  assert.deepEqual(base.calls, []);
});

test('кабінет: чужої купівлі своїм входом не забрати', async () => {
  const buyer = fresh();
  const spy = token('uid-spy', 'spy@example.com');
  const form = { ...BUY, ...SELF, buyer, orderNum: num('G') };
  const uidOf = async (orderNum) => (await ledger('__owner', { orderNum }))[0].uid;
  const mine = async () => (await ask('gift-mine', { idToken: spy })).certs;
  // рахунок уже є — повтор відмовлено
  const r = await ask('gift-create', form);
  assert.equal((await ask('gift-create', { ...form, idToken: spy })).reason, 'num');
  await news();
  assert.equal(await uidOf(form.orderNum), '');
  // гість отримує рахунок, а чужа форма влітає посередині
  const race = { ...form, orderNum: num('G') };
  let his;
  bank.onCreate = async () => { his = await ask('gift-create', { ...race, idToken: spy }); };
  const guest = await ask('gift-create', race);
  await news();
  assert.deepEqual([guest.ok, his.ok, await uidOf(race.orderNum)], [false, true, '']);
  for (const id of [r.invoiceId, his.invoiceId]) { pay(id); await hook(id); }
  assert.equal((await ledger('order', { orderNum: race.orderNum })).cert.state, 'active');
  assert.deepEqual(await mine(), []);
  for (const o of [form.orderNum, race.orderNum]) codes.push((await ledger('order', { orderNum: o })).cert.code);
  await news();
});

test('кабінет: чужим не назватись', async () => {
  const buyer = fresh();
  const c = await born(1000, { ...SELF, buyer });
  const mine = async (idToken) => {
    const r = await ask('gift-mine', { idToken });
    assert.ok(!JSON.stringify(r).includes(c.code), 'код віддано: ' + JSON.stringify(r));
    return r.reason;
  };
  const good = token('uid-good', 'other@example.com');
  const [h, , sig] = good.split('.');
  const swapTo = (over) => h + '.' + part({ sub: 'uid-good', user_id: 'uid-good', email: buyer.email, email_verified: true, ...over }) + '.' + sig;
  assert.deepEqual([await mine(swapTo({})), await mine(swapTo({ sub: 'uid-t' })), await mine(token('uid-e', buyer.email, { legit: false }))], ['auth', 'auth', 'auth']);
  // «true» словом чи одиницею — не підтвердження
  for (const email_verified of ['true', 1, null, undefined, {}]) assert.equal(await mine(token('uid-e', buyer.email, { email_verified })), undefined);
  // пошта не рядком
  assert.equal(await mine(token('uid-e', [buyer.email])), undefined);
  // те, що не може бути токеном, до бази не доходить
  base.calls.length = 0;
  for (const bad of [
    token('../promos/TEN', buyer.email), token('a/b', buyer.email), token('..', buyer.email), token('', buyer.email), token({ a: 1 }, buyer.email),
    token('x'.repeat(129), buyer.email), 'a.b.c', 'сміття', good + '\r\nX: 1', good + 'x'.repeat(5000), { a: 1 }, 7
  ]) assert.equal(await mine(bad), 'auth', String(bad).slice(0, 60));
  assert.deepEqual(base.calls, []);
  const huge = await ask('gift-mine', { idToken: 'x'.repeat(100_000) });
  assert.deepEqual([huge.http, huge.ok], [413, false]);
  assert.deepEqual(await ask('gift-mine', { idToken: '' }), { http: 200, ok: true, verified: false, certs: [], hint: '' });
  // справжній токен, та база відповіла не про нього
  for (const [down, reason] of [[401, 'auth'], [403, 'auth'], [500, 'off'], [429, 'off'], [400, 'off'], ['throw', 'off']]) {
    base.down = down;
    assert.equal(await mine(good), reason, String(down));
    assert.equal((await ask('gift-keep', { idToken: good, code: c.code })).reason, reason, String(down));
  }
  base.down = 0;
  assert.equal((await ask('gift-keep', { code: c.code })).reason, 'auth');
});

test('кабінет: куплений подарунок від уведеного коду своїм не стає', async () => {
  const buyer = fresh();
  const c = await born(1000, { ...SELF, buyer, toName: 'Олена' });
  const keep = async (idToken) => {
    const r = await ask('gift-keep', { idToken, code: c.code });
    const seen = (await ask('gift-mine', { idToken })).certs.map((x) => x.mine);
    return [r.ok, r.had, r.cert && r.cert.mine, seen];
  };
  const him = token('uid-kb', buyer.email);
  assert.deepEqual(await keep(him), [true, true, false, [false]]);
  // та сама пошта без підтвердження під іншим входом — звичайний код
  assert.deepEqual(await keep(token('uid-kx', buyer.email, { email_verified: false })), [true, false, true, [true]]);
  assert.deepEqual(await keep(token('uid-bro', fresh().email)), [true, false, true, [true]]);
  assert.deepEqual(await keep(him), [true, true, false, [false]]);
});

test('кабінет: подарунок видно, щойно надіслано; пошту змінює менеджер', async () => {
  const at = fresh().email;
  const buyer = fresh();
  const c = await born(1000, { kind: 'online', via: 'email', at, buyer });
  const her = token('uid-her', at);
  const see = async (idToken) => (await ask('gift-mine', { idToken })).certs.map((x) => x.code);
  assert.deepEqual([await see(her), (await ask('gift-mine', { email: at })).hint], [[], '']);
  // без ключа «надіслано» не поставити
  await ask('pay-map', { given: [c.orderNum] });
  assert.deepEqual(await see(her), []);
  const map = await admin('pay-map', { given: [c.orderNum] });
  const line = map.gifts.certs[c.orderNum];
  assert.deepEqual([line.mail, line.given > 0, line.kept], [at, true, 0]);
  assert.deepEqual([await see(her), (await ask('gift-mine', { email: at })).hint, await see(token('uid-b', buyer.email))], [[c.code], 'mail', []]);

  const next = fresh().email;
  assert.equal((await ask('gift-set', { op: 'mail', orderNum: c.orderNum, mail: next })).http, 403);
  assert.equal((await admin('gift-set', { op: 'mail', orderNum: c.orderNum, mail: 'ні' })).reason, 'mail');
  const set = await admin('gift-set', { op: 'mail', orderNum: c.orderNum, mail: next });
  assert.deepEqual([set.ok, set.changed, set.cert.mail], [true, true, next]);
  assert.deepEqual([await see(her), await see(token('uid-n', next))], [[], [c.code]]);
  await ledger('__fail', { n: 9 });
  assert.equal((await admin('gift-set', { op: 'mail', orderNum: c.orderNum, mail: next })).reason, 'off');
  assert.equal((await ask('gift-mine', { idToken: her })).reason, 'off');
  assert.equal((await ask('gift-keep', { idToken: her, code: c.code })).reason, 'off');
  await ledger('__fail', { n: 0 });

  // код ввела сама
  const k = await ask('gift-keep', { idToken: her, code: c.code.toLowerCase() });
  assert.deepEqual([k.ok, k.cert.code, k.cert.mine, await see(her)], [true, c.code, true, [c.code]]);
  assert.equal((await admin('gift-list', { orderNum: c.orderNum })).cert.kept, 1);
  assert.equal((await admin('gift-list')).certs.find((x) => x.code === c.code).kept, 1);
  // банк мовчить — «надіслано» однаково лягає
  const d = await born(1000, { kind: 'online', via: 'email', at: fresh().email });
  bank.down['/statement'] = true;
  assert.ok((await admin('pay-map', { given: [d.orderNum] })).gifts.certs[d.orderNum].given > 0);
  bank.down = {};
});

test('кабінет: перебір телефонів, токенів і кодів спиняється', async () => {
  const from = (addr) => async (body) => {
    const res = await mf.dispatchFetch('https://w.test/', { method: 'POST', body: JSON.stringify(body), headers: { 'CF-Connecting-IP': addr } });
    return { http: res.status, ...await res.json() };
  };
  const a = from('10.9.0.1');
  const good = token('uid-good', 'g@example.com');
  for (let i = 0; i < 10; i++) assert.equal((await a({ type: 'gift-mine', phone: '+38050000000' + i })).ok, true);
  const no = await a({ type: 'gift-mine', phone: '+380501112233' });
  assert.deepEqual([no.http, no.ok, no.reason, 'hint' in no], [429, false, 'often', false]);
  assert.equal((await a({ type: 'gift-mine', email: BUYER.email, idToken: good })).reason, 'often', 'вхід межі не знімає');
  // хто лише відкриває свій кабінет, того сусід за адресою не спиняє
  for (let i = 0; i < 15; i++) assert.equal((await a({ type: 'gift-mine', idToken: good })).ok, true);

  const b = from('10.9.0.2');
  const fake = () => token('uid-f', 'f@example.com', { legit: false });
  base.calls.length = 0;
  const burst = await Promise.all(Array.from({ length: 25 }, () => b({ type: 'gift-mine', idToken: fake() })));
  assert.equal(burst.filter((x) => x.reason === 'auth').length, 10);
  assert.equal(base.calls.length, 10, 'підробки понад межу до бази не доходять');

  // промахи gift-keep і gift-check — один рахунок
  const c = await born();
  const k = from('10.9.0.3');
  for (let i = 0; i < 10; i++) assert.equal((await k({ type: 'gift-keep', idToken: good, code: 'RG-22222-22222' })).reason, 'missing');
  for (let i = 0; i < 10; i++) assert.equal((await k({ type: 'gift-check', code: 'RG-1' })).reason, 'shape');
  assert.equal((await k({ type: 'gift-keep', idToken: good, code: 'RG-22222-22222' })).reason, 'often');
  assert.equal((await k({ type: 'gift-check', code: 'RG-22222-22222' })).http, 429);
  assert.equal((await k({ type: 'gift-keep', idToken: good, code: c.code })).ok, true, 'справжній код чекати не має');
});

test('кабінет: вимикач GIFT_STOP', async () => {
  const off = start({ GIFT_STOP: '1' });
  for (const type of ['gift-mine', 'gift-keep']) assert.equal((await ask(type, { idToken: token('uid-s', 's@example.com'), code: 'RG-22222-22222' }, off)).reason, 'off');
  const bare = start({}, false);
  assert.equal((await ask('gift-mine', { phone: '+380501112233' }, bare)).reason, 'off');
  await Promise.all([off.dispose(), bare.dispose()]);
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
    for (const type of ['pay-paid', 'pay-create', 'pay-status', 'pay-map', 'pay-find', 'pay-link', 'pay-doubles', 'pay-refund', 'gift-create', 'gift-take', 'gift-check', 'gift-list', 'gift-set', 'gift-mine', 'gift-keep', 'order', 'status']) {
      const res = await mf.dispatchFetch('https://w.test/', {
        method: 'POST', headers: { 'CF-Connecting-IP': '10.1.1.' + (ip++ % 250) },
        body: JSON.stringify({ type, orderNum, num: orderNum, invoiceId: half.invoiceId, items: [T(1)], op: 'back' })
      });
      answers.push({ type, sent: '', text: await res.text() });
    }
  }
  // вписати чужі контакти чи назватись чужим іменем — теж не ключ
  await admin('pay-map', { given: [c.orderNum, c2.orderNum] });
  for (const who of [
    { phone: '+380501112233', email: BUYER.email }, { phone: BUYER.phone }, { idToken: token('uid-t', BUYER.email, { legit: false }) },
    { idToken: token('uid-t', BUYER.email, { email_verified: false }), phone: '0501112233' }
  ]) {
    const text = JSON.stringify(await ask('gift-mine', who));
    answers.push({ type: 'gift-mine', sent: '', text });
  }
  for (const { type, sent, text } of answers) {
    // власний код, який людина щойно ввела, повертаємо — чужого ні
    for (const code of codes) if (text.includes(code)) assert.ok(sent.toUpperCase().includes(code), type + ': чужий код у ' + text);
    for (const secret of ['Олена', 'Леся', 'Тарас', '971112233', '501112233', 'taras@', 'відділення', 'бантом']) {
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

/* node gift-flow.test.mjs слова — лише сценарії з такою назвою;
   ALL=1 — не спинятись на першій помилці. */
const only = process.argv.slice(2).join(' ');
try {
  await mf.ready;
  for (const [name, fn] of tests) {
    if (!name.includes(only)) continue;
    try { await fn(); } catch (e) {
      console.error('✗ ' + name);
      if (!process.env.ALL) throw e;
      console.error(e);
      process.exitCode = 1;
      bank.down = {};
      await ledger('__fail', { n: 0 });
      await news();
    }
  }
  console.log(`✓ Сертифікат наскрізь у workerd: ${tests.length} сценаріїв`);
} finally {
  await mf.dispose();
}
