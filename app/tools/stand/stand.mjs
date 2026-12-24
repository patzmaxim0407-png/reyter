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

/* Сценарії йдуть кількома доріжками. У кожної — свої база, банк і
   воркер, а сайт і Chrome спільні: next dev важить більше за все
   інше разом. Сайт знає лише адреси першої доріжки, тож запити
   браузера з інших переводить до своїх сторож (browser.mjs). */
export async function openStand({ need, fresh = false, lanes = 1 }) {
  /* Своя тека на кожне робоче дерево: два дерева можуть тримати
     стенд одночасно й не вбивати процеси одне одного. */
  const dir = join(process.env.STAND_TMP || tmpdir(), 'reyter-stand-' + createHash('sha1').update(ROOT).digest('hex').slice(0, 8));
  mkdirSync(join(dir, 'logs'), { recursive: true });
  sweep(dir);
  rmSync(join(dir, 'shots'), { recursive: true, force: true });
  for (const x of readdirSync(join(dir, 'logs'))) rmSync(join(dir, 'logs', x), { force: true });
  const siteViolations = join(dir, 'logs/site-violations.log');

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
    const ports = [];
    for (let i = 0; i < lanes; i++) ports.push({ db: await freePort(), bank: await freePort(), worker: await freePort() });
    const front = ports[0];
    const sitePort = await freePort();
    const site = `http://localhost:${sitePort}`;

    /* Сайт стартує першим: він найдовший, а база йому потрібна лише
       з першим запитом. */
    // сторінки, зібрані минулого разу з іншим каталогом, не переживають запуску
    rmSync(join(APP, '.next/dev/cache/fetch-cache'), { recursive: true, force: true });
    const next = start('site', process.execPath, [join(APP, 'node_modules/next/dist/bin/next'), 'dev', '-p', String(sitePort)], {
      dir,
      cwd: APP,
      env: {
        NEXT_PUBLIC_FIRESTORE_EMULATOR: `127.0.0.1:${front.db}`,
        NEXT_TELEMETRY_DISABLED: '1',
        STAND_FIRESTORE: `127.0.0.1:${front.db}`,
        STAND_VIOLATIONS: siteViolations,
        NODE_OPTIONS: '--import=' + new URL('./site-hook.mjs', import.meta.url).href
      }
    });

    const browser = await openBrowser({ chrome: need.chrome, dir });
    closers.push(browser.close);
    const popup = join(APP, 'lib/xmas-popup.ts');
    const popupKey = existsSync(popup) ? /XMAS_SESSION_KEY = '([^']+)'/.exec(readFileSync(popup, 'utf8'))?.[1] : '';

    let catalog;
    let product;
    let products;

    async function openLane(port, i) {
      const tail = i ? '-' + (i + 1) : '';
      const violations = [];
      const violation = (text) => violations.push(text);
      const [db, bank] = await Promise.all([
        openFirestore({ java: need.java, jar: need.jar, port: port.db, dir, root: ROOT, name: 'firestore' + tail }),
        openBank({ port: port.bank, site, token: MONO_TOKEN, violation })
      ]);
      closers.push(bank.close, db.line.close);
      catalog ??= liveCatalog({ dir, project: db.project, fresh });
      await db.setRaw('published/catalog', await catalog);

      let worker = null;
      closers.push(() => worker?.close());

      /** Чистий аркуш: база, банк, журнали — і воркер, бо в ньому
       *  живуть реєстр сертифікатів і лічильники спроб. */
      async function reset({ old = false } = {}) {
        violations.length = 0;
        await worker?.close();
        bank.reset();
        worker = await openWorker({ root: ROOT, dir, port: port.worker, site, db, bank, violation, old, name: 'worker' + tail });
        db.line.latency = 0;
        await db.setRules();
        await db.clear();
        await Promise.all([
          db.set('settings/public', {
            workerUrl: `http://127.0.0.1:${front.worker}`,
            freeFrom: FREE_FROM,
            loyalty: { levels: [{ percent: 0 }, { percent: 4 }, { percent: 8, friendly: true }, { percent: 15, friendly: true }] }
          }),
          ...Object.entries(PROMOS).map(([code, x]) => db.set('promos/' + code, x))
        ]);

        /* Справжній банк підписує у DER. Воркер, який його ще не
           розуміє, відповість 403 — тоді стенд каже про це вголос і
           підписує так, як той уміє. */
        const probe = async (how) => {
          const body = JSON.stringify({ invoiceId: 'probe', status: 'created', amount: 100, reference: 'probe' });
          const r = await fetch(worker.url + '/mono', { method: 'POST', body, headers: { 'x-sign': bank.sign(body, how) } });
          return r.ok;
        };
        bank.signing = 'der';
        if (!(await probe('der'))) {
          if (!(await probe('raw'))) throw new Error('воркер не приймає вебхук банку ні з DER, ні з raw-підписом');
          bank.signing = 'raw';
        }
      }
      await reset();

      return {
        violations,
        reset,
        /** Те, що бачить сценарій. Брати після reset(): воркер щоразу новий. */
        view: () => ({
          dir, site, db, bank, worker, products, product,
          telegram: worker.out.telegram,
          mails: worker.out.mails,
          meta: worker.out.meta
        }),
        newPage: ({ size, name }) => browser.newPage({
          site, bank, size, violation,
          reroute: { [`127.0.0.1:${front.db}`]: `127.0.0.1:${port.db}`, [`127.0.0.1:${front.worker}`]: `127.0.0.1:${port.worker}` },
          shots: join(dir, 'shots', name),
          // сезонне вікно з промокодом накрило б першу ж сторінку
          onLoad: popupKey ? `if (location.origin === ${JSON.stringify(site)}) sessionStorage.setItem(${JSON.stringify(popupKey)}, '1');` : ''
        })
      };
    }
    const open = await Promise.all(ports.map(openLane));

    products = unwrap((await catalog).products);
    /* Звичайна річ із розмірами, дешевша за безкоштовну доставку:
       беремо з каталогу, а не за артикулом — той може зникнути. */
    product = products.find((p) => p.status === 'in-stock' && !p.hidden && !p.sale && p.sizes?.length && !p.set?.length &&
      p.price > 600 && p.price < FREE_FROM);
    if (!product) throw new Error('у каталозі немає звичайного товару до ' + FREE_FROM + ' грн');

    /* Прогрів: next dev збирає сторінку при першому відкритті. */
    await until('сайт', async () => {
      if (next.gone) throw Object.assign(new Error('next dev упав: ' + next.log()), { fatal: true });
      return (await fetch(site + '/robots.txt')).ok;
    }, { timeout: 60_000 });
    const gift = existsSync(join(APP, 'app/(shop)/gift'));
    const pages = ['/p/' + product.id, '/checkout', '/thanks?num=R-0', '/', ...(gift ? ['/gift', '/en/gift', '/en/thanks?num=R-0'] : [])];
    for (const path of pages) {
      const r = await fetch(site + path);
      const html = await r.text();
      if (!r.ok) throw new Error(`${path} відповів ${r.status}: ${next.log()}`);
      if (path.startsWith('/p/') && !html.includes(product.name)) throw new Error('сайт не бачить засіяного каталогу');
    }

    return {
      dir, site, lanes: open, close,
      ledger: open[0].view().worker.ledger,
      signing: open[0].view().bank.signing,
      siteViolations: () => (existsSync(siteViolations) ? readFileSync(siteViolations, 'utf8').trim().split('\n') : [])
    };
  } catch (e) {
    await close();
    throw e;
  }
}
