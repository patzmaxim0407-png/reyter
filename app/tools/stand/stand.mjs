/* Збирання стенда: база → банк → воркер → сайт → браузер. */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { openBank } from './bank.mjs';
import { openBrowser } from './browser.mjs';
import { liveCatalog, openFirestore, unwrap } from './firestore.mjs';
import { freePort, killNow, start, stopAll, sweep, until } from './procs.mjs';
import { MONO_TOKEN, openWorker } from './worker.mjs';

const ROOT = resolve(import.meta.dirname, '../../..');
const APP = join(ROOT, 'app');

/* ---------- Що має бути на компʼютері ---------- */

function findJava() {
  const tries = [process.env.STAND_JAVA, '/Applications/Android Studio.app/Contents/jbr/Contents/Home/bin/java',
    '/opt/homebrew/opt/openjdk/bin/java', process.env.JAVA_HOME && join(process.env.JAVA_HOME, 'bin/java')];
  for (const java of tries) {
    if (!java || !existsSync(java)) continue;
    try {
      // емулятор зібрано під Java 21; версію `-version` пише в stderr, `--version` — у stdout
      const major = Number(/\d+/.exec(execFileSync(java, ['--version'], { encoding: 'utf8' }))?.[0]);
      if (major >= 21) return java;
    } catch {
      /* битий або застарий — шукаємо далі */
    }
  }
  return '';
}

function findJar() {
  const dir = join(homedir(), '.cache/firebase/emulators');
  if (!existsSync(dir)) return '';
  const jars = readdirSync(dir).filter((x) => /^cloud-firestore-emulator-v.*\.jar$/.test(x));
  const last = jars.sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).pop();
  return last ? join(dir, last) : '';
}

export function requirements() {
  const need = {
    java: findJava(),
    jar: findJar(),
    chrome: [process.env.STAND_CHROME, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find((x) => x && existsSync(x)) || ''
  };
  const missing = [];
  if (!need.java) missing.push('Java 21+ (є в Android Studio; інший шлях — STAND_JAVA)');
  if (!need.jar) missing.push('емулятор Firestore у ~/.cache/firebase/emulators (cloud-firestore-emulator-v*.jar)');
  if (!need.chrome) missing.push('Google Chrome (інший шлях — STAND_CHROME)');
  if (!existsSync(join(APP, 'node_modules/miniflare'))) missing.push('app/node_modules (npm ci)');
  return { ...need, missing };
}

/* ---------- Засів ---------- */

/** Три промокоди, з яких складається більшість сценаріїв. */
const PROMOS = {
  TEN: { active: true, type: 'percent', value: 10, scope: 'all', usageLimit: 0, usedCount: 0, startsAt: '', endsAt: '' },
  FIX200: { active: true, type: 'fixed', value: 200, scope: 'all', usageLimit: 0, usedCount: 0, startsAt: '', endsAt: '' },
  USED: { active: true, type: 'percent', value: 10, scope: 'all', usageLimit: 1, usedCount: 1, startsAt: '', endsAt: '' }
};
export const FREE_FROM = 1500;

/* ---------- Підняти ---------- */

export async function openStand({ need, fresh = false }) {
  /* Своя тека на кожне робоче дерево: два дерева можуть тримати
     стенд одночасно й не вбивати процеси одне одного. */
  const dir = join(process.env.STAND_TMP || tmpdir(), 'reyter-stand-' + createHash('sha1').update(ROOT).digest('hex').slice(0, 8));
  mkdirSync(join(dir, 'logs'), { recursive: true });
  sweep(dir);
  rmSync(join(dir, 'shots'), { recursive: true, force: true });

  const violations = [];
  const violation = (text) => violations.push(text);
  const siteViolations = join(dir, 'logs/site-violations.log');
  rmSync(siteViolations, { force: true });

  const closers = [];
  const close = async () => {
    for (const fn of closers.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        /* прибираємо далі */
      }
    }
    await stopAll();
  };
  process.on('exit', killNow);

  try {
    const [dbPort, bankPort, workerPort, sitePort] = [await freePort(), await freePort(), await freePort(), await freePort()];
    const site = `http://localhost:${sitePort}`;

    /* Сайт стартує першим: він найдовший, а база йому потрібна лише
       з першим запитом. */
    // сторінки, зібрані минулого разу з іншим каталогом, не переживають запуску
    rmSync(join(APP, '.next/dev/cache/fetch-cache'), { recursive: true, force: true });
    const next = start('site', process.execPath, [join(APP, 'node_modules/next/dist/bin/next'), 'dev', '-p', String(sitePort)], {
      dir,
      cwd: APP,
      env: {
        NEXT_PUBLIC_FIRESTORE_EMULATOR: `127.0.0.1:${dbPort}`,
        NEXT_TELEMETRY_DISABLED: '1',
        STAND_FIRESTORE: `127.0.0.1:${dbPort}`,
        STAND_VIOLATIONS: siteViolations,
        NODE_OPTIONS: '--import=' + new URL('./site-hook.mjs', import.meta.url).href
      }
    });

    const [db, bank, browser] = await Promise.all([
      openFirestore({ java: need.java, jar: need.jar, port: dbPort, dir, root: ROOT }),
      openBank({ port: bankPort, site, token: MONO_TOKEN, violation }),
      openBrowser({ chrome: need.chrome, dir })
    ]);
    closers.push(bank.close, browser.close);

    const catalog = await liveCatalog({ dir, project: db.project, fresh });
    const worker = await openWorker({ root: ROOT, dir, port: workerPort, site, db, bank, violation });
    closers.push(worker.close);

    async function seed() {
      await db.clear();
      await Promise.all([
        db.setRaw('published/catalog', catalog),
        db.set('settings/public', {
          workerUrl: worker.url,
          freeFrom: FREE_FROM,
          loyalty: { levels: [{ percent: 0 }, { percent: 4 }, { percent: 8, friendly: true }, { percent: 15, friendly: true }] }
        }),
        ...Object.entries(PROMOS).map(([code, x]) => db.set('promos/' + code, x))
      ]);
    }
    await seed();

    /* Справжній банк підписує у DER. Воркер, який його ще не
       розуміє, відповість 403 — тоді стенд каже про це вголос і
       підписує так, як той уміє. */
    const probe = async (how) => {
      const body = JSON.stringify({ invoiceId: 'probe', status: 'created', amount: 100, reference: 'probe' });
      const r = await fetch(worker.url + '/mono', { method: 'POST', body, headers: { 'x-sign': bank.sign(body, how) } });
      return r.ok;
    };
    if (!(await probe('der'))) {
      if (!(await probe('raw'))) throw new Error('воркер не приймає вебхук банку ні з DER, ні з raw-підписом');
      bank.signing = 'raw';
    }

    const products = unwrap(catalog.products);
    /* Звичайна річ із розмірами, дешевша за безкоштовну доставку:
       беремо з каталогу, а не за артикулом — той може зникнути. */
    const product = products.find((p) => p.status === 'in-stock' && !p.hidden && !p.sale && p.sizes?.length && !p.set?.length &&
      p.price > 600 && p.price < FREE_FROM);
    if (!product) throw new Error('у каталозі немає звичайного товару до ' + FREE_FROM + ' грн');

    /* Прогрів: next dev збирає сторінку при першому відкритті. */
    await until('сайт', async () => {
      if (next.gone) throw Object.assign(new Error('next dev упав: ' + next.log()), { fatal: true });
      return (await fetch(site + '/robots.txt')).ok;
    }, { timeout: 60_000 });
    const pages = ['/p/' + product.id, '/checkout', '/thanks?num=R-0', '/', ...(existsSync(join(APP, 'app/(shop)/gift')) ? ['/gift'] : [])];
    for (const path of pages) {
      const r = await fetch(site + path);
      const html = await r.text();
      if (!r.ok) throw new Error(`${path} відповів ${r.status}: ${next.log()}`);
      if (path.startsWith('/p/') && !html.includes(product.name)) throw new Error('сайт не бачить засіяного каталогу');
    }

    const popup = join(APP, 'lib/xmas-popup.ts');
    const popupKey = existsSync(popup) ? /XMAS_SESSION_KEY = '([^']+)'/.exec(readFileSync(popup, 'utf8'))?.[1] : '';

    return {
      dir, site, db, bank, worker, products, product, violations,
      /** Журнали того, що воркер надіслав назовні. */
      telegram: worker.out.telegram,
      mails: worker.out.mails,
      meta: worker.out.meta,
      /** Чистий аркуш перед сценарієм: база, банк, журнали. */
      reset: async () => {
        violations.length = 0;
        rmSync(siteViolations, { force: true });
        bank.reset();
        worker.out.reset();
        await seed();
      },
      newPage: ({ size, name }) => browser.newPage({
        site, bank, size, violation,
        shots: join(dir, 'shots', name),
        // сезонне вікно з промокодом накрило б першу ж сторінку
        onLoad: popupKey ? `if (location.origin === ${JSON.stringify(site)}) sessionStorage.setItem(${JSON.stringify(popupKey)}, '1');` : ''
      }),
      siteViolations: () => (existsSync(siteViolations) ? readFileSync(siteViolations, 'utf8').trim().split('\n') : []),
      close
    };
  } catch (e) {
    await close();
    throw e;
  }
}
