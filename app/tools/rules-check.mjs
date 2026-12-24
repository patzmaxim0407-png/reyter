/* ============================================================
   Перевірка: справжні правила бази приймають наші замовлення
   ------------------------------------------------------------
   Замовлення, яке правила відхилили, зникає майже мовчки: покупець
   іде платити, а в адмінці порожньо. Звіряти правила текстом мало —
   тут їх виконує емулятор Firestore, а документи складають ті самі
   buildOrder() і orderDoc(), якими пише сайт.

   Прод не чіпаємо: проєкт demo-…, лише 127.0.0.1. Потрібні Java
   (JAVA_HOME або Android Studio) і емулятор у ~/.cache/firebase
   (кладе `firebase setup:emulators:firestore`). Немає — чесно
   кажемо «пропущено» й не падаємо.

   node --experimental-strip-types --import ./tools/ts-resolve-register.mjs tools/rules-check.mjs
   ============================================================ */

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildOrder, withoutDiscount, withoutShipping } from '../lib/order.ts';
import { orderDoc, withoutSplit, writeOrderDoc } from '../lib/order-doc.ts';
import { t } from '../lib/i18n.ts';

function skip(why) {
  console.log('ПРОПУЩЕНО: ' + why + '. Правила НЕ перевірено.');
  process.exit(0);
}

const java = [
  process.env.JAVA_HOME && join(process.env.JAVA_HOME, 'bin/java'),
  '/Applications/Android Studio.app/Contents/jbr/Contents/Home/bin/java',
  'java'
].filter(Boolean).find((x) => spawnSync(x, ['-version'], { stdio: 'ignore' }).status === 0);
if (!java) skip('немає Java');

const box = join(homedir(), '.cache/firebase/emulators');
const jar = (existsSync(box) ? readdirSync(box) : [])
  .filter((x) => /^cloud-firestore-emulator-.*\.jar$/.test(x)).sort().pop();
if (!jar) skip('немає емулятора Firestore у ' + box);

/* ---------- Емулятор ---------- */

const port = await new Promise((done) => {
  const probe = createServer().listen(0, '127.0.0.1', () => {
    const { port: free } = probe.address();
    probe.close(() => done(free));
  });
});
const PROJECT = 'demo-reyter-rules';
const HOST = `http://127.0.0.1:${port}`;
const BASE = `${HOST}/v1/projects/${PROJECT}/databases/(default)/documents/`;

// у тимчасовій теці: емулятор пише поруч свій журнал
const child = spawn(java, ['-jar', join(box, jar), '--host=127.0.0.1', '--port=' + port, '--project_id=' + PROJECT], {
  cwd: tmpdir(), stdio: ['ignore', 'pipe', 'pipe']
});
let log = '';
child.stdout.on('data', (d) => (log += d));
child.stderr.on('data', (d) => (log += d));
process.on('exit', () => child.kill());
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(1));

let up = false;
for (let i = 0; i < 120 && !up; i++) {
  await new Promise((r) => setTimeout(r, 250));
  up = await fetch(HOST).then((r) => r.ok, () => false);
}
if (!up) {
  console.log('✗ емулятор не піднявся\n' + log.slice(-800));
  process.exit(1);
}

async function loadRules(content) {
  const r = await fetch(`${HOST}/emulator/v1/projects/${PROJECT}:securityRules`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ rules: { files: [{ name: 'firestore.rules', content }] } })
  });
  if (!r.ok) throw new Error('правила не завантажились: ' + (await r.text()).slice(0, 400));
}

const wrap = (v) =>
  v === null ? { nullValue: null }
  : typeof v === 'boolean' ? { booleanValue: v }
  : typeof v === 'number' ? (Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v })
  : Array.isArray(v) ? { arrayValue: { values: v.map(wrap) } }
  : v instanceof Date ? { timestampValue: v.toISOString() }
  : typeof v === 'object' ? { mapValue: { fields: fieldsOf(v) } }
  : { stringValue: String(v) };
const fieldsOf = (o) => Object.fromEntries(Object.entries(o).map(([k, x]) => [k, wrap(x)]));

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function tokenFor(uid, email) {
  const now = Math.floor(Date.now() / 1000);
  return b64({ alg: 'none', typ: 'JWT' }) + '.' + b64({
    iss: 'https://securetoken.google.com/' + PROJECT, aud: PROJECT, iat: now, exp: now + 3600,
    auth_time: now, sub: uid, user_id: uid, email, email_verified: true,
    firebase: { identities: {}, sign_in_provider: 'password' }
  }) + '.';
}

async function send(method, path, doc, token) {
  const r = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: JSON.stringify({ fields: fieldsOf(doc) })
  });
  if (r.ok) return;
  /* Відмова — 403. Усе інше означало б, що зламалась сама
     перевірка, і видавати це за «відхилено» не можна. */
  if (r.status !== 403) throw new Error(path + ': ' + r.status + ' ' + (await r.text()).slice(0, 300));
  throw Object.assign(new Error('відхилено'), { code: 'permission-denied' });
}
const seed = (path, doc) => send('PATCH', path, doc, 'owner'); // «owner» обходить правила

/* ---------- Дані ---------- */

const rules = readFileSync(new URL('../../firebase/firestore.rules', import.meta.url), 'utf8');
await loadRules(rules);

const mail = 'member@example.com';
const day = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
await seed('settings/public', {
  loyalty: { levels: [{ percent: 0 }, { percent: 4 }, { percent: 8 }, { percent: 15 }] }
});
await seed('loyalty/' + mail, { who: mail, points: 9000, level: 3 });
await seed('promos/TEN', { active: true, type: 'percent', value: 10, scope: 'all', startsAt: day(-1), endsAt: day(1) });
await seed('promos/SOON', { active: true, type: 'percent', value: 10, scope: 'all', startsAt: day(1), endsAt: day(2) });

const c = { products: [{ id: 'P1', name: 'Боксери', price: 1000, category: 'boxers' }], categories: [{ id: 'boxers', title: 'Боксери' }] };
const customer = { name: 'Тест', phone: '+380670000000', email: mail, freeFrom: 0 };

/** Замовлення на 1000 грн так, як його складає CheckoutForm. */
function make({ promo = 0, code = '', loyalty = 0, level = 0, shipping = 0 }) {
  return buildOrder({
    c, customer, shipping, t, now: new Date(),
    lines: [{ id: 'P1', size: 'M', qty: 1 }],
    subtotal: 1000, discount: promo + loyalty, promoCode: code,
    promoOff: promo, loyaltyOff: loyalty, loyaltyLevel: level
  });
}

const member = tokenFor('u1', mail);
const add = (token) => (doc) => send('POST', 'orders', { ...doc, created: new Date() }, token).then(() => 'id');
const passes = (job) => job.then(() => true, (e) => {
  if (e.code === 'permission-denied') return false;
  throw e;
});

let failed = 0;
async function check(name, want, job) {
  const got = await passes(job);
  if (got !== want) failed++;
  console.log((got === want ? '✓ ' : '✗ ') + name + ' — ' + (got ? 'прийнято' : 'відхилено'));
}

const docOf = (order, guest) => orderDoc(order, { uid: guest ? null : 'u1', userEmail: mail, trackKey: 'k' });
const cases = {
  'гість без знижки': [make({}), true],
  'гість, код −100': [make({ promo: 100, code: 'TEN' }), true],
  'учасник без знижки': [make({ level: 3 })],
  'рівень −80 без коду': [make({ loyalty: 80, level: 3 })],
  'код −100 без рівня': [make({ promo: 100, code: 'TEN', level: 3 })],
  'код −100 і рівень −80 разом': [make({ promo: 100, code: 'TEN', loyalty: 80, level: 3 })],
  'рівень −80 і доставка 90 у сумі': [make({ loyalty: 80, level: 3, shipping: 90 })],
  'код, рівень і доставка в сумі': [make({ promo: 100, code: 'TEN', loyalty: 80, level: 3, shipping: 90 })]
};

/* ---------- Чинні правила ---------- */

console.log('\nПРАВИЛА З РЕПОЗИТОРІЮ (один запис, без повтору)');
for (const [name, [order, guest]] of Object.entries(cases))
  await check(name, true, add(guest ? '' : member)(docOf(order, guest)));

const paid = make({ loyalty: 80, level: 3, shipping: 90 });
await check('повтор без доставки: суму перераховано', true, add(member)(docOf(withoutShipping(paid, '≈90 грн', t))));

/* Знижку відхилено — рятує лише повтор без неї, доставка ні до чого */
const greedy = make({ loyalty: 300, level: 3, shipping: 90 });
const used = make({ promo: 100, code: 'SOON', shipping: 90 });
for (const [name, order] of [['завелика знижка рівня', greedy], ['код, якого база не визнає', used]]) {
  await check(name, false, writeOrderDoc(add(member), docOf(order)));
  await check(name + ', повтор без доставки', false, writeOrderDoc(add(member), docOf(withoutShipping(order, '', t))));
  await check(name + ', повтор без знижки', true, writeOrderDoc(add(member), docOf(withoutDiscount(order, 790, t))));
}

console.log('\nЯК БУЛО — ці відмови й губили замовлення');
await check('рівень −80, трьох полів немає', false, add(member)(withoutSplit(docOf(cases['рівень −80 без коду'][0]))));
await check('код і рівень, трьох полів немає', false, add(member)(withoutSplit(docOf(cases['код −100 і рівень −80 разом'][0]))));
await check('повтор: shipping 0, а в сумі доставка лишилась', false, add(member)(docOf({ ...paid, shipping: 0 })));

console.log('\nПРАВИЛА НЕ ПОСЛАБИЛИСЬ');
await check('знижка більша за рівень', false, add(member)(docOf(make({ loyalty: 300, level: 3 }))));
await check('знижка рівня в гостя', false, add('')(docOf(make({ loyalty: 80, level: 3 }), true)));
await check('код, який почнеться завтра', false, add(member)(docOf(make({ promo: 100, code: 'SOON' }))));

/* ---------- Старі правила ----------
   Які опубліковані насправді, ми не знаємо. Найгірший випадок —
   правила, що трьох полів ще не знають: кожне замовлення мусить
   пройти з другої спроби. */

const before = rules.replace(/'promoOff', 'loyaltyOff', 'loyaltyLevel',/, '');
if (before === rules) throw new Error('у правилах не знайдено переліку трьох полів — онови перевірку');
await loadRules(before);

console.log('\nСТАРІ ПРАВИЛА (трьох полів не знають)');
const [plain] = cases['код −100 без рівня'];
await check('код −100, один запис', false, add(member)(docOf(plain)));
await check('код −100, із повтором', true, writeOrderDoc(add(member), docOf(plain)));
await check('повтор без знижки, із нотаткою', true, writeOrderDoc(add(member), docOf(withoutDiscount(greedy, 790, t))));
await check('гість без знижки, із повтором', true, writeOrderDoc(add(''), docOf(cases['гість без знижки'][0], true)));

console.log(failed ? `\nрозбіжностей: ${failed}` : '\nусе гаразд');
process.exit(failed ? 1 : 0);
