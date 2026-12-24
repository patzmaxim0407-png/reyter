/* Справжній Chrome через CDP: своя тека профілю, окрема «людина»
   (browser context) на кожен сценарій і сторож на вихідних запитах.

   Натискання — справжньою мишею в центр елемента: якщо його щось
   накриває, сценарій падає, як спіткнулась би й людина. */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { novaPoshta } from './carriers.mjs';
import { start, until } from './procs.mjs';

export const SIZES = {
  phone: { width: 390, height: 844, mobile: true, deviceScaleFactor: 2 },
  wide: { width: 1440, height: 900, mobile: false, deviceScaleFactor: 1 }
};

/* Другий замок: імена в цьому браузері ведуть лише на цей компʼютер.
   Перехоплення нижче живе, доки живий скрипт, а черга Firestore
   переживає його й дописує своє потім — саме так 24.12.2026 тестові
   замовлення потрапили в бойову базу. */
const HOME_ONLY = 'MAP * ~NOTFOUND , EXCLUDE localhost , EXCLUDE 127.0.0.1';
const isProd = (host) => /(^|\.)(googleapis\.com|workers\.dev|monobank\.ua|mbnk\.biz|telegram\.org|resend\.com)$/.test(host);
/** Лічильники глушимо мовчки: вони є на кожній сторінці. */
const isCounter = (host) => /(googletagmanager|google-analytics|analytics\.google|doubleclick|facebook|clarity)\./.test(host);

const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

export async function openBrowser({ chrome, dir }) {
  const profile = join(dir, 'chrome');
  rmSync(profile, { recursive: true, force: true });
  mkdirSync(profile, { recursive: true });
  const child = start('chrome', chrome, [
    '--headless=new', '--remote-debugging-port=0', '--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--hide-scrollbars', '--lang=uk-UA',
    // STAND_NO_BFCACHE=1 — сторінка гине одразу, як її покинули: у кеші
    // «назад-вперед» Chrome дотягує її запити, а так буває не завжди
    ...(process.env.STAND_NO_BFCACHE ? ['--disable-features=BackForwardCache'] : []),
    '--host-resolver-rules=' + HOME_ONLY, 'about:blank'
  ], { dir });

  const [port, path] = await until('Chrome', () => {
    if (child.gone) throw Object.assign(new Error('Chrome упав: ' + child.log()), { fatal: true });
    const lines = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n');
    return lines[1] && lines;
  });
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
  await new Promise((done, fail) => {
    ws.addEventListener('open', done);
    ws.addEventListener('error', () => fail(new Error('CDP не відповів')));
  });

  let seq = 0;
  const waiting = new Map();
  const listeners = new Map(); // sessionId → fn(method, params)
  ws.addEventListener('message', ({ data }) => {
    const m = JSON.parse(data);
    if (m.id) {
      const w = waiting.get(m.id);
      waiting.delete(m.id);
      if (m.error) w?.fail(new Error(`CDP ${w.method}: ${m.error.message}`));
      else w?.done(m.result);
    } else listeners.get(m.sessionId)?.(m.method, m.params);
  });
  ws.addEventListener('close', () => {
    for (const w of waiting.values()) w.fail(new Error('Chrome закрився'));
    waiting.clear();
  });
  const send = (method, params = {}, sessionId) =>
    new Promise((done, fail) => {
      const id = ++seq;
      waiting.set(id, { done, fail, method });
      ws.send(JSON.stringify({ id, method, params, sessionId }));
    });

  return {
    newPage: (opts) => newPage({ send, listeners, ...opts }),
    close: () => ws.close()
  };
}

async function newPage(opts) {
  const { send: raw, listeners, site, bank, size, shots, violation, reroute = {}, onLoad = '', context = '', who = { now: null } } = opts;
  const browserContextId = context || (await raw('Target.createBrowserContext')).browserContextId;
  const { targetId } = await raw('Target.createTarget', { url: 'about:blank', browserContextId });
  const { sessionId } = await raw('Target.attachToTarget', { targetId, flatten: true });
  const send = (method, params) => raw(method, params, sessionId);
  let closed = false;
  let tabs = 1;
  const kids = [];

  const page = { errors: [], blocked: [], shots: [] };

  /* ---------- Сторож запитів ---------- */
  const b64 = (s) => Buffer.from(s).toString('base64');
  const headers = (o) => Object.entries(o).map(([name, value]) => ({ name, value }));
  const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*, content-type', 'access-control-allow-methods': 'GET, POST, OPTIONS' };

  async function guard({ requestId, request, resourceType }) {
    const u = new URL(request.url);
    const pass = () => send('Fetch.continueRequest', { requestId });
    const abort = () => send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
    const give = (responseCode, h, body = '') => send('Fetch.fulfillRequest', { requestId, responseCode, responseHeaders: headers(h), body: b64(body) });
    const go = (location) => give(302, { location });

    // база й воркер першої доріжки → свої; сторінка підміни не бачить
    if (reroute[u.host]) {
      u.host = reroute[u.host];
      return send('Fetch.continueRequest', { requestId, url: u.href });
    }
    if (u.host === 'api.novaposhta.ua') {
      if (request.method === 'OPTIONS') return give(204, CORS);
      const body = request.postData ?? (await send('Network.getRequestPostData', { requestId }).catch(() => ({}))).postData;
      const answer = novaPoshta(JSON.parse(body || '{}'));
      if (!answer) violation('немає готової відповіді Нової Пошти: ' + body);
      return give(200, { ...CORS, 'content-type': 'application/json' }, JSON.stringify(answer ?? { success: false, errors: ['stand'] }));
    }
    if (who.now && ['identitytoolkit.googleapis.com', 'securetoken.googleapis.com'].includes(u.host)) {
      if (request.method === 'OPTIONS') return give(204, CORS);
      const { uid, email, name, token } = who.now;
      return give(200, { ...CORS, 'content-type': 'application/json' }, JSON.stringify(u.host.startsWith('secure')
        ? { access_token: token, id_token: token, refresh_token: 'stand', expires_in: '3600', token_type: 'Bearer', user_id: uid, project_id: '1' }
        : { users: [{ localId: uid, email, displayName: name, emailVerified: who.now.verified, validSince: '1700000000', providerUserInfo: [{ providerId: 'google.com', federatedId: '1', rawId: '1', email, displayName: name }] }] }));
    }
    if (resourceType === 'Document' && request.method === 'GET') {
      // «Оплатити ще раз» складає адресу рахунку саме, минаючи pageUrl
      if (u.host === 'pay.monobank.ua') return go(bank.pageOf(u.pathname.slice(1)));
      if (u.host === 'reyter.men') return go(site + u.pathname + u.search);
    }
    if (isCounter(u.hostname)) return abort();
    if (request.method === 'GET' && ['Image', 'Font', 'Stylesheet'].includes(resourceType)) return pass();
    if (request.method !== 'GET' || isProd(u.hostname)) violation(`браузер пішов назовні: ${request.method} ${u.host}${u.pathname}`);
    else page.blocked.push(`${request.method} ${u.host}${u.pathname}`);
    return abort();
  }

  listeners.set(sessionId, (method, p) => {
    if (method === 'Fetch.requestPaused') {
      // сторінку закрили раніше, ніж ми відповіли, — запиту вже немає
      void guard(p).catch((e) => closed || /Invalid InterceptionId/.test(e.message) || page.errors.push('сторож: ' + e.message));
    }
    if (method === 'Runtime.exceptionThrown') page.errors.push(p.exceptionDetails.exception?.description?.slice(0, 400) || p.exceptionDetails.text);
    if (method === 'Runtime.consoleAPICalled' && p.type === 'error') {
      page.errors.push(p.args.map((a) => a.value ?? a.description ?? '').join(' ').slice(0, 400));
    }
    if (method === 'Page.javascriptDialogOpening') void send('Page.handleJavaScriptDialog', { accept: true });
  });

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Network.enable');
  // усе своє — http, усе чуже — https: локальні запити сторож не гальмує
  const moved = Object.entries(reroute).filter(([from, to]) => from !== to).map(([from]) => ({ urlPattern: `http://${from}/*` }));
  await send('Fetch.enable', { patterns: [{ urlPattern: 'https://*' }, ...moved] });
  // кілька сценаріїв водночас: кожна сторінка має думати, що вона на екрані
  await send('Emulation.setFocusEmulationEnabled', { enabled: true });
  // значок розробника Next висить у кутку й лізе на знімки
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `{const s=new CSSStyleSheet();s.replaceSync('nextjs-portal{display:none!important}');document.adoptedStyleSheets=[s]}\n${onLoad}`
  });

  /* ---------- Дії ---------- */
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };

  /* Спільні для всіх дій функції на боці сторінки. */
  const LIB = `
    const norm = (s) => String(s ?? '').replace(/\\s+/g, ' ').trim().toLowerCase();
    const seen = (e) => { const r = e.getBoundingClientRect(), c = getComputedStyle(e); return r.width > 0 && r.height > 0 && c.visibility !== 'hidden'; };
    const own = () => location.origin === ${JSON.stringify(site)};
    const alive = (e) => !own() || Object.keys(e).some((k) => k.startsWith('__reactFiber'));
    const CLICKS = 'button, a, label, summary, select, [role=button], [role=option], [role=tab], input[type=submit]';
    const byText = (text, within) => {
      const want = norm(text), all = [...(within ? document.querySelector(within) ?? document.createElement('i') : document).querySelectorAll(CLICKS)].filter(seen);
      const label = (e) => norm(e.innerText || e.value || e.getAttribute('aria-label'));
      return all.find((e) => label(e) === want) || all.filter((e) => label(e).includes(want)).sort((a, b) => label(a).length - label(b).length)[0];
    };
    const field = (key) => {
      try { const e = document.querySelector(key); if (e) return e; } catch {}
      const want = norm(key);
      const l = [...document.querySelectorAll('label')].filter(seen).find((x) => norm(x.innerText).startsWith(want));
      return l ? l.control || l.querySelector('input, textarea, select') : [...document.querySelectorAll('input, textarea')].find((x) => seen(x) && norm(x.placeholder).startsWith(want));
    };`;
  const inPage = (body) => evaluate(`(() => {${LIB}\n${body}})()`);

  const screenNow = () => evaluate('location.href + "\\n" + (document.body?.innerText || "").replace(/\\s+/g, " ").slice(0, 700)').catch(() => '');
  const wait = async (what, fn, timeout = 15_000) => {
    try {
      return await until(what, fn, { timeout });
    } catch (e) {
      const file = await page.shot('збій').catch(() => '');
      throw new Error(`${e.message}\n    на екрані: ${await screenNow()}\n    знімок: ${file}`);
    }
  };

  async function clickAt(what, find) {
    const at = await wait(what, () =>
      inPage(`
        const e = ${find};
        if (!e || !seen(e) || !alive(e)) return null;
        if (e.disabled) throw new Error('кнопка вимкнена');
        e.scrollIntoView({ block: 'center', behavior: 'instant' });
        const a = e.getBoundingClientRect(), x = a.left + a.width / 2, y = a.top + a.height / 2;
        const top = document.elementFromPoint(x, y);
        if (!top || !(e.contains(top) || top.closest('label')?.control === e)) {
          throw new Error('накрито елементом ' + (top ? top.tagName + '.' + top.className : 'поза екраном'));
        }
        // їде анімація — чекаємо, поки стане на місце
        const key = Math.round(x) + ':' + Math.round(y), was = e.__standAt; e.__standAt = key;
        // миша рахує від видимого вікна, а воно на телефоні буває зсунуте
        const v = visualViewport;
        return was === key ? { x: (x - v.offsetLeft) * v.scale, y: (y - v.offsetTop) * v.scale } : null;`)
    );
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
      await send('Input.dispatchMouseEvent', { type, ...at, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: 1 });
    }
  }

  Object.assign(page, {
    size: async (name) => {
      await send('Emulation.setDeviceMetricsOverride', SIZES[name]);
      page.sizeName = name;
    },
    /** Ширина (і висота) в пікселях — коли двох розмірів замало. */
    width: (px, height) => send('Emulation.setDeviceMetricsOverride', { ...SIZES[px < 700 ? 'phone' : 'wide'], width: px, ...(height ? { height } : {}) }),
    /** Відкрити шлях сайту (або повну адресу) й дочекатись, поки оживе. */
    open: async (to) => {
      const url = to.startsWith('http') ? to : site + to;
      const r = await send('Page.navigate', { url });
      if (r.errorText) throw new Error(`не відкрилось ${url}: ${r.errorText}`);
      await page.ready();
    },
    ready: () => wait('сторінка завантажиться', () =>
      inPage(`return document.readyState === 'complete' && [document.querySelector('main') || document.body.firstElementChild].every((e) => e && alive(e))`), 30_000),
    /** Кнопка «назад» браузера. */
    back: async () => {
      const { currentIndex, entries } = await send('Page.getNavigationHistory');
      if (!currentIndex) throw new Error('назад нікуди');
      await send('Page.navigateToHistoryEntry', { entryId: entries[currentIndex - 1].id });
      await sleep(300);
    },
    url: () => evaluate('location.href'),
    waitUrl: (part, timeout) => wait(`адреса з «${part}»`, async () => (await page.url()).includes(part) && inPage(`return document.readyState === 'complete'`), timeout),
    /** Натиснути видиму кнопку, посилання, підпис чи пункт списку. */
    click: (text, { within } = {}) => clickAt(`натиснути «${text}»`, `byText(${JSON.stringify(text)}, ${JSON.stringify(within ?? null)})`),
    clickOn: (selector) => clickAt(`натиснути ${selector}`, `[...document.querySelectorAll(${JSON.stringify(selector)})].find(seen)`),
    /** Вписати в поле; key — селектор, початок підпису або підказки. */
    fill: async (key, value) => {
      await wait(`поле «${key}»`, () =>
        inPage(`const e = field(${JSON.stringify(key)}); if (!e || !seen(e) || !alive(e) || e.disabled) return false;
          e.scrollIntoView({ block: 'center', behavior: 'instant' }); e.focus(); e.select?.(); return document.activeElement === e;`));
      if (String(value)) await send('Input.insertText', { text: String(value) });
      else for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
      await wait(`поле «${key}» прийме значення`, () => inPage(`return (field(${JSON.stringify(key)})?.value ?? '') !== '' || ${JSON.stringify(!String(value))}`));
    },
    /** Натиснути Enter там, де зараз фокус. */
    enter: async () => {
      for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, ...(type === 'keyDown' ? { text: '\r' } : {}) });
    },
    /** Поле з підказками: набрати й вибрати пункт. */
    pick: async (key, query, option) => {
      if (query) await page.fill(key, query);
      else await clickAt(`поле «${key}»`, `field(${JSON.stringify(key)})`);
      await clickAt(`пункт «${option}»`, `[...document.querySelectorAll('[role=option]')].find((e) => seen(e) && norm(e.innerText).includes(${JSON.stringify(norm(option))}))`);
    },
    select: (key, value) => wait(`вибір «${key}»`, () =>
      inPage(`const e = field(${JSON.stringify(key)}); if (!e || !alive(e)) return false;
        const o = [...e.options].find((x) => x.value === ${JSON.stringify(value)} || norm(x.text) === norm(${JSON.stringify(value)})); if (!o) return false;
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(e, o.value); e.dispatchEvent(new Event('change', { bubbles: true })); return true;`)),
    /** Видимий текст сторінки або елемента, пробіли зведено до одного. */
    text: async (selector = 'body') => (await evaluate(`document.querySelector(${JSON.stringify(selector)})?.innerText ?? ''`)).replace(/\s+/g, ' ').trim(),
    has: async (text) => norm(await page.text()).includes(norm(text)),
    waitText: (text, timeout) => wait(`текст «${text}»`, () => page.has(text), timeout),
    waitGone: (text, timeout) => wait(`зникне «${text}»`, async () => !(await page.has(text)), timeout),
    /** Сума в гривнях із елемента: «1 180 грн» → 1180. */
    money: async (selector) => {
      const m = /(\d[\d\s]*)\s*(грн|uah|₴)/i.exec(await page.text(selector));
      if (!m) throw new Error(`у ${selector} немає суми: «${await page.text(selector)}»`);
      return Number(m[1].replace(/\s/g, ''));
    },
    storage: (key) => evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(key)}))`),
    eval: evaluate,
    /** Знімок сторінки на всю висоту; повертає шлях. */
    shot: async (name) => {
      mkdirSync(shots, { recursive: true });
      const file = join(shots, `${String(page.shots.length + 1).padStart(2, '0')}-${name}-${page.sizeName}.png`);
      // приклеєна шапка інакше лягає посеред знімка
      const y = await evaluate("(() => { const y = scrollY; scrollTo({ top: 0, behavior: 'instant' }); return y; })()");
      await sleep(150);
      const { cssContentSize: c } = await send('Page.getLayoutMetrics');
      const { data } = await send('Page.captureScreenshot', {
        captureBeyondViewport: true,
        clip: { x: 0, y: 0, width: SIZES[page.sizeName].width, height: Math.min(6000, Math.max(c.height, SIZES[page.sizeName].height)), scale: 1 }
      });
      writeFileSync(file, Buffer.from(data, 'base64'));
      page.shots.push(file);
      await evaluate(`scrollTo({ top: ${y}, behavior: 'instant' })`);
      return file;
    },
    /** Той самий екран на телефоні й на компʼютері. */
    shotBoth: async (name) => {
      const was = page.sizeName;
      for (const one of Object.keys(SIZES)) {
        await page.size(one);
        await sleep(250);
        await page.shot(name);
      }
      await page.size(was);
      await sleep(150);
    },
    /** Що назбирав значок розробника Next («1 Issue»); порожньо — нічого. */
    issues: () => evaluate("document.querySelector('nextjs-portal')?.shadowRoot?.querySelector('[data-issues-open]')?.textContent ?? ''").catch(() => ''),
    /** Скрипт, який стартує на кожній сторінці до сайту. */
    always: (source) => send('Page.addScriptToEvaluateOnNewDocument', { source }),
    /** Ще одна вкладка тієї самої людини: сховище браузера спільне. */
    tab: async () => {
      const next = await newPage({ ...opts, context: browserContextId, who, shots: shots + '-' + ++tabs });
      kids.push(next);
      return next;
    },
    /** Закрити вкладку посеред роботи — запити, що вже пішли, підуть. */
    kill: async () => {
      closed = true;
      await send('Page.close').catch(() => {});
      listeners.delete(sessionId);
    },
    /** Звʼязок із базою чи воркером зник (і вернувся): mute(s.db.host). */
    mute: (host, on = true) => send('Network.setBlockedURLs', {
      urls: on ? [host, ...Object.keys(reroute).filter((x) => reroute[x] === host)].map((x) => `*${x}*`) : []
    }),
    /** Пошту підтвердили за посиланням із листа, в іншій вкладці. */
    confirmMail: () => { Object.assign(who.now, { verified: true, token: who.now.sure }); },
    /** Увійти в кабінет: сесія лягає туди, де її шукає Firebase Auth.
     *  stale — пошту щойно підтвердили, а токен іще каже «ні»;
     *  verified: false — ще не підтвердили, далі confirmMail(). */
    login: async ({ email = 'member@example.com', uid = 'uid-member', name = 'Петро Учасник', stale = false, verified = true } = {}) => {
      const now = Date.now();
      const part = (x) => Buffer.from(JSON.stringify(x)).toString('base64url');
      const made = (verified) => part({ alg: 'none', typ: 'JWT' }) + '.' + part({
        iss: 'https://securetoken.google.com/reyter-18d2c', aud: 'reyter-18d2c', sub: uid, user_id: uid, email, email_verified: verified, name,
        iat: Math.floor(now / 1000), exp: Math.floor(now / 1000) + 3600, auth_time: Math.floor(now / 1000), firebase: { identities: { email: [email] }, sign_in_provider: 'google.com' }
      }) + '.';
      const token = made(verified);
      who.now = { uid, email, name, token, verified, sure: made(true) };
      const key = /apiKey:\s*'([^']+)'/.exec(readFileSync(new URL('../../lib/firebase.ts', import.meta.url), 'utf8'))[1];
      const user = {
        uid, email, emailVerified: verified, displayName: name, isAnonymous: false, apiKey: key, appName: '[DEFAULT]', createdAt: String(now), lastLoginAt: String(now),
        providerData: [{ providerId: 'google.com', uid: '1', displayName: name, email, phoneNumber: null, photoURL: null }],
        stsTokenManager: { refreshToken: 'stand', accessToken: stale ? made(false) : token, expirationTime: now + 3_500_000 }
      };
      await send('Page.navigate', { url: site + '/robots.txt' });
      await wait('порожня сторінка', () => evaluate("location.pathname === '/robots.txt' && document.readyState === 'complete'"));
      await evaluate(`(async () => {
        const db = await new Promise((ok, no) => {
          const r = indexedDB.open('firebaseLocalStorageDb', 1);
          r.onupgradeneeded = () => r.result.createObjectStore('firebaseLocalStorage', { keyPath: 'fbase_key' });
          r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error);
        });
        await new Promise((ok, no) => {
          const tx = db.transaction('firebaseLocalStorage', 'readwrite');
          tx.objectStore('firebaseLocalStorage').put({ fbase_key: ${JSON.stringify(`firebase:authUser:${key}:[DEFAULT]`)}, value: ${JSON.stringify(user)} });
          tx.oncomplete = ok; tx.onerror = () => no(tx.error);
        });
        db.close();
      })()`);
    },
    close: async () => {
      for (const kid of kids) {
        page.errors.push(...kid.errors);
        page.blocked.push(...kid.blocked);
      }
      closed = true;
      listeners.delete(sessionId);
      await raw('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
    }
  });

  await page.size(size);
  return page;
}
