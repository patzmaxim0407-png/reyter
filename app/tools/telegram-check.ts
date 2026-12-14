/* Перевірка новинного Telegram-каналу без мережі.

   Старий канал t.me/reyter_store мертвий — посилання на нього
   не має лишитися ніде в коді сайту. Новий живе в одному місці,
   SITE_CONFIG.socials.telegram, а підписи плашки є в обох мовах.

   node --experimental-strip-types --import ./tools/ts-resolve-register.mjs tools/telegram-check.ts
*/
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { LANGS, t } from '../lib/i18n.ts';
import { SITE_CONFIG } from '../lib/site-config.ts';

let failed = 0;
function ok(name: string, cond: boolean) {
  if (!cond) failed++;
  console.log(`${cond ? '✓' : '✗'} ${name}`);
}

const socials: Record<string, string> = SITE_CONFIG.socials;
ok('канал у SITE_CONFIG.socials.telegram', socials.telegram === 'https://t.me/reyterofficially');

for (const lang of LANGS) {
  for (const key of ['tg.title', 'tg.text', 'tg.cta', 'tg.label']) {
    const v = t(key, lang);
    ok(`${lang}: ${key} перекладено`, Boolean(v) && v !== key);
  }
}
ok('англійська не дублює українську', t('tg.cta', 'en') !== t('tg.cta', 'uk'));

/* Жодного жорстко вписаного t.me поза конфігом */
const root = new URL('..', import.meta.url).pathname;
const stray: string[] = [];
function walk(dir: string) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path);
    else if (/\.(tsx?|css)$/.test(name) && !path.endsWith('tools/telegram-check.ts')) {
      const text = readFileSync(path, 'utf8');
      if (text.includes('reyter_store')) stray.push(path.replace(root, '') + ' (старий канал)');
      else if (/https:\/\/t\.me\//.test(text) && !path.endsWith('lib/site-config.ts')) {
        stray.push(path.replace(root, '') + ' (t.me поза конфігом)');
      }
    }
  }
}
for (const dir of ['app', 'components', 'views', 'lib']) walk(join(root, dir));
ok('посилання на канал лише з конфігу' + (stray.length ? ': ' + stray.join(', ') : ''), stray.length === 0);

if (failed) {
  console.log(`\n${failed} перевірок не пройшло`);
  process.exit(1);
}
console.log('\nУсе гаразд');
