/* ============================================================
   Перевірка ціни доставки, коли перевізник відповідає повільно
   ------------------------------------------------------------
   Без мережі: fetch підмінено, а секунди вкорочено в сто разів.
   Живі тарифи перевіряє delivery-check.

   node --experimental-strip-types --no-warnings --import ./tools/ts-resolve-register.mjs tools/quote-check.ts
   ============================================================ */

import { quote, type Quote, type QuoteInput } from '../lib/delivery.ts';

let failed = 0;
function same(name: string, got: unknown, want: unknown) {
  const a = JSON.stringify(got);
  const b = JSON.stringify(want);
  if (a !== b) failed++;
  console.log(`${a === b ? '✓' : '✗'} ${name}${a === b ? '' : ` — маємо ${a}, а мало бути ${b}`}`);
}

const FAST = 100;
const real = globalThis.setTimeout;
globalThis.setTimeout = ((fn: () => void, ms = 0) => real(fn, ms / FAST)) as typeof setTimeout;
const wait = (ms: number) => new Promise<void>((go) => setTimeout(go, ms));

let delay = 0;
let asked = 0;
let cost = 860;
globalThis.fetch = (async (url: string) => {
  asked++;
  await wait(delay);
  if (cost < 0) throw new TypeError('немає звʼязку');
  return Response.json(
    String(url).includes('novapost.com') ? { services: [{ cost }] } : { success: true, data: [{ Cost: cost }] }
  );
}) as typeof fetch;

const de = (declared: number): QuoteInput => ({ carrier: 'intl', country: 'DE', cityId: '9', declared, weight: 0.35 });
const brief = (q: Quote) => [q.cost, q.estimate];

delay = 6000;
same('за кордон: відповідь за 6 с — точна', brief(await quote(de(1000))), [860, false]);

delay = 20_000;
const late: Quote[] = [];
same('за кордон: 15 с мовчить — таблиця', brief(await quote(de(1100), (q) => late.push(q))), [385, true]);
same('точної ще немає', late.length, 0);
await wait(8000);
same('точна прийшла пізніше — віддали', late.map(brief), [[860, false]]);
asked = 0;
same('і запамʼятали її, а не табличну', [...brief(await quote(de(1100))), asked], [860, false, 0]);

delay = 0;
cost = -1;
same('калькулятор відмовив — таблиця', brief(await quote(de(1200))), [385, true]);
cost = 860;
same('наступне питання — вже точна', brief(await quote(de(1200))), [860, false]);

delay = 6000;
cost = 94;
same('Україна: 5 с, далі таблиця', brief(await quote({ carrier: 'np', cityRef: 'x', declared: 500 })), [90, true]);

console.log(failed ? `\nрозбіжностей: ${failed}` : '\nусе гаразд');
process.exit(failed ? 1 : 0);
