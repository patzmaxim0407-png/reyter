/* ============================================================
   Випробувальний стенд: сайт → база → воркер → банк → вебхук →
   подяка, усе на цьому компʼютері
   ------------------------------------------------------------
     cd app
     node tools/stand/run.mjs                 усі сценарії
     node tools/stand/run.mjs order unpaid    лише названі
       --phone | --wide   розмір екрана замість сценарного
       --lanes=N          скільки сценаріїв водночас (звичайно 3); з одним
                          рядки друкуються одразу, а не по завершенні
       --fresh            перечитати живий каталог (інакше раз на добу)
     STAND_WORKER=тека — взяти воркер звідти, а не з цього дерева
     STAND_NO_BFCACHE=1 — покинута сторінка гине одразу, а не лежить у
       кеші «назад-вперед»: найгірший випадок для запитів навздогін

   Код завершення: 0 — пройшло або «пропущено» (немає Java, емулятора
   чи Chrome), 1 — є ✗. Знімки й журнали — у теці, названій у кінці.

   Справжнє тут: код сайту (next dev), код воркера (workerd), правила
   бази, Chrome. Макети: Monobank, Нова Пошта, Telegram, Resend, Meta.
   З прода береться одне: опублікований каталог, публічним читанням.
   Будь-який запит на запис назовні скасовується й валить сценарій.

   НОВИЙ СЦЕНАРІЙ — файл у scenarios/: export default { title, size,
   run(s, t) }. Перед кожним база, банк, реєстр сертифікатів і журнали
   порожні, браузер — нова людина. У кожного з тих, що йдуть поруч,
   усе це своє; спільні лише сайт і Chrome. worker: 'old' — воркер, який
   про сертифікати ще не чув (версія перед комітом, що їх додав).

   Помилки консолі на ✗ не перетворюються — вони в кінці підсумку, як і
   значок «N Issues» від Next dev (те саме console.error, лише в кутку).

   s.page — браузер. Текст шукається без огляду на регістр і пробіли,
   кожна дія чекає до 15 с і падає зі знімком екрана:
     open('/gift') · back() · url() · waitUrl('/thanks')
     click('Оплатити', { within: '.promo' }) · clickOn('.promo button')
     fill('#coName' | 'Підпис поля', 'текст') · select(поле, значення)
     pick('#coCity', 'Льв', 'Львів')            поле з підказками
     text('.sum') · money('.sum') → 1180 · has('…') → true/false
     waitText('…', мс) · waitGone('…') · storage('reyter:gift') · eval(js)
     size('phone' | 'wide') · width(320) · shot('назва') · shotBoth('назва')
     tab() — ще одна вкладка тієї самої людини · kill() — закрити її посеред роботи
     mute(s.db.host, true/false) — звʼязок зник чи вернувся · login() — у кабінет
     errors — помилки консолі · issues() — напис на значку Next dev
     blocked — скасовані сторонні читання
   s.person('адмін', 'wide') — ще одна людина у своєму браузері, той самий набір
     дій; готовий менеджер — boss(s) з office.mjs
   s.db — база повз правила: get('orders/id') · list('orders')
     find('orders', 'num', 'R-…') · set('promos/X', {…})
     line.latency — затримка бази для браузера, мс · setRules(текст) —
       підмінити правила, setRules() — вернути справжні
   s.bank — банк. Рахунок шукається за invoiceId або номером замовлення:
     invoice(що) · byOrder(num) · pay(що) · fail(що, чому) · expire(що)
     refund(що, копійки) · hook(що) — надіслати вебхук ще раз
     knobs: refuse 'текст' — не давати рахунків; lose true | N — губити
       вебхуки; twice — слати двічі; hookDelay, settle, lag — мс затримки
       вебхука, обробки платежу й виписки; pageDelay — мс до сторінки рахунку;
       app — посилання забрав застосунок банку, вкладка сайту лишилась
     calls — що просив воркер · hooks — як він приймав вебхуки
   s.telegram [{ chat, text, entities }] · s.mails [{ to, subject, html,
     text }] · s.meta — що пішло б назовні
   s.worker.ask({ type }) — запит повз сайт · .admin({ type }) — з ключем
     .out.fail.telegram = 1 — зламати наступне (ще resend, meta, firestore)
     .out.slow.telegram = 2000 — відповідає за стільки мс (ще resend)
     .link — дорога браузер ↔ воркер: latency, мс; calls — що дійшло.
       Людина пішла зі сторінки, а робота не в ctx.waitUntil — вона
       обривається, як і на Cloudflare; обірване лежить в .out.cut.
       link.cut = false — не обривати
   s.product, s.products — товар для сценарію і весь каталог
   t.ok(що, правда?, пояснення) · t.eq(що, є, має бути)
   t.until(що, fn) — дочекатись і зарахувати · t.note(текст)
   Готові кроки — scenarios/steps.mjs:
     putInCart · fillCheckout · enterCode(код) · goToBank · fillGift ·
     giftToBank — руками покупця; settled — сума з доставкою встоялась
     buyCard(s, номінал) → код · askCard — купівля без оплати ·
     payCreate(s, { gift, qty }) — рахунок повз сайт
     cert(s, код | номер) — сертифікат очима адмінки · left(s, код)
     codesIn(що завгодно) · everywhere(s) — де засвітились коди
   ============================================================ */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { until } from './procs.mjs';
import { openStand, requirements } from './stand.mjs';

const LIMIT = 120_000;
const LANES = 3;
const argv = process.argv.slice(2);
const flags = argv.filter((x) => x.startsWith('--'));
const names = argv.filter((x) => !x.startsWith('--'));
const known = readdirSync(join(import.meta.dirname, 'scenarios')).filter((x) => x.endsWith('.mjs') && x !== 'steps.mjs').map((x) => x.slice(0, -4)).sort();
const wrong = [...names.filter((x) => !known.includes(x)), ...flags.filter((x) => !/^--(phone|wide|fresh|lanes=[1-9])$/.test(x))];
if (wrong.length) {
  console.log(`Не знаю: ${wrong.join(', ')}. Сценарії: ${known.join(', ')}`);
  process.exit(1);
}

const need = requirements();
if (need.missing.length) {
  console.log('пропущено: для стенда бракує —\n  ' + need.missing.join('\n  '));
  process.exit(0);
}

const wanted = names.length ? [...new Set(names)] : known;
const queue = [...wanted];
const lanes = Math.min(queue.length, Number(flags.find((x) => x.startsWith('--lanes='))?.slice(8)) || LANES);
const seconds = (from) => ((Date.now() - from) / 1000).toFixed(1) + ' с';
const results = [];
let stand = null;
let failed = 0;

for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
  process.on(signal, () => {
    console.log('\nперервано, прибираю');
    void (stand ? stand.close() : Promise.resolve()).finally(() => process.exit(code));
  });
}

function checks(say) {
  const t = {
    good: 0,
    bad: 0,
    ok(what, right, why = '') {
      say(`  ${right ? '✓' : '✗'} ${what}${right || !why ? '' : ' — ' + why}`);
      t[right ? 'good' : 'bad'] += 1;
      return !!right;
    },
    eq: (what, is, must) => t.ok(what, is === must, `є ${JSON.stringify(is)}, має бути ${JSON.stringify(must)}`),
    async until(what, fn, timeout = 10_000) {
      const v = await until(what, fn, { timeout });
      t.ok(what, true);
      return v;
    },
    note: (text) => say('  · ' + text)
  };
  return t;
}

async function play(name, lane) {
  const { default: scenario } = await import(`./scenarios/${name}.mjs`);
  const size = flags.includes('--phone') ? 'phone' : flags.includes('--wide') ? 'wide' : scenario.size;
  const from = Date.now();
  /* Поруч ідуть інші сценарії — рядки тримаємо, щоб не перемішались. */
  const kept = [];
  const say = (line) => (lanes > 1 ? kept.push(line) : console.log(line));
  const t = checks(say);
  say(`\n${name} — ${scenario.title} [${size}]`);
  let page = null;
  const others = [];
  let timer;
  let issues = '';
  try {
    await lane.reset({ old: scenario.worker === 'old' });
    page = await lane.newPage({ size, name });
    await Promise.race([
      scenario.run({
        ...lane.view(),
        page,
        /* Інша людина у своєму браузері: менеджер поруч із покупцем. */
        person: async (who, how = 'wide') => {
          others.push(await lane.newPage({ size: how, name: name + '-' + who }));
          return others.at(-1);
        }
      }, t),
      new Promise((_, no) => {
        timer = setTimeout(() => no(new Error(`сценарій не вклався в ${(scenario.limit || LIMIT) / 1000} с`)), scenario.limit || LIMIT);
      })
    ]);
  } catch (e) {
    t.ok(e.message, false);
  }
  clearTimeout(timer);
  if (page) {
    issues = await page.issues();
    await page.close();
    for (const b of new Set(page.blocked)) t.note('скасовано читання: ' + b);
    if (issues) t.note('значок Next: ' + issues);
  }
  for (const other of others) {
    await other.close();
    page.errors.push(...other.errors);
    for (const b of new Set(other.blocked)) t.note('скасовано читання: ' + b);
  }
  for (const v of new Set(lane.violations)) t.ok('НАЗОВНІ: ' + v, false);
  say(`  ${t.bad ? `✗ не пройшло: ${t.bad}` : 'пройшло'}, ${seconds(from)}`);
  if (kept.length) console.log(kept.join('\n'));
  results.push({ name, good: t.good, bad: t.bad, time: seconds(from), errors: page?.errors ?? [] });
  failed += t.bad ? 1 : 0;
}

function summary(from) {
  results.sort((a, b) => wanted.indexOf(a.name) - wanted.indexOf(b.name));
  const wide = Math.max(...results.map((r) => r.name.length));
  console.log(`\nПІДСУМОК за ${seconds(from)}`);
  for (const r of results) console.log(`  ${r.bad ? '✗' : '✓'} ${r.name.padEnd(wide)}  ✓ ${String(r.good).padStart(2)}  ✗ ${r.bad}  ${r.time.padStart(7)}`);

  /* Та сама помилка в десяти сценаріях — одна вада, а не десять. */
  const seen = new Map();
  for (const r of results) for (const e of r.errors) {
    const key = e.replace(/\s+/g, ' ').slice(0, 400);
    seen.set(key, (seen.get(key) || new Set()).add(r.name));
  }
  console.log(seen.size ? 'помилки консолі:' : 'помилок консолі немає');
  for (const [text, where] of seen) console.log(`  ! [${[...where].join(', ')}] ${text}`);
}

try {
  const from = Date.now();
  stand = await openStand({ need, fresh: flags.includes('--fresh'), lanes });
  console.log(`стенд піднято за ${seconds(from)}: сайт ${stand.site}, доріжок ${lanes}${stand.ledger ? ', воркер із реєстром сертифікатів' : ''}`);
  if (stand.signing === 'raw') console.log('  ! воркер відкидає справжній (DER) підпис банку — вебхуки підписуємо спрощено, r‖s');
  const started = Date.now();
  await Promise.all(stand.lanes.map(async (lane) => {
    while (queue.length) await play(queue.shift(), lane);
  }));
  summary(started);
  for (const v of new Set(stand.siteViolations())) {
    console.log('  ✗ НАЗОВНІ: ' + v);
    failed += 1;
  }
  console.log(`\nзнімки й журнали: ${stand.dir}`);
} catch (e) {
  console.log('✗ стенд: ' + e.message);
  failed += 1;
} finally {
  await stand?.close();
}
process.exit(failed ? 1 : 0);
