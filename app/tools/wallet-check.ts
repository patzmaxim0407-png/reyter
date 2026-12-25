/* ============================================================
   Перевірка: сертифікати покупця в кабінеті й оформленні
   ------------------------------------------------------------
   Хто що бачить, коли люди міняються, відповіді запізнюються, а
   воркер мовчить, старий або каже дурниці. Без мережі: fetch і
   вхід підмінені.

   node --experimental-strip-types --no-warnings --import ./tools/ts-resolve-register.mjs tools/wallet-check.ts
   ============================================================ */

import { giftCreate, giftKeep, giftMine, type GiftKept, type GiftMine, type WalletCert } from '../lib/gift-api.ts';
import * as W from '../lib/wallet.ts';

let failed = 0;
function same(name: string, got: unknown, want: unknown) {
  const a = JSON.stringify(got);
  const b = JSON.stringify(want);
  if (a !== b) failed++;
  console.log(`${a === b ? '✓' : '✗'} ${name}${a === b ? '' : ` — маємо ${a}, а мало бути ${b}`}`);
}

const cert = (n: string, more: Partial<WalletCert> = {}): WalletCert => ({
  code: `RG-${n.repeat(5)}-${n.repeat(5)}`, nominal: 1000, left: 1000, state: 'active', toName: 'Олена', kind: 'online', paid: 1, mine: true, ...more
});
const A = cert('A');
const C = cert('C');
const codes = (s: { certs: WalletCert[] | null }) => s.certs?.map((c) => c.code[3]).join('') ?? null;

/* ---------- Картки ---------- */

const many = [
  cert('A', { left: 0, paid: 9 }), cert('C', { state: 'blocked', paid: 8 }), cert('D', { left: 300, paid: 2 }),
  cert('E', { left: 700, paid: 1 }), cert('F', { paid: 5, mine: false })
];
same('порядок: діючі новіші, витрачені, закриті', codes({ certs: W.walletSort(many) }), 'FDEAC');
same('шапка: лише свої діючі', [W.walletMine(many), W.walletMine(null)], [
  { count: 2, left: W.walletOffer(many).reduce((sum, c) => sum + c.left, 0) },
  { count: 0, left: 0 }
]);
{
  const [mine, his] = [A.code, C.code];
  const text = `Замовлення\n🎁 Сертифікат ${his}: −820 грн, раніше ${mine}`;
  same('чужий код: лише три останні знаки', W.walletHide(text, [A]), text.replace(his, 'RG-…CCC'));
  same('свій — повністю', W.walletHide(mine, [A]), mine);
  same('список у дорозі або не прийшов: не показуємо жодного', [W.walletHide(mine, null), W.walletHide(his, [])], ['RG-…AAA', 'RG-…CCC']);
}
same('лист ще раз: пішов, забагато, решта', await Promise.all([
  W.mailSent(async () => {}),
  W.mailSent(() => Promise.reject(Object.assign(new Error(), { code: 'auth/too-many-requests' }))),
  W.mailSent(() => Promise.reject(Object.assign(new Error(), { code: 'auth/network-request-failed' }))),
  W.mailSent(() => Promise.reject(null))
]), ['', 'often', 'off', 'off']);
same('в оформленні: лише свої з грішми, більший перший', codes({ certs: W.walletOffer(many) }), 'ED');
same('покриває частину', W.walletCover({ left: 300 }, 1000), { off: 300, rest: 0, due: 700 });
same('покриває все', W.walletCover({ left: 1000 }, 700), { off: 700, rest: 300, due: 0 });
same('кошик без суми', W.walletCover({ left: 300 }, NaN), { off: 0, rest: 300, due: 0 });

/* ---------- Відповідь воркера ---------- */

const URL_ = 'https://worker.test';
let sent: Record<string, unknown> = {};
const answer = (body: unknown, status = 200) => {
  globalThis.fetch = (async (_: unknown, init: RequestInit) => {
    sent = JSON.parse(String(init.body));
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  }) as typeof fetch;
};
const mine = (idToken = 't') => giftMine(URL_, { idToken, phone: '+380671112233' });

answer({ ok: true, verified: true, certs: [{ ...A, buyer: 'чуже', invoice: 'x' }], hint: 'phone' });
same('чесна відповідь, чужі поля не проходять', await mine(), { ok: true, verified: true, certs: [A], hint: 'phone', reason: '' });
same('запит', sent, { type: 'gift-mine', idToken: 't', phone: '+380671112233' });
same('без входу кодам не віримо', (await mine('')).certs, []);

const bad: [string, unknown][] = [
  ['залишок більший за номінал', { ...A, left: 5000 }], ['відʼємний залишок', { ...A, left: -1 }], ['сума рядком', { ...A, left: '1000' }],
  ['безкінечність', { ...A, nominal: 1e999 }], ['номінал нуль', { ...A, nominal: 0, left: 0 }], ['не код', { ...A, code: '<b>RG</b>' }],
  ['код обʼєктом', { ...A, code: {} }], ['невідомий стан', { ...A, state: 'waiting' }], ['невідомий вид', { ...A, kind: 'gold' }], ['порожньо', null]
];
for (const [name, row] of bad) {
  answer({ ok: true, verified: true, certs: [row, C], hint: '' });
  same(`ворожа картка: ${name}`, codes(await mine()), 'C');
}
answer({ ok: true, verified: 'true', certs: [{ ...A, mine: 'true', toName: {}, paid: 'вчора' }, A], hint: '<b>' });
same('решта полів — лише своїх типів, двійник один', await mine(), { ok: true, verified: false, certs: [{ ...A, mine: false, toName: '', paid: 0 }], hint: '', reason: '' });
for (const [name, body, status, want] of [
  ['certs не список', { ok: true, certs: {} }, 200, 'off'], ['не JSON', '<html>', 502, 'off'], ['null', 'null', 200, 'off'],
  ['auth', { ok: false, reason: 'auth' }, 200, 'auth'], ['often', { ok: false, reason: 'often' }, 429, 'often'], ['off', { ok: false, reason: 'off' }, 200, 'off'],
  ['невідома причина', { ok: false, reason: 'xyz' }, 200, 'off'], ['старий воркер', { ok: false, error: 'Порожнє замовлення' }, 400, 'old']
] as const) {
  answer(body, status);
  same(`відмова: ${name}`, (await mine()).reason, want);
}
globalThis.fetch = ((_: unknown, init: RequestInit) =>
  new Promise((_ok, no) => init.signal?.addEventListener('abort', () => no(new Error('abort'))))) as typeof fetch;
same('воркер завис: довше межі не чекаємо', (await giftMine(URL_, { idToken: 't' }, 30)).reason, 'off');
same('і додавання теж', (await giftKeep(URL_, { idToken: 't', code: A.code }, 30)).reason, 'off');

answer({ ok: true, cert: A });
same('додали', await giftKeep(URL_, { idToken: 't', code: A.code }), { ok: true, cert: A, reason: '' });
same('відповіли про інший код', (await giftKeep(URL_, { idToken: 't', code: C.code })).reason, 'off');
answer({ ok: false, reason: 'missing' });
same('коду немає', (await giftKeep(URL_, { idToken: 't', code: A.code })).reason, 'missing');

const buy = { orderNum: 'G-1', nominal: 1000, kind: 'online', toName: 'О', who: 'self', shipping: 0, buyer: { name: '', phone: '', email: '' }, delivery: '' } as const;
answer({ ok: false });
await giftCreate(URL_, { ...buy, idToken: 'tok' });
same('купівля: токен іде', sent.idToken, 'tok');
await giftCreate(URL_, buy);
same('купівля гостя: поля немає', 'idToken' in sent, false);

/* ---------- Хто на сторінці ---------- */

const NO: GiftMine = { ok: false, verified: false, certs: [], hint: '', reason: 'off' };
const yes = (certs: WalletCert[], more: Partial<GiftMine> = {}): GiftMine => ({ ok: true, verified: true, certs, hint: '', reason: '', ...more });
const NOBODY = { phone: '', email: '' };
const tick = () => new Promise((r) => setTimeout(r, 0));

/** Воркер, який відповідає, коли скажемо. */
function stand() {
  const asked: { idToken: string; phone: string; email: string; reply(r: GiftMine): Promise<void> }[] = [];
  const keeps: { idToken: string; code: string; reply(r: GiftKept): Promise<void> }[] = [];
  const wallet = W.createWallet({
    mine: (input) => new Promise((done) => asked.push({ ...input, reply: async (r) => { done(r); await tick(); } })),
    keep: (input) => new Promise((done) => keeps.push({ ...input, reply: async (r) => { done(r); await tick(); } }))
  });
  return { wallet, asked, keeps };
}
const person = (uid: string, emailVerified = true) => {
  const forced: boolean[] = [];
  return { uid, emailVerified, forced, getIdToken: async (force = false) => { forced.push(force); return uid + (force ? ':fresh' : ':old'); } };
};
const olena = person('olena');
const ihor = person('ihor');

{
  const { wallet, asked } = stand();
  same('вхід ще не зʼясовано: вантажимо, нікого не питаємо', [wallet.get().certs, asked.length], [null, 0]);
  wallet.set(null, NOBODY);
  await tick();
  same('гість без контактів: порожньо й без запиту', [wallet.get().certs, asked.length], [[], 0]);
  wallet.set(null, { phone: '+380671112233', email: '' });
  await tick();
  await asked[0].reply(yes([A], { hint: 'phone' }));
  same('гість: підказка є, кодів немає, хоч воркер і дав', [wallet.get().certs, wallet.get().hint, asked[0].idToken], [[], 'phone', '']);
  wallet.set(null, { phone: '', email: '' });
  same('стер телефон — підказка зникла', wallet.get().hint, '');
}
{
  const { wallet, asked } = stand();
  wallet.set(olena, NOBODY);
  await tick();
  await asked[0].reply(yes([A]));
  same('увійшла — картка є', codes(wallet.get()), 'A');
  wallet.set(null, NOBODY);
  same('вийшла — картки зникли одразу', [wallet.get().uid, codes(wallet.get())], ['', '']);

  wallet.set(olena, NOBODY);
  await tick();
  wallet.set(ihor, NOBODY);
  await tick();
  same('зайшов інший — вантажимо', [wallet.get().uid, wallet.get().certs], ['ihor', null]);
  await asked[1].reply(yes([A]));
  same('запізніла відповідь попередньої не показується', [wallet.get().uid, wallet.get().certs], ['ihor', null]);
  await asked[2].reply(yes([C]));
  same('своя — показується', [asked[2].idToken, codes(wallet.get())], ['ihor:old', 'C']);
}
{
  const { wallet, asked, keeps } = stand();
  wallet.set(olena, NOBODY);
  await tick();
  await asked[0].reply(yes([A]));
  const late = wallet.add(C.code);
  await tick();
  wallet.set(ihor, NOBODY);
  await tick();
  await keeps[0].reply({ ok: true, cert: C, reason: '' });
  same('додавала одна, а в кабінеті вже інша', [await late, wallet.get().uid, wallet.get().certs], ['off', 'ihor', null]);
}
{
  const { wallet, asked, keeps } = stand();
  wallet.set(olena, NOBODY);
  await tick();
  await asked[0].reply(yes([]));
  void wallet.retry();
  await tick();
  same('перепитування наявного не ховає', wallet.get().certs, []);
  same('недописаний код — без запиту', [await wallet.add('RG-22'), keeps.length], ['shape', 0]);
  const add = wallet.add(C.code.toLowerCase().replaceAll('-', ' '));
  await tick();
  await keeps[0].reply({ ok: true, cert: C, reason: '' });
  same('додали: картка одразу', [await add, keeps[0].code, codes(wallet.get())], ['', C.code, 'C']);
  await asked[1].reply(yes([]));
  same('відповідь, спитана до додавання, картки не зітре', codes(wallet.get()), 'C');
  await asked[2].reply(yes([C, A]));
  same('після додавання список перечитано', codes(wallet.get()), 'CA');
  void wallet.retry();
  await tick();
  await asked[3].reply(NO);
  same('невдале перепитування показаного не ховає', [codes(wallet.get()), wallet.get().fail], ['CA', false]);
  for (const reason of ['missing', 'blocked', 'empty', 'often', 'off'] as const) {
    const p = wallet.add(A.code);
    await tick();
    await keeps.at(-1)!.reply({ ok: false, cert: null, reason });
    same(`не додали: ${reason}`, await p, reason);
  }
}
{
  const { wallet, asked, keeps } = stand();
  wallet.set(olena, NOBODY);
  await tick();
  await asked[0].reply(NO);
  same('реєстр мовчить', [wallet.get().certs, wallet.get().fail], [null, true]);
  void wallet.retry();
  same('спробували ще раз — знову вантажимо', wallet.get().fail, false);
  await tick();
  await asked[1].reply(yes([A]));
  same('і завантажились', [codes(wallet.get()), wallet.get().fail], ['A', false]);
  void keeps;
}
{
  const { wallet, asked, keeps } = stand();
  wallet.set(olena, NOBODY);
  await tick();
  await asked[0].reply(NO);
  const p = wallet.add(C.code);
  await tick();
  await keeps[0].reply({ ok: true, cert: C, reason: '' });
  await p;
  await tick();
  await asked[1].reply(NO);
  same('додали, а решти так і не знаємо — кажемо про це', [codes(wallet.get()), wallet.get().fail], ['C', true]);
}
{
  const { wallet, asked } = stand();
  wallet.set(person('new', false), NOBODY);
  await tick();
  await asked[0].reply({ ...NO, reason: 'old' });
  same('старий воркер: кабінет як був, без нарікань', [wallet.get().certs, wallet.get().fail, wallet.get().verified], [[], false, true]);
}

/* ---------- Токен ---------- */

{
  const who = person('olena');
  const { wallet, asked } = stand();
  wallet.set(who, NOBODY);
  await tick();
  await asked[0].reply(yes([], { verified: false }));
  same('пошту щойно підтвердили: перепитали зі свіжим', [asked.length, asked[1]?.idToken, wallet.get().certs], [2, 'olena:fresh', null]);
  await asked[1].reply(yes([A]));
  same('і картки зʼявились', [codes(wallet.get()), wallet.get().verified], ['A', true]);
}
{
  const who = person('olena');
  const { wallet, asked } = stand();
  wallet.set(who, NOBODY);
  await tick();
  await asked[0].reply({ ...NO, reason: 'auth' });
  await asked[1].reply({ ...NO, reason: 'auth' });
  same('auth двічі: оновлюємо рівно раз і здаємось', [asked.length, who.forced, wallet.get().fail], [2, [false, true], true]);
}
{
  const who = person('new', false);
  const { wallet, asked } = stand();
  wallet.set(who, NOBODY);
  await tick();
  await asked[0].reply(yes([C], { verified: false }));
  same('пошта справді не підтверджена: зайвого запиту немає', [asked.length, wallet.get().verified, codes(wallet.get())], [1, false, 'C']);
}
{
  const { wallet, asked } = stand();
  wallet.set({ uid: 'x', emailVerified: true, getIdToken: () => Promise.reject(new Error('offline')) }, NOBODY);
  await tick();
  same('токена не дістати: кажемо, а не висимо', [asked.length, wallet.get().fail], [0, true]);
}
{
  const { wallet, asked } = stand();
  wallet.set(olena, { phone: '+380671112233', email: '' });
  await tick();
  await asked[0].reply(yes([A], { hint: 'phone' }));
  wallet.set(olena, { phone: '+380671112233', email: '' });
  await tick();
  same('те саме вдруге не питаємо', asked.length, 1);
  wallet.set(olena, { phone: '+380501112233', email: '' });
  await tick();
  same('інший телефон: підказка зникла, картки лишились', [asked.length, wallet.get().hint, codes(wallet.get())], [2, '', 'A']);
}

if (failed) {
  console.log(`\n${failed} перевірок не пройшло`);
  process.exit(1);
}
console.log('\nУсе гаразд');
