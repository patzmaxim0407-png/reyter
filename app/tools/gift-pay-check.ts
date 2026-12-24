/* ============================================================
   Перевірка оплати сертифікатом
   ------------------------------------------------------------
   Розрахунок, розбір єдиного поля, номери, відповіді воркера, що
   лягає в замовлення і що шле повторна оплата. Без мережі: воркер
   тут — модель реєстру з розділу 5 специфікації.

   node --experimental-strip-types --no-warnings --import ./tools/ts-resolve-register.mjs tools/gift-pay-check.ts
   ============================================================ */

import { onlineStatus, trackerHint, trackerSteps } from '../lib/account.ts';
import * as C from '../lib/gift-checkout.ts';
import { giftItems } from '../lib/gift.ts';
import { LANGS, t as ui } from '../lib/i18n.ts';
import { loyaltyTerms } from '../lib/loyalty-terms.ts';
import { orderDoc } from '../lib/order-doc.ts';
import { orderNumber, withoutShipping, type Order } from '../lib/order.ts';
import { payCreate, type PayInvoice } from '../lib/pay.ts';

let failed = 0;
function ok(name: string, cond: boolean, extra = '') {
  if (!cond) failed++;
  console.log(`${cond ? '✓' : '✗'} ${name}${extra ? ' — ' + extra : ''}`);
}
function same(name: string, got: unknown, want: unknown) {
  const a = JSON.stringify(got);
  const b = JSON.stringify(want);
  ok(name, a === b, a === b ? '' : `маємо ${a}, а мало бути ${b}`);
}
const t = (k: string) => ui(k, 'uk');
const A = 'RG-4K7PM-9QXTD';
const B = 'RG-22222-33333';

/* ---------- Єдине поле ---------- */

same('поле: сертифікат', C.readCode(' rg 4k7pm 9qxtd '), { kind: 'gift', code: A });
same('поле: недописаний сертифікат не йде в промокоди', C.readCode('RG-4K7PM'), { kind: 'gift', code: '' });
same('поле: промокод', C.readCode(' xmas 10 '), { kind: 'promo', code: 'XMAS10' });
same('поле: коротке RG — ще промокод', C.readCode('RG10'), { kind: 'promo', code: 'RG10' });
same('поле: порожнє', C.readCode('   '), null);
same('незнайома причина — технічна, а не «немає такого»', C.giftReasonKey('teapot'), 'giftpay.offline');
for (const r of ['shape', 'missing', 'blocked', 'empty', 'offline', 'retry', 'old', 'spent', 'changed']) {
  for (const lang of LANGS) {
    const text = ui('giftpay.' + r, lang);
    ok(`текст ${r} (${lang})`, text !== 'giftpay.' + r && text.length > 15);
  }
}

/* ---------- Розрахунок ---------- */

same('частково', C.giftSplit(1000, 0, { left: 700 }), { off: 700, due: 300, after: 0 });
same('повністю, решта лишається', C.giftSplit(1000, 0, { left: 1500 }), { off: 1000, due: 0, after: 500 });
same('рівно', C.giftSplit(1000, 0, { left: 1000 }), { off: 1000, due: 0, after: 0 });
same('доставку сертифікат не покриває', C.giftSplit(1000, 80, { left: 5000 }), { off: 1000, due: 80, after: 4000 });
same('товар за нуль — списувати нічого', C.giftSplit(0, 80, { left: 500 }), { off: 0, due: 80, after: 500 });
const quote = { goods: 1000, shipping: 0, off: 700, due: 370 };
same('названа воркером сума діє', C.giftSplit(1000, 0, { left: 700, quote }).due, 370);
same('і не діє, щойно кошик інший', C.giftSplit(900, 0, { left: 700, quote }).due, 200);
same('і щойно інша доставка', C.giftSplit(1000, 80, { left: 700, quote }).due, 380);

/* ---------- Відповідь воркера ---------- */

const bill = (x: Partial<PayInvoice>): PayInvoice => ({
  ok: true, invoiceId: 'inv', pageUrl: 'https://bank/inv', amount: 0, error: '', paid: false, ...x
});
const gift = { code: A, left: 700 };
const seen = { goods: 1000, shipping: 0, gift };
const verdict = (x: Partial<PayInvoice>, s = seen) => C.giftVerdict(bill(x), s);
const paid = (off: number, left: number) => ({ paid: true, invoiceId: '', pageUrl: '', gift: { code: A, off, left } });

same('збіглось — пишемо', verdict({ amount: 300, gift: { code: A, off: 700, left: 0 } }), { do: 'write', off: 700, left: 0 });
same('списалось менше — питаємо', verdict({ amount: 600, gift: { code: A, off: 400, left: 0 } }),
  { do: 'ask', gift: { code: A, left: 400 } });
same('off той самий, а рахунок більший — теж питаємо', verdict({ amount: 370, gift: { code: A, off: 700, left: 0 } }),
  { do: 'ask', gift: { code: A, left: 700, quote: { goods: 1000, shipping: 0, off: 700, due: 370 } } });
same('старий воркер: рахунок на повну суму', verdict({ amount: 1000 }), { do: 'old' });
same('відповідь про чужий код', verdict({ amount: 300, gift: { code: B, off: 700, left: 0 } }), { do: 'old' });
same('немає звʼязку', verdict({ ok: false }), { do: 'fail' });
same('ok без сторінки банку', verdict({ pageUrl: '', amount: 300, gift: { code: A, off: 700, left: 0 } }), { do: 'fail' });
same('сертифікат відмовив', verdict({ ok: false, giftError: true, reason: 'empty' }), { do: 'drop' });
same('збій реєстру чи банку сертифіката не знімає', verdict({ ok: false, giftError: true, reason: 'off' }), { do: 'off' });
same('промокод закрив усе — off нуль, але це успіх', verdict(paid(0, 700), { ...seen, goods: 0 }), { do: 'write', off: 0, left: 700 });
same('причина — словами воркера', C.giftRefusal({ reason: 'empty', error: 'Саме оплачують' }, 'uk'), 'Саме оплачують');
same('англійською — своя', C.giftRefusal({ reason: 'empty', error: 'Саме оплачують' }, 'en'), ui('giftpay.empty', 'en'));
same('номер зайнятий', verdict({ ok: false, giftError: true, reason: 'num' }), { do: 'num' });
same('номер уже оплачено — він чужий', verdict({ ok: false, paidAlready: true }), { do: 'num' });
const full = { goods: 1000, shipping: 0, gift: { code: A, left: 5000 } };
same('закрито повністю', verdict(paid(1000, 4000), full), { do: 'write', off: 1000, left: 4000 });
same('списано за дешевший кошик — не віддаємо різницю', verdict(paid(600, 4400), full), { do: 'spent', off: 600 });
same('доставку додали після списання', verdict(paid(1000, 4000), { ...full, shipping: 80 }), { do: 'spent', off: 1000 });
{
  const v = verdict({ amount: 370, gift: { code: A, off: 700, left: 0 } });
  ok('друге натискання з новою сумою проходить', v.do === 'ask' &&
    verdict({ amount: 370, gift: { code: A, off: 700, left: 0 } }, { ...seen, gift: v.gift }).do === 'write');
}

/* ---------- Реєстр і загублена відповідь ---------- */

/** Модель hold: списання за номером, повтор нічого не додає. */
function ledger(nominal: number) {
  const rows = new Map<string, { code: string; off: number; spent: boolean }>();
  const left = () => nominal - [...rows.values()].reduce((n, r) => n + r.off, 0);
  let invoices = 0;
  return {
    rows,
    left,
    hold(num: string, code: string, want: number, shipping = 0): PayInvoice {
      const was = rows.get(num);
      if (was && was.code !== code) return bill({ ok: false, giftError: true, reason: 'num' });
      if (!was?.spent) {
        rows.delete(num);
        const off = Math.min(want, left());
        rows.set(num, { code, off, spent: off === want && !shipping });
      }
      const r = rows.get(num)!;
      return r.spent
        ? bill(paid(r.off, left()))
        : bill({ invoiceId: 'inv' + ++invoices, amount: want - r.off + shipping, gift: { code, off: r.off, left: left() } });
    }
  };
}
const LOST = bill({ ok: false, invoiceId: '', pageUrl: '' });
let seq = 0;
const newNum = () => 'R-261224-' + (10000 + ++seq);

/** Сховище вкладки. */
function tab() {
  const box = new Map<string, string>();
  return { getItem: (k: string) => box.get(k) ?? null, setItem: (k: string, v: string) => void box.set(k, v) };
}

for (const [name, goods, nominal] of [['повне', 1000, 5000], ['часткове', 1000, 700]] as const) {
  const reg = ledger(nominal);
  const store = tab();
  const attempt = (lose: boolean) =>
    C.giftBill({
      goods, shipping: 0, gift: { code: A, left: nominal },
      memo: C.giftTryRead(store),
      save: (m) => C.giftTrySave(m, store),
      newNum,
      create: async (num) => {
        const r = reg.hold(num, A, goods);
        return lose ? LOST : r;
      }
    });
  const first = await attempt(true);
  same(`${name}: відповідь загубилась — не пишемо`, first.verdict.do, 'fail');
  // нове читання зі сховища — те саме, що перезавантаження сторінки
  const second = await attempt(false);
  same(`${name}: повтор проходить`, second.verdict.do, 'write');
  same(`${name}: номер той самий`, second.num, first.num);
  same(`${name}: списано раз`, [reg.rows.size, reg.left()], [1, nominal - Math.min(goods, nominal)]);
}

same('після збою списане лишається нашим', C.giftUsable(4000, { ok: true, paid: true, amount: 0, gift: { off: 1000 } }), 5000);
same('ще не списане вже є в залишку', C.giftUsable(700, { ok: true, paid: false, amount: 0, gift: { off: 700 } }), 700);
same('оплачене карткою — вже інше замовлення', C.giftUsable(0, { ok: true, paid: true, amount: 300, gift: { off: 700 } }), 0);
same('реєстр мовчить', C.giftUsable(0, { ok: false, paid: false, amount: 0 }), 0);

/* ---------- Номери й рахунки ---------- */
{
  const reg = ledger(5000);
  reg.hold('R-261224-55555', B, 100);
  const nums = ['R-261224-55555', 'R-261224-66666'];
  const memo: C.GiftTry = { nums: {}, previous: [] };
  const r = await C.giftBill({
    goods: 1000, shipping: 0, gift: { code: A, left: 4900 }, memo, save() {},
    newNum: () => nums.shift()!, create: async (num) => reg.hold(num, A, 1000)
  });
  same('зайнятий номер міняємо самі', [r.num, r.verdict.do], ['R-261224-66666', 'write']);
}
{
  let calls = 0;
  const r = await C.giftBill({
    goods: 1000, shipping: 0, gift, memo: { nums: {}, previous: [] }, save() {}, newNum,
    create: async () => (calls++, bill({ ok: false, giftError: true, reason: 'num' }))
  });
  same('і не без кінця', [calls, r.verdict.do], [2, 'fail']);
}
{
  const memo: C.GiftTry = { nums: {}, previous: [] };
  const sent: string[][] = [];
  const answers = [bill({ invoiceId: 'full', amount: 1000 }), bill({ invoiceId: 'new', amount: 300, gift: { code: A, off: 700, left: 0 } })];
  const run = () => C.giftBill({
    goods: 1000, shipping: 0, gift, memo, save() {}, newNum,
    create: async (_n, previous) => (sent.push(previous), answers.shift()!)
  });
  same('старий воркер — не успіх', (await run()).verdict.do, 'old');
  await run();
  same('його рахунок гасимо наступним запитом', sent, [[], ['full']]);
  memo.nums[B] = 'R-261224-77777';
  C.giftTryDone(memo, A);
  same('записане замовлення звільняє лише свій номер', memo, { nums: { [B]: 'R-261224-77777' }, previous: [] });
}
same('криве сховище не валить форму', C.giftTryRead({ getItem: () => '{"nums":{"x":1},"previous":"a"}', setItem() {} }), { nums: {}, previous: [] });
ok('номер із сертифікатом — пʼять цифр', /^R-\d{6}-\d{5}$/.test(orderNumber(new Date(), undefined, { digits: 5 })));
ok('звичайний — три', /^R-\d{6}-\d{3}$/.test(orderNumber(new Date())));

/* ---------- Що лягає в замовлення ---------- */

const item = { id: 'A1', name: 'Боксери', category: 'Боксери', size: 'M', qty: 2, price: 500 };
const plain: Order = {
  num: 'R-261224-111', date: '2026-12-24T10:00:00.000Z', items: [item], subtotal: 1000, discount: 100,
  promoCode: 'XMAS10', promoOff: 100, loyaltyOff: 0, loyaltyLevel: 0, shipping: 80, total: 980,
  customer: { name: 'Олена', phone: '+380501112233', email: 'a@b.co' } as Order['customer']
};
const mine = C.withGift(plain, 'R-261224-12345', { code: A, off: 700 }, t);
same('у customer.gift — код і off воркера', mine.customer.gift, { code: A, off: 700 });
same('сума замовлення повна', [mine.total, mine.discount], [980, 100]);
ok('текст знає новий номер і доплату', !!mine.message?.includes('R-261224-12345') &&
  mine.message.includes(A) && /До сплати: 280 грн/.test(mine.message));
ok('початкове замовлення не зачеплено', !plain.customer.gift && plain.num === 'R-261224-111');
{
  const again = withoutShipping(mine, '', t);
  same('повтор без доставки береже сертифікат', again.customer.gift, { code: A, off: 700 });
  const doc = orderDoc(again as never);
  same('і в документі теж', (doc.customer as Order['customer']).gift, { code: A, off: 700 });
  ok('нового поля верхнього рівня немає', !('gift' in doc));
}
ok('нульового списання в замовленні немає', !C.withGift(plain, 'R-1', { code: A, off: 0 }, t).customer.gift);

/* ---------- Повторна оплата ---------- */

const ctx = { lang: 'uk' as const, idToken: 'tok', previous: ['old'] };
async function sentBy(input: Parameters<typeof payCreate>[1]) {
  let body: Record<string, unknown> = {};
  const real = globalThis.fetch;
  globalThis.fetch = (async (_u: string, init: RequestInit) => {
    body = JSON.parse(String(init.body));
    return new Response('{"ok":false}');
  }) as typeof fetch;
  await payCreate('https://worker.test', input);
  globalThis.fetch = real;
  return body;
}
{
  const o = C.payAgainOrder({ ...plain, loyaltyOff: 40 });
  const body = await sentBy(C.payAgainInput(o, ctx));
  same('звичайне: усе для тієї самої суми',
    [body.promo, body.shipping, body.idToken, body.loyalty, body.previousInvoiceIds, body.items],
    ['XMAS10', 80, 'tok', true, ['old'], [{ id: 'A1', size: 'M', qty: 2 }]]);
  ok('звичайне: про сертифікат ані слова', !('gift' in body));
  same('відмовлену знижку рівня не нав’язуємо', (await sentBy(C.payAgainInput(C.payAgainOrder({ ...plain }), ctx))).loyalty, false);
}
{
  const o = C.payAgainOrder({ ...mine });
  same('із сертифікатом: видно, скільки доплатити', [o.total, o.due], [980, 280]);
  same('із сертифікатом: код іде у запит', (await sentBy(C.payAgainInput(o, ctx))).gift, A);
  ok('без сертифіката — на вибір', !('gift' in (await sentBy(C.payAgainInput(o, { ...ctx, skipGift: true })))));
}
{
  const o = C.payAgainOrder({
    num: 'G-261224-48213', items: giftItems(1000, 'print'), total: 1180, shipping: 80, promoCode: 'X',
    customer: { email: 'a@b.co', giftBuy: { nominal: 1000, kind: 'print', toName: 'Олена' } }
  });
  const body = await sentBy(C.payAgainInput(o, ctx));
  same('купівля: лише номер', [body.orderNum, body.items, body.promo, body.shipping, body.idToken, 'gift' in body],
    ['G-261224-48213', [], '', 0, '', false]);
}
same('брудний документ не валить кабінет', C.payAgainOrder({ items: 'x', customer: null }).items, []);

const again = (x: Partial<PayInvoice>, sum = 300, card = true) => C.payAgainVerdict(bill(x), sum, card);
same('повтор: та сама сума — у банк', again({ amount: 300, gift: { code: A, off: 700, left: 0 } }), 'go');
same('повтор: інша сума — спершу спитати', again({ amount: 500, gift: { code: A, off: 500, left: 0 } }), 'ask');
same('повтор: старий воркер', again({ amount: 1000 }), 'old');
same('повтор: сертифікат відмовив', again({ ok: false, giftError: true, reason: 'empty' }), 'nogift');
same('повтор: технічний збій — ще раз, а не повна сума', again({ ok: false, giftError: true, reason: 'off' }), 'fail');
same('повтор: уже оплачено', again({ ok: false, paidAlready: true }), 'paid');
same('повтор: усе закрив сертифікат', again({ paid: true, pageUrl: '', gift: { code: A, off: 1000, left: 0 } }, 0), 'paid');
same('повтор: списав менеджер — суму спершу показуємо', again({ amount: 300, gift: { code: '', off: 700, left: 0 } }, 1000, false), 'ask');
same('повтор: немає звʼязку', again({ ok: false, pageUrl: '' }), 'fail');
same('повтор без сертифіката на повну суму', again({ amount: 1000 }, 1000, false), 'go');

/* ---------- Кабінет і умови ---------- */

same('електронний: три кроки', trackerSteps('confirmed', t, true).map((s) => s.id), ['new', 'confirmed', 'done']);
same('електронний: «Відправлено» — ще не крок назад', [onlineStatus('shipped'), trackerSteps('shipped', t, true)[1].current], ['confirmed', true]);
ok('електронний: жодної посилки', ['new', 'confirmed', 'packing', 'shipped', 'done'].every((s) => !/посилк|накладн/i.test(trackerHint(s, t, true))));
same('звичайний крокомір той самий', [trackerSteps('shipped', t).length, trackerHint('shipped', t)], [5, t('st.shippedHint')]);
for (const lang of LANGS) {
  ok(`умови лояльності кажуть про сертифікат (${lang})`,
    loyaltyTerms(lang).some((x) => /сертифікат|gift card/i.test(x.title) && x.body.length === 2));
}

console.log(failed ? `\n${failed} ✗` : '\nусе гаразд');
process.exit(failed ? 1 : 0);
