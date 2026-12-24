/* ============================================================
   Випробувальний стенд: сайт → база → воркер → банк → вебхук →
   подяка, усе на цьому компʼютері
   ------------------------------------------------------------
     cd app
     node tools/stand/run.mjs                 усі сценарії
     node tools/stand/run.mjs order unpaid    лише названі
       --phone | --wide   розмір екрана замість сценарного
       --fresh            перечитати живий каталог (інакше раз на добу)

   Код завершення: 0 — пройшло або «пропущено» (немає Java, емулятора
   чи Chrome), 1 — є ✗. Знімки й журнали — у теці, названій у кінці.

   Справжнє тут: код сайту (next dev), код воркера (workerd), правила
   бази, Chrome. Макети: Monobank, Нова Пошта, Telegram, Resend, Meta.
   З прода береться одне: опублікований каталог, публічним читанням.
   Будь-який запит на запис назовні скасовується й валить сценарій.

   НОВИЙ СЦЕНАРІЙ — файл у scenarios/: export default { title, size,
   run(s, t) }. Перед кожним база, банк і журнали порожні, браузер —
   нова людина. Код сертифікатів (worker/index.js, gifts.js) стенд
   підхоплює сам, щойно файли зʼявляться; ознака — s.worker.ledger.

   s.page — браузер. Текст шукається без огляду на регістр і пробіли,
   кожна дія чекає до 15 с і падає зі знімком екрана:
     open('/gift') · back() · url() · waitUrl('/thanks')
     click('Оплатити', { within: '.promo' }) · clickOn('.promo button')
     fill('#coName' | 'Підпис поля', 'текст') · select(поле, значення)
     pick('#coCity', 'Льв', 'Львів')            поле з підказками
     text('.sum') · money('.sum') → 1180 · has('…') → true/false
     waitText('…', мс) · waitGone('…') · storage('reyter:gift') · eval(js)
     size('phone' | 'wide') · shot('назва') · shotBoth('назва')
     errors — помилки консолі · blocked — скасовані сторонні читання
   s.db — база повз правила: get('orders/id') · list('orders')
     find('orders', 'num', 'R-…') · set('promos/X', {…})
   s.bank — банк. Рахунок шукається за invoiceId або номером замовлення:
     invoice(що) · byOrder(num) · pay(що) · fail(що, чому) · expire(що)
     refund(що, копійки) · hook(що) — надіслати вебхук ще раз
     knobs: refuse 'текст' — не давати рахунків; lose true | N — губити
       вебхуки; twice — слати двічі; hookDelay, settle, lag — мс затримки
       вебхука, обробки платежу й виписки; pageDelay — мс до сторінки рахунку
     calls — що просив воркер · hooks — як він приймав вебхуки
   s.telegram [{ chat, text, entities }] · s.mails [{ to, subject, html,
     text }] · s.meta — що пішло б назовні
   s.worker.ask({ type }) — запит повз сайт · .admin({ type }) — з ключем
     .out.fail.telegram = 1 — зламати наступне (ще resend, meta, firestore)
   s.product, s.products — товар для сценарію і весь каталог
   t.ok(що, правда?, пояснення) · t.eq(що, є, має бути)
   t.until(що, fn) — дочекатись і зарахувати · t.note(текст)
   Готові кроки покупця — scenarios/steps.mjs.
   ============================================================ */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { until } from './procs.mjs';
import { openStand, requirements } from './stand.mjs';

const LIMIT = 90_000;
const args = process.argv.slice(2);
const flags = args.filter((x) => x.startsWith('--'));
const known = readdirSync(join(import.meta.dirname, 'scenarios')).filter((x) => x.endsWith('.mjs') && x !== 'steps.mjs').map((x) => x.slice(0, -4)).sort();
const names = args.filter((x) => !x.startsWith('--'));
const wrong = [...names.filter((x) => !known.includes(x)), ...flags.filter((x) => !['--phone', '--wide', '--fresh'].includes(x))];
if (wrong.length) {
  console.log(`Не знаю: ${wrong.join(', ')}. Сценарії: ${known.join(', ')}`);
  process.exit(1);
}

const need = requirements();
if (need.missing.length) {
  console.log('пропущено: для стенда бракує —\n  ' + need.missing.join('\n  '));
  process.exit(0);
}

const seconds = (from) => ((Date.now() - from) / 1000).toFixed(1) + ' с';
let stand = null;
let failed = 0;

for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
  process.on(signal, () => {
    console.log('\nперервано, прибираю');
    void (stand ? stand.close() : Promise.resolve()).finally(() => process.exit(code));
  });
}

function checks() {
  const t = {
    bad: 0,
    ok(what, right, why = '') {
      console.log(`  ${right ? '✓' : '✗'} ${what}${right || !why ? '' : ' — ' + why}`);
      if (!right) t.bad += 1;
      return !!right;
    },
    eq: (what, is, must) => t.ok(what, is === must, `є ${JSON.stringify(is)}, має бути ${JSON.stringify(must)}`),
    async until(what, fn, timeout = 10_000) {
      const v = await until(what, fn, { timeout });
      t.ok(what, true);
      return v;
    },
    note: (text) => console.log('  · ' + text)
  };
  return t;
}

async function play(name) {
  const { default: scenario } = await import(`./scenarios/${name}.mjs`);
  const size = flags.includes('--phone') ? 'phone' : flags.includes('--wide') ? 'wide' : scenario.size;
  const from = Date.now();
  console.log(`\n${name} — ${scenario.title} [${size}]`);
  await stand.reset();
  const page = await stand.newPage({ size, name });
  const t = checks();
  let timer;
  try {
    await Promise.race([
      scenario.run({ ...stand, page }, t),
      new Promise((_, no) => {
        timer = setTimeout(() => no(new Error(`сценарій не вклався в ${LIMIT / 1000} с`)), LIMIT);
      })
    ]);
  } catch (e) {
    t.ok(e.message, false);
  }
  clearTimeout(timer);
  await page.close();
  for (const v of new Set([...stand.violations, ...stand.siteViolations()])) t.ok('НАЗОВНІ: ' + v, false);
  for (const e of new Set(page.errors)) t.note('консоль: ' + e.replace(/\s+/g, ' ').slice(0, 300));
  for (const b of new Set(page.blocked)) t.note('скасовано читання: ' + b);
  console.log(`  ${t.bad ? `✗ не пройшло: ${t.bad}` : 'пройшло'}, ${seconds(from)}`);
  failed += t.bad ? 1 : 0;
}

try {
  const from = Date.now();
  stand = await openStand({ need, fresh: flags.includes('--fresh') });
  console.log(`стенд піднято за ${seconds(from)}: сайт ${stand.site}, воркер ${stand.worker.url}${stand.worker.ledger ? ' з реєстром сертифікатів' : ''}`);
  if (stand.bank.signing === 'raw') {
    console.log('  ! воркер відкидає справжній (DER) підпис банку — вебхуки підписуємо спрощено, r‖s');
  }
  for (const name of names.length ? names : known) await play(name);
  console.log(`\nзнімки й журнали: ${stand.dir}`);
} catch (e) {
  console.log('✗ стенд: ' + e.message);
  failed += 1;
} finally {
  await stand?.close();
}
process.exit(failed ? 1 : 0);
