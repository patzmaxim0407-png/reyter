/* ============================================================
   Чи запуститься магазин на старому iPhone
   ------------------------------------------------------------
   Нижня межа — iOS 15.0 (iPhone 6s, 7, SE першого покоління вище
   за 15.8 не оновлюються). Її задає browserslist у package.json;
   без нього Next збирає для Safari 16.4 і новіших.

   Чому це важить: одна незнайома конструкція — і старий Safari
   відкидає ВЕСЬ файл. До 25.12.2026 так і було: `static {…}` у
   маршрутизаторі самого Next, у файлі, який є на кожній сторінці.
   Товари видно, а жодна кнопка не працює, і в нас — тиша.

   Збірка знижує лише синтаксис. Регулярні вирази, виклики браузера
   й CSS вона лишає, як є, — тому дивимось і на них:

     1. синтаксис кожного файла: не новіший за ES2022, без `static {}`
     2. регулярні вирази: без (?<=…) і (?<!…) — вони з iOS 16.4
     3. виклики, яких в iOS 15.0 немає, — лише поруч із перевіркою
     4. color-mix() у стилях магазину — із заміною в old-ios.css

   node tools/check-browsers.mjs [тека з .js]
   Дивиться на .next/static, а не на .open-next: там лежать іще й
   файли попередніх збірок, а вони тут ні до чого.
   ============================================================ */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { parse } from 'acorn'; // обидва приїздять із next та opennext
import postcss from 'postcss';

const APP = new URL('..', import.meta.url).pathname;
const ROOT = process.argv[2] || join(APP, '.next/static');

if (!existsSync(ROOT)) {
  console.error(`Немає теки ${ROOT} — спершу зберіть проєкт`);
  process.exit(1);
}

const walk = (dir) =>
  readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : [full];
  });

const files = walk(ROOT).filter((f) => f.endsWith('.js'));
if (!files.length) {
  console.error(`У ${ROOT} немає жодного .js — нема чого перевіряти`);
  process.exit(1);
}

/* Чого в iOS 15.0 немає. guard — слід перевірки або латки в тому
   самому файлі: без нього виклик упаде. Дивимось на самі виклики в
   дереві коду, а не на текст: у React є такі назви і в підказках. */
const CALLS = [
  { name: 'structuredClone()', since: '15.4', use: /(?<![\w$.])structuredClone\(/ },
  { name: 'crypto.randomUUID()', since: '15.4', use: /\.randomUUID\(/, guard: /\.randomUUID(\?\.\(|\)|&&|\?)/ },
  { name: '.findLast()', since: '15.4', use: /\.findLast(Index)?\(/ },
  { name: '.at()', since: '15.4', use: /\.at\(/, patched: /Array\.prototype\.at\|\|/ },
  { name: 'Object.hasOwn()', since: '15.4', use: /Object\.hasOwn\(/, patched: /Object\.hasOwn\|\|/ },
  { name: 'navigator.locks', since: '15.4', use: /navigator\.locks\./, guard: /!navigator\.locks|navigator\.locks(&&|\?)/ },
  { name: 'BroadcastChannel', since: '15.4', use: /new BroadcastChannel\(/, guard: /typeof BroadcastChannel|"BroadcastChannel"in/ },
  { name: '<dialog>.showModal()', since: '15.4', use: /\.showModal\(/ },
  { name: 'reportError()', since: '15.4', use: /(?<![\w$.])reportError\(/, guard: /typeof reportError/ },
  { name: '.requestSubmit()', since: '16.0', use: /\.requestSubmit\(/ },
  { name: 'AbortSignal.timeout()/any()', since: '16.0', use: /AbortSignal\.(timeout|any)\(/ },
  { name: '.toSorted() та подібні', since: '16.0', use: /\.(toSorted|toReversed|toSpliced)\(/ },
  { name: 'URL.canParse()', since: '17.0', use: /URL\.canParse\(/, patched: /"canParse"in URL\|\|/ },
  { name: 'showPopover()', since: '17.0', use: /\.(show|hide|toggle)Popover\(/ },
  { name: 'Promise.withResolvers()', since: '17.4', use: /Promise\.withResolvers\(/ },
  { name: 'groupBy()', since: '17.4', use: /(Object|Map)\.groupBy\(/ },
  { name: 'startViewTransition()', since: '18.0', use: /\.startViewTransition\(/, guard: /try\{[^{}]{0,40}\.startViewTransition/ },
  { name: 'requestIdleCallback()', since: 'немає', use: /(?<!\))\brequestIdleCallback\($/, guard: /self\.requestIdleCallback&&|"requestIdleCallback"in/ }
];

const bad = [];
const say = (file, what, src, at) =>
  bad.push(`${relative(ROOT, file)}\n     ${what}\n     …${src.slice(Math.max(0, at - 50), at + 70).replace(/\s+/g, ' ')}…`);

const oldRegex = (text) => /\(\?<[=!]/.test(text);

function look(node, visit) {
  if (Array.isArray(node)) return node.forEach((x) => look(x, visit));
  if (!node || typeof node.type !== 'string') return;
  visit(node);
  for (const key in node) if (node[key] && typeof node[key] === 'object') look(node[key], visit);
}

const sources = files.map((file) => ({ file, src: readFileSync(file, 'utf8') }));

for (const { file, src } of sources) {
  // запасний файл Next із nomodule: його беруть лише браузери, старші за 2018 рік
  const legacy = /core-js/.test(src);
  let tree;
  try {
    tree = parse(src, { ecmaVersion: 2022, sourceType: 'script', allowAwaitOutsideFunction: false });
  } catch (e) {
    say(file, `не розбирається як ES2022: ${e.message}`, src, e.pos ?? 0);
    continue;
  }
  const calls = [];
  look(tree, (n) => {
    if (n.type === 'CallExpression' || n.type === 'NewExpression') {
      const { start, end } = n.callee;
      calls.push({ at: end, text: (n.type === 'NewExpression' ? 'new ' : '') + src.slice(Math.max(start, end - 80), end) + '(' });
    }
    if (n.type === 'StaticBlock') say(file, 'static {…} — з iOS 16.4', src, n.start);
    if (n.type === 'Literal' && n.regex && oldRegex(n.regex.pattern)) say(file, 'вираз із (?<=…) — з iOS 16.4', src, n.start);
    if ((n.type === 'NewExpression' || n.type === 'CallExpression') && n.callee.name === 'RegExp' && oldRegex(src.slice(n.start, n.end))) {
      say(file, 'RegExp із (?<=…) — з iOS 16.4', src, n.start);
    }
  });
  if (legacy) continue;
  for (const c of CALLS) {
    const call = calls.find((x) => c.use.test(x.text));
    if (!call || c.guard?.test(src)) continue;
    // латку Next кладе в один із файлів, що вантажаться першими
    if (c.patched && sources.some((x) => c.patched.test(x.src))) continue;
    say(file, `${c.name} без перевірки — ${c.since === 'немає' ? 'у Safari цього немає' : 'з iOS ' + c.since}`, src, call.at);
  }
}

/* ---------- color-mix() без заміни ----------
   Значення з var() старий браузер приймає не читаючи, а потім
   лишає порожнім: тло стає прозорим. */
const STYLES = join(APP, 'styles');
const flat = (s) => s.replace(/\s+/g, ' ').trim();
const spare = new Set();
if (existsSync(join(STYLES, 'old-ios.css'))) {
  postcss.parse(readFileSync(join(STYLES, 'old-ios.css'), 'utf8')).walkAtRules('supports', (at) => {
    if (/^not \(color: color-mix/.test(at.params)) at.walkRules((r) => r.selectors.forEach((s) => spare.add(flat(s))));
  });
}
for (const name of readdirSync(STYLES)) {
  // перевіряємо магазин; адмінка color-mix() не вживає
  if (!name.endsWith('.css') || name === 'admin.css' || name === 'old-ios.css') continue;
  postcss.parse(readFileSync(join(STYLES, name), 'utf8')).walkDecls((d) => {
    if (!d.value.includes('color-mix(') || d.parent.type !== 'rule') return;
    for (const s of d.parent.selectors.map(flat)) {
      if (!spare.has(s)) bad.push(`styles/${name}:${d.source.start.line}\n     ${s} { ${d.prop} } — color-mix() з iOS 16.2, а заміни в old-ios.css немає`);
    }
  });
}

if (!bad.length) {
  console.log(`✓ старі iPhone: ${files.length} файлів, усе знайоме iOS 15`);
  process.exit(0);
}
console.error(`✗ на iOS 15 це не запрацює (${bad.length}):\n`);
for (const x of bad) console.error('  ' + x);
process.exit(1);
