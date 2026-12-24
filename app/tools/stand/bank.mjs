/* Макет Monobank: ті самі методи, що їх кличе воркер, сторінка
   рахунку з кнопками й вебхук із підписом ECDSA P-256.

   Поведінка — за документацією банку й за тим, що магазин уже бачив
   наживо: кошик мусить зійтися із сумою до копійки, інакше рахунку
   не буде; повернений платіж у виписці лишається success, а про
   повернення каже cancelList; виписка — не довша за 31 день. */
import { createServer } from 'node:http';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const uah = (kop) => (kop / 100).toLocaleString('uk-UA') + ' грн';
const bad = (errText, status = 400, errCode = 'BAD_REQUEST') => ({ status, json: { errCode, errText } });
const good = (json = {}) => ({ status: 200, json });
const returned = (inv) => inv.cancelList.reduce((n, c) => n + c.amount, 0);

const KNOBS = () => ({
  /** Текст відмови: наступні рахунки не створюються, поки не ''. */
  refuse: '',
  /** true — усі вебхуки губляться, число — стільки наступних. */
  lose: 0,
  /** Кожен вебхук приходить двічі, обидва разом. */
  twice: false,
  /** Затримка вебхука, мс. */
  hookDelay: 0,
  /** Скільки платіж висить у processing, мс. */
  settle: 0,
  /** На скільки мс виписка відстає від оплати. */
  lag: 0,
  /** За скільки мс відкривається сторінка рахунку. Не нуль навмисно:
   *  доки вона вантажиться, сайт дописує в базу решту замовлення, і
   *  миттєвий банк обривав би те, що наживо встигає. */
  pageDelay: 300,
  /** Посилання на рахунок забирає застосунок банку: браузер лишається
   *  там, де був. */
  app: false
});

export async function openBank({ port, site, token, violation }) {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const pubkey = Buffer.from(publicKey.export({ type: 'spki', format: 'pem' })).toString('base64');

  const invoices = new Map();
  const bank = {
    invoices,
    knobs: KNOBS(),
    /** 'der' — як справжній банк; 'raw' — для воркера, що DER ще не
     *  розуміє. Обирає стенд, коли піднімається. */
    signing: 'der',
    /** Журнали: що просив воркер і як приймав вебхуки. */
    calls: [],
    hooks: [],
    /** Коли людина відкривала сторінку рахунку: { invoiceId, at }. */
    opened: [],
    reset() {
      invoices.clear();
      bank.knobs = KNOBS();
      bank.calls = [];
      bank.hooks = [];
      bank.opened = [];
    },
    url: `http://localhost:${port}`,
    pageOf: (id) => `http://localhost:${port}/${id}`,

    /** Рахунок за його номером або останній за номером замовлення. */
    invoice(key) {
      const v = invoices.get(key) ?? [...invoices.values()].filter((x) => x.reference === key).pop();
      if (!v) throw new Error('у банку немає рахунку ' + key);
      if (v.status === 'created' && Date.now() > Date.parse(v.createdDate) + v.validity * 1000) move(v, 'expired');
      return v;
    },
    byOrder: (num) => [...invoices.values()].filter((x) => x.reference === num),

    async pay(key) {
      const v = bank.invoice(key);
      if (v.status !== 'created' && v.status !== 'failure') return false;
      v.paidAt = Date.now();
      if (bank.knobs.settle) {
        move(v, 'processing');
        void bank.hook(v);
        await sleep(bank.knobs.settle);
      }
      move(v, 'success');
      void bank.hook(v);
      return true;
    },
    fail(key, why = 'Недостатньо коштів на картці') {
      const v = bank.invoice(key);
      if (v.status !== 'created') return false;
      v.failureReason = why;
      move(v, 'failure');
      void bank.hook(v);
      return true;
    },
    /** Строк рахунку минув. Вебхука про це банк не шле. */
    expire(key) {
      const v = bank.invoice(key);
      if (v.status === 'created') move(v, 'expired');
    },
    refund(key, kop) {
      const v = bank.invoice(key);
      const left = v.amount - returned(v);
      const sum = kop ?? left;
      if (v.status !== 'success' || !sum || sum > left) return false;
      v.cancelList.push({ amount: sum, ccy: 980, date: new Date().toISOString() });
      if (sum === left) {
        move(v, 'reversed');
        void bank.hook(v);
      }
      return true;
    },

    /** Надіслати вебхук про теперішній стан рахунку. Не «ok» — банк
     *  повторює ще двічі (справжній — за 60 і 600 секунд, тут — одразу). */
    async hook(key, { force = false } = {}) {
      const v = typeof key === 'string' ? bank.invoice(key) : key;
      if (!v.webHookUrl) return;
      // стан фіксуємо зараз: затриманий вебхук розповідає про минуле
      const body = JSON.stringify(view(v));
      const k = bank.knobs;
      if (k.lose && !force) {
        if (k.lose !== true) k.lose -= 1;
        bank.hooks.push({ invoiceId: v.invoiceId, status: JSON.parse(body).status, http: 0, lost: true });
        return;
      }
      if (k.hookDelay && !force) await sleep(k.hookDelay);
      await Promise.all(Array.from({ length: k.twice && !force ? 2 : 1 }, () => deliver(v, body)));
    },

    /** Відповідь на запит воркера до api.monobank.ua. */
    api(method, path, query, headers, body) {
      const r = answer(method, path, query, headers, body);
      bank.calls.push({ method, path, query: Object.fromEntries(query), body, status: r.status, answer: r.json });
      return r;
    }
  };

  function move(v, status) {
    v.status = status;
    v.modifiedDate = new Date().toISOString();
  }

  const view = (v) => ({
    invoiceId: v.invoiceId,
    status: v.status,
    ...(v.failureReason && v.status === 'failure' ? { failureReason: v.failureReason, errCode: '59' } : {}),
    amount: v.amount,
    ccy: 980,
    ...(v.paidAt ? { finalAmount: v.status === 'failure' ? 0 : v.amount - returned(v) } : {}),
    createdDate: v.createdDate,
    modifiedDate: v.modifiedDate,
    reference: v.reference,
    destination: v.destination,
    ...(v.cancelList.length ? { cancelList: v.cancelList.map((c) => ({ status: 'success', amount: c.amount, ccy: 980, createdDate: c.date, modifiedDate: c.date })) } : {})
  });

  bank.sign = (body, how = bank.signing) =>
    sign('sha256', Buffer.from(body), { key: privateKey, dsaEncoding: how === 'raw' ? 'ieee-p1363' : 'der' }).toString('base64');

  async function deliver(v, body) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      const log = { invoiceId: v.invoiceId, status: JSON.parse(body).status, http: 0, attempt };
      bank.hooks.push(log);
      try {
        const r = await fetch(v.webHookUrl, { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-sign': bank.sign(body) } });
        log.http = r.status;
        await r.text();
        if (r.ok) return;
      } catch (e) {
        log.error = e.message;
      }
      await sleep(250);
    }
  }

  function answer(method, path, query, headers, body) {
    if (headers.get('x-token') !== token) return bad("forbidden", 403, 'FORBIDDEN');
    const known = (id) => (invoices.has(id) ? bank.invoice(id) : null);
    const unknown = bad('invoice not found', 404, 'NOT_FOUND');

    switch (`${method} ${path}`) {
      case 'GET /pubkey':
        return good({ key: pubkey });
      case 'POST /invoice/create':
        return create(body);
      case 'GET /invoice/status': {
        const v = known(query.get('invoiceId'));
        return v ? good(view(v)) : unknown;
      }
      case 'POST /invoice/remove': {
        const v = known(body.invoiceId);
        if (!v) return unknown;
        if (v.status !== 'created') return bad('invoice is already in status ' + v.status);
        move(v, 'expired');
        return good();
      }
      case 'POST /invoice/cancel': {
        const v = known(body.invoiceId);
        if (!v) return unknown;
        if (body.amount !== undefined && body.ccy !== 980) return bad('wrong cancel amount or ccy');
        if (!bank.refund(v.invoiceId, body.amount)) return bad('wrong cancel amount or ccy');
        return good({ status: 'success', createdDate: v.modifiedDate, modifiedDate: v.modifiedDate });
      }
      case 'GET /statement': {
        const from = Number(query.get('from'));
        const to = Number(query.get('to')) || Math.floor(Date.now() / 1000);
        if (!from || to - from > 31 * 24 * 3600) return bad('period must be no more than 31 days');
        const list = [...invoices.values()]
          .filter((v) => v.paidAt && Date.now() - v.paidAt >= bank.knobs.lag)
          // секунди: межі вікна воркер теж дає цілими
          .filter((v) => Math.floor(v.paidAt / 1000) >= from && Math.floor(v.paidAt / 1000) <= to)
          .map((v) => ({
            invoiceId: v.invoiceId,
            status: v.status === 'reversed' ? 'success' : v.status,
            maskedPan: '444403******1902',
            date: new Date(v.paidAt).toISOString(),
            paymentScheme: 'full',
            amount: v.amount,
            profitAmount: v.amount,
            ccy: 980,
            reference: v.reference,
            ...(v.cancelList.length ? { cancelList: v.cancelList } : {})
          }));
        return good({ list });
      }
      case 'GET /invoice/fiscal-checks':
        return good({ checks: [] });
      case 'GET /invoice/receipt':
        return bad('receipt not ready');
      default:
        violation(`банк не знає методу ${method} ${path}`);
        return bad('unknown method', 404);
    }
  }

  function create(b) {
    if (bank.knobs.refuse) return bad(bank.knobs.refuse);
    if (!Number.isInteger(b?.amount) || b.amount <= 0) return bad("invalid 'amount'");
    if (b.ccy !== undefined && b.ccy !== 980) return bad("invalid 'ccy'");
    const info = b.merchantPaymInfo || {};
    let sum = 0;
    for (const x of info.basketOrder || []) {
      if (!x.name || !x.code || !(x.qty > 0) || !Number.isInteger(x.sum) || x.sum < 0) return bad("invalid 'basketOrder' item");
      let row = x.sum * x.qty;
      for (const d of x.discounts || []) {
        if (!['DISCOUNT', 'EXTRA_CHARGE'].includes(d.type) || !['VALUE', 'PERCENT'].includes(d.mode) || !(d.value > 0)) {
          return bad("invalid 'discounts'");
        }
        const off = d.mode === 'PERCENT' ? Math.round((x.sum * x.qty * d.value) / 100) : d.value;
        row += d.type === 'DISCOUNT' ? -off : off;
      }
      if (row < 0) return bad("invalid 'discounts': more than item total");
      sum += row;
    }
    if (info.basketOrder?.length && sum !== b.amount) return bad(`basket sum ${sum} does not match amount ${b.amount}`);

    const now = new Date().toISOString();
    const v = {
      invoiceId: '2612' + randomBytes(8).toString('hex'),
      status: 'created',
      amount: b.amount,
      reference: info.reference || '',
      destination: info.destination || '',
      basket: info.basketOrder || [],
      redirectUrl: b.redirectUrl || '',
      webHookUrl: b.webHookUrl || '',
      validity: b.validity || 24 * 3600,
      createdDate: now,
      modifiedDate: now,
      cancelList: []
    };
    if (v.webHookUrl && !['127.0.0.1', 'localhost'].includes(new URL(v.webHookUrl).hostname)) {
      violation('вебхук рахунку веде назовні: ' + v.webHookUrl);
      v.webHookUrl = '';
    }
    invoices.set(v.invoiceId, v);
    return good({ invoiceId: v.invoiceId, pageUrl: bank.pageOf(v.invoiceId) });
  }

  /* ---------- Сторінка рахунку ---------- */

  /** redirectUrl зашитий у воркері на живий домен — підміняємо хост. */
  function back(v) {
    const u = new URL(v.redirectUrl);
    if (u.host !== 'reyter.men') violation('повернення з банку веде на чужий сайт: ' + v.redirectUrl);
    return site + u.pathname + u.search;
  }

  const page = (v) => `<!doctype html><html lang="uk"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Рахунок ${esc(v.reference)}</title><style>body{font:16px system-ui;max-width:420px;margin:24px auto;padding:0 16px}
h1{font-size:34px;margin:8px 0}li{margin:6px 0}button{display:block;width:100%;padding:14px;margin:10px 0;font:inherit;border:1px solid #999;border-radius:10px;background:#fff}
button.main{background:#111;color:#fff}</style><p>Макет банку · ${esc(v.destination)}</p><h1 id="sum" data-kop="${v.amount}">${uah(v.amount)}</h1>
<p id="state">Стан: ${v.status}</p><ul>${v.basket
    .map((x) => `<li>${esc(x.name)} × ${x.qty} — ${uah(x.sum * x.qty)}${(x.discounts || []).map((d) => ` (−${uah(d.value)})`).join('')}</li>`)
    .join('')}</ul>${
    v.status === 'created'
      ? `<form method="post"><button class="main" name="do" value="pay">Оплатити ${uah(v.amount)}</button>
<button name="do" value="fail">Відмова</button><button name="do" value="close">Закрити</button></form>`
      : '<p>Цей рахунок уже не можна оплатити.</p><form method="post"><button name="do" value="close">Закрити</button></form>'
  }`;

  const server = createServer(async (req, res) => {
    const id = req.url.slice(1).split('?')[0];
    if (!invoices.has(id)) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('Рахунок не знайдено');
      return;
    }
    const v = bank.invoice(id);
    if (req.method !== 'POST') {
      bank.opened.push({ invoiceId: id, at: Date.now() });
      if (bank.knobs.app) {
        res.writeHead(204).end();
        return;
      }
      await sleep(bank.knobs.pageDelay);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page(v));
      return;
    }
    let text = '';
    for await (const part of req) text += part;
    const act = new URLSearchParams(text).get('do');
    // оплату не чекаємо: справжній банк теж повертає людину раніше, ніж дійде вебхук
    if (act === 'pay') void bank.pay(id);
    if (act === 'fail') bank.fail(id);
    res.writeHead(303, { location: back(v) }).end();
  });
  await new Promise((done, fail) => server.on('error', fail).listen(port, done));
  bank.close = () => {
    server.closeAllConnections();
    server.close();
  };
  return bank;
}
