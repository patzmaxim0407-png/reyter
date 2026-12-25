/* ============================================================
   Перевірка ознаки «базу зупинено»
   ------------------------------------------------------------
   lib/firebase.ts дивиться в чергу SDK (_queue.isShuttingDown):
   публічного способу дізнатись, що базу зупинила сусідня вкладка
   чи Safari, немає. Поле внутрішнє, тож після кожного оновлення
   firebase воно має лишатись на місці — і в збірці для браузера.

   node --experimental-strip-types --no-warnings --import ./tools/ts-resolve-register.mjs tools/base-check.ts
   ============================================================ */

import { initializeApp } from 'firebase/app';
// саме браузерна збірка: node бере іншу
import * as sdk from '../node_modules/@firebase/firestore/dist/index.esm.js';
import { db, stopped } from '../lib/firebase.ts';

let failed = 0;
function ok(name: string, cond: boolean) {
  if (!cond) failed++;
  console.log(`${cond ? '✓' : '✗'} ${name}`);
}

type Queue = { isShuttingDown: boolean; enterRestrictedMode(purge?: boolean): void };
const app = initializeApp({ projectId: 'stand', apiKey: 'x', appId: 'x' });
const make = () => sdk.initializeFirestore(app, { localCache: sdk.memoryLocalCache() });

const a = make();
ok('нова база жива', !stopped(a) && (a as unknown as { _queue: Queue })._queue.isShuttingDown === false);
await sdk.terminate(a);
ok('зупинена через terminate — видно', stopped(a));

const b = make();
ok('після зупинки можна створити нову', b !== a && !stopped(b));
// так її зупиняє Safari 14–16 на pagehide
(b as unknown as { _queue: Queue })._queue.enterRestrictedMode(true);
ok('зупинена самим SDK — теж видно', stopped(b));
await sdk.terminate(b);
ok('і мертву можна відпустити, а на її місці завести живу', !stopped(make()));

/* Покинута сторінка до заморозки ще живе якусь мить, і таймери питають
   базу. Нова база тут забрала б у наступної сторінки чергу до мережі. */
const page = Object.assign(new EventTarget(), { hidden: false });
Object.assign(globalThis, { window: page, document: page });
const c = db()!;
page.dispatchEvent(new Event('pagehide'));
page.hidden = true;
ok('сторінку покидають: нової бази не заводимо', !stopped(c) && db() === c);
page.hidden = false;
let back = false;
page.addEventListener('pageshow', () => (back = stopped(c) && db() !== c));
page.dispatchEvent(new Event('pageshow'));
ok('повернулась кнопкою «назад»: база нова вже на самому pageshow', back && !stopped(db()!));

console.log(failed ? `✗ не пройшло: ${failed}` : 'усе гаразд');
process.exit(failed ? 1 : 0);
