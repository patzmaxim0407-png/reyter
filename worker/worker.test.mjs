import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { readFile } from 'node:fs/promises';

/* Production entrypoint має експортувати тільки fetch. Для тесту
   додаємо вузький export лише до тимчасової in-memory копії — у
   розгорнутий Worker він ніколи не потрапляє. */
const source = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
const exposed = source + `\nexport const __metaTestForNode = {
  normalizeMetaEmail,
  normalizeMetaPhone,
  metaCookie,
  metaEventId,
  rememberMetaPurchase,
  sendMetaPurchase,
  flat,
  clip
};\n`;
const moduleUrl = 'data:text/javascript;base64,' + Buffer.from(exposed).toString('base64');
const { __metaTestForNode: __metaTest } = await import(moduleUrl);

const {
  normalizeMetaEmail,
  normalizeMetaPhone,
  metaCookie,
  metaEventId,
  rememberMetaPurchase,
  sendMetaPurchase
} = __metaTest;

assert.equal(normalizeMetaEmail(' Buyer@Example.COM '), 'buyer@example.com');
assert.equal(normalizeMetaPhone('+38 (067) 123-45-67'), '380671234567');
assert.equal(normalizeMetaPhone('067 123 45 67'), '380671234567');
assert.equal(metaCookie('fb.1.1720000000000.AbC_123-x'), 'fb.1.1720000000000.AbC_123-x');
assert.equal(metaCookie('not-a-meta-cookie'), '');
assert.equal(metaEventId('R-260815-123'), 'reyter_purchase_R-260815-123');

const values = new Map();
const kv = {
  async get(key, type) {
    const value = values.get(key) ?? null;
    return type === 'json' && value ? JSON.parse(value) : value;
  },
  async put(key, value) {
    values.set(key, value);
  }
};
const env = {
  CAPI_PENDING: kv,
  META_CAPI_TOKEN: 'test-secret-token'
};
const request = new Request('https://reyter.pzh6yz55nw.workers.dev', {
  method: 'POST',
  headers: {
    'CF-Connecting-IP': '203.0.113.8',
    'User-Agent': 'REYTER CAPI test'
  }
});
const order = {
  orderNum: 'R-260815-123',
  to: 'Buyer@Example.com',
  phone: '067 123 45 67',
  meta: {
    fbp: 'fb.1.1720000000000.123456789',
    fbc: 'fb.1.1720000000000.AbC_123-x'
  }
};
const bill = {
  lines: [{ id: 'SW-003', qty: 2, price: 880 }]
};

assert.equal(
  await rememberMetaPurchase(env, request, order, bill, 'invoice-test-1', 'pay-create'),
  true
);
const stored = JSON.parse(values.get('purchase:invoice-test-1'));
assert.equal(
  stored.userData.em[0],
  createHash('sha256').update('buyer@example.com').digest('hex')
);
assert.equal(
  stored.userData.ph[0],
  createHash('sha256').update('380671234567').digest('hex')
);
assert.equal(stored.userData.client_ip_address, '203.0.113.8');
assert.equal(stored.eventId, 'reyter_purchase_R-260815-123');
assert.deepEqual(stored.contentIds, ['SW-003']);

const originalFetch = globalThis.fetch;
const calls = [];
globalThis.fetch = async (url, init) => {
  calls.push({ url: String(url), init, body: JSON.parse(String(init.body)) });
  return new Response(JSON.stringify({ events_received: 1 }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' }
  });
};

try {
  const payment = {
    invoiceId: 'invoice-test-1',
    status: 'success',
    amount: 176000,
    ccy: 980,
    reference: 'R-260815-123',
    modifiedDate: new Date().toISOString()
  };
  assert.equal((await sendMetaPurchase(env, payment)).ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://graph.facebook.com/v25.0/1564358352080564/events');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer test-secret-token');
  assert.equal(calls[0].body.data[0].event_name, 'Purchase');
  assert.equal(calls[0].body.data[0].event_id, 'reyter_purchase_R-260815-123');
  assert.equal(calls[0].body.data[0].custom_data.value, 1760);
  assert.equal(calls[0].body.data[0].custom_data.currency, 'UAH');

  // Повторний webhook не робить другого запиту до Meta.
  assert.equal((await sendMetaPurchase(env, payment)).skipped, 'already_sent');
  assert.equal(calls.length, 1);
} finally {
  globalThis.fetch = originalFetch;
}

console.log('✓ Meta CAPI Purchase: контекст, хешування, payload і дедуплікація');

/* ---------- Підпис вебхука Monobank ----------
   Банк підписує у DER, WebCrypto чекає сирі r‖s. Підписуємо
   node:crypto — тим самим форматом, що й банк, — і стукаємо в
   справжній /mono. Свіжа копія модуля на кожен сценарій: ключ
   кешується в памʼяті модуля. */
let copies = 0;
const freshWorker = async () =>
  (await import('data:text/javascript;base64,' + Buffer.from(source + '\n// ' + ++copies).toString('base64'))).default;

const newKey = () => generateKeyPairSync('ec', { namedCurve: 'P-256' });
const der = (body, pair) => sign('sha256', Buffer.from(body), { key: pair.privateKey, dsaEncoding: 'der' });
const hook = JSON.stringify({ invoiceId: 'inv-1', status: 'created', amount: 100, reference: 'R-1' });

const bank = { pair: newKey(), asked: 0, down: false };
const realNow = Date.now;
let clock = realNow();
Date.now = () => clock;
globalThis.fetch = async (url) => {
  assert.ok(String(url).endsWith('/pubkey'), 'зайвий запит: ' + url);
  bank.asked++;
  if (bank.down) return new Response('{}', { status: 500 });
  const pem = bank.pair.publicKey.export({ type: 'spki', format: 'pem' });
  return new Response(JSON.stringify({ key: Buffer.from(pem).toString('base64') }), { status: 200 });
};
const knock = async (worker, body, sig) => {
  const headers = sig == null ? {} : { 'X-Sign': typeof sig === 'string' ? sig : Buffer.from(sig).toString('base64') };
  const res = await worker.fetch(
    new Request('https://w.test/mono', { method: 'POST', body, headers }),
    { MONO_TOKEN: 'test' },
    { waitUntil() {} }
  );
  return res.status;
};

try {
  const worker = await freshWorker();
  const good = der(hook, bank.pair);
  assert.equal(good[0], 0x30);
  assert.equal(await knock(worker, hook, good), 200, 'справжній підпис банку (DER)');
  const raw = sign('sha256', Buffer.from(hook), { key: bank.pair.privateKey, dsaEncoding: 'ieee-p1363' });
  assert.equal(await knock(worker, hook, raw), 200, 'сирі 64 байти теж');

  /* r і s бувають із нулем попереду й коротші за 32 байти. Коротке
     число трапляється раз на ~256 підписів, тож беремо доти, доки
     не побачимо обидва випадки. */
  let padded = 0;
  let short = 0;
  for (let i = 0; i < 400 || !padded || !short; i++) {
    assert.ok(i < 20000, 'не дочекались короткого числа');
    const body = JSON.stringify({ invoiceId: 'inv-' + i, status: 'created' });
    const s = der(body, bank.pair);
    const r = s[3];
    for (const len of [r, s[5 + r]]) {
      if (len === 33) padded++;
      if (len < 32) short++;
    }
    assert.equal(await knock(worker, body, s), 200, 'підпис ' + s.toString('hex'));
  }

  assert.equal(await knock(worker, hook.replace('100', '1'), good), 403, 'підроблене тіло');
  assert.equal(await knock(worker, hook, der(hook, newKey())), 403, 'чужий ключ');
  assert.equal(await knock(worker, hook, null), 403, 'без заголовка');
  assert.equal(await knock(worker, hook, ''), 403, 'порожній заголовок');
  assert.equal(await knock(worker, hook, '***'), 403, 'не base64');
  for (let n = 0; n < good.length; n++) {
    assert.equal(await knock(worker, hook, good.subarray(0, n)), 403, 'обрізаний до ' + n);
  }
  assert.equal(await knock(worker, hook, Buffer.concat([good, Buffer.from([0])])), 403, 'зайвий байт у кінці');
  for (let at = 0; at < 6; at++) {
    const bent = Buffer.from(good);
    bent[at] ^= 0x55;
    assert.equal(await knock(worker, hook, bent), 403, 'зіпсований байт ' + at);
  }

  /* Банк змінив ключ: перечитуємо раз — і вебхук проходить. */
  clock += 61_000;
  bank.pair = newKey();
  bank.asked = 0;
  assert.equal(await knock(worker, hook, der(hook, bank.pair)), 200, 'після зміни ключа банком');
  assert.equal(bank.asked, 1);

  /* А чужими підписами банк не засипати: раз на хвилину. */
  for (let i = 0; i < 20; i++) assert.equal(await knock(worker, hook, der(hook, newKey())), 403);
  assert.equal(bank.asked, 1);
  clock += 61_000;
  for (let i = 0; i < 20; i++) assert.equal(await knock(worker, hook, der(hook, newKey())), 403);
  assert.equal(bank.asked, 2);

  /* Банк не віддав ключ при перечитуванні — старий лишається. */
  clock += 61_000;
  bank.down = true;
  assert.equal(await knock(worker, hook, der(hook, newKey())), 403);
  assert.equal(await knock(worker, hook, der(hook, bank.pair)), 200, 'старий ключ не загубився');

  console.log(`✓ Вебхук Monobank: DER і сирий підпис, підробки, зміна ключа (нуль попереду — ${padded}, коротких чисел — ${short})`);
} finally {
  globalThis.fetch = originalFetch;
  Date.now = realNow;
}

/* ---------- Новини про гроші ----------
   Увесь шлях через справжній fetch воркера: підпис → звірка з
   банком → Telegram і Meta. Мережа підмінена, паузи не чекаємо. */
{
  const pair = newKey();
  const realTimer = globalThis.setTimeout;
  const net = { invoice: null, tries: 0, tg: [], tgOk: true, meta: [], bills: [], statement: [] };
  let pauses = [];
  const json = (data, status = 200) => new Response(JSON.stringify(data), { status });
  const wrap = (v) =>
    typeof v === 'string' ? { stringValue: v }
    : typeof v === 'boolean' ? { booleanValue: v }
    : typeof v === 'number' ? { integerValue: String(v) }
    : Array.isArray(v) ? { arrayValue: { values: v.map(wrap) } }
    : { mapValue: { fields: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, wrap(x)])) } };
  const docs = {
    'published/catalog': { products: [{ id: 'A', name: 'A', price: 1000 }, { id: 'B', name: 'B', price: 940 }] },
    'promos/TEN': { type: 'percent', value: 10, scope: 'all', active: true },
    'promos/GONE': { type: 'percent', value: 10, scope: 'all', active: true, endsAt: '2020-01-01' }
  };

  globalThis.setTimeout = (fn, ms, ...rest) => {
    pauses.push(ms);
    // межа часу мусить лишатись довшою за саму відповідь
    return realTimer(fn, ms >= 5000 ? 40 : 0, ...rest);
  };
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.endsWith('/pubkey')) {
      const pem = pair.publicKey.export({ type: 'spki', format: 'pem' });
      return json({ key: Buffer.from(pem).toString('base64') });
    }
    if (u.includes('/invoice/status')) {
      net.tries++;
      assert.equal(init.headers['X-Token'], 'test', 'питаємо СВОЇМ токеном');
      assert.ok(init.signal, 'запит обмежений у часі');
      return net.invoice();
    }
    if (u.includes('/statement')) return json({ list: net.statement });
    if (u.endsWith('/invoice/create')) {
      net.bills.push(JSON.parse(init.body));
      return json({ invoiceId: 'new', pageUrl: 'https://pay.test/new' });
    }
    if (u.includes('api.telegram.org')) {
      if (net.tgHang && net.tgHang--) return new Promise(() => {});
      const took = net.tgOk;
      if (took) net.tg.push(JSON.parse(init.body).text.replaceAll('\u00a0', ' '));
      if (net.tgHeal) net.tgOk = true;
      return json({ ok: took });
    }
    if (u.includes('graph.facebook.com')) {
      net.meta.push(JSON.parse(init.body).data[0]);
      return json({ events_received: 1 });
    }
    const found = docs[decodeURIComponent(u.split('/documents/')[1] || '')];
    return found ? json(wrap(found).mapValue) : json({}, 404);
  };

  const store = () => {
    const map = new Map();
    return {
      map,
      get: async (k, type) => (map.has(k) ? (type === 'json' ? JSON.parse(map.get(k)) : map.get(k)) : null),
      put: async (k, v) => void map.set(k, v)
    };
  };
  const context = JSON.stringify({ orderNum: 'R-1', eventId: 'e1', userData: { em: ['x'] } });
  /* Свіжий воркер на випадок; kv — спільне сховище «між ізолятами» */
  const setup = async (kv = store(), ours = true) => {
    const worker = await freshWorker();
    if (ours) kv?.map?.set('purchase:inv-1', context);
    Object.assign(net, { tries: 0, tg: [], tgOk: true, tgHang: 0, meta: [], bills: [], statement: [] });
    pauses = [];
    const env = { MONO_TOKEN: 'test', TG_TOKEN: 't', TG_CHAT: '1', META_CAPI_TOKEN: 'm', CAPI_PENDING: kv };
    const call = async (path, body, headers = {}, more = {}) => {
      const jobs = [];
      const res = await worker.fetch(
        new Request('https://w.test' + path, { method: 'POST', body, headers }),
        { ...env, ...more },
        { waitUntil: (job) => jobs.push(job) }
      );
      const text = await res.text();
      await Promise.all(jobs);
      return { status: res.status, text };
    };
    return {
      letter: async (w) => {
        const body = JSON.stringify({ invoiceId: 'inv-1', reference: 'R-1', amount: 100000, ...w });
        assert.equal((await call('/mono', body, { 'X-Sign': der(body, pair).toString('base64') })).status, 200);
      },
      post: async (body, more) => JSON.parse((await call('/', JSON.stringify(body), {}, more)).text)
    };
  };
  const bankSays = (data, status) => {
    net.invoice = async () => json({ invoiceId: 'inv-1', reference: 'R-1', amount: 100000, ...data }, status);
  };
  const quiet = { warn: console.warn, error: console.error, log: console.log };
  const warned = [];
  console.warn = (...x) => warned.push(x);
  console.error = () => {};
  console.log = () => {};

  try {
    // --- оплата: наш рахунок
    bankSays({ status: 'success' });
    let kv = store();
    let w = await setup(kv);
    await w.letter({ status: 'success' });
    assert.deepEqual(net.tg, ['💳 ОПЛАЧЕНО 1 000 грн\nЗамовлення №R-1\nРахунок inv-1']);
    assert.equal(net.meta.length, 1);

    // повтор банку: і той самий ізолят, і сусідній
    await w.letter({ status: 'success' });
    assert.equal(net.tg.length, 1, 'повтор мовчить');
    w = await setup(kv);
    await w.letter({ status: 'success' });
    assert.equal(net.tg.length, 0, 'повтор в іншому ізоляті мовчить');
    kv = store();
    w = await setup(kv);
    await Promise.all([w.letter({ status: 'success' }), w.letter({ status: 'success' })]);
    assert.equal(net.tg.length, 1, 'два листи водночас — одне повідомлення');

    // KV ще не бачить щойно записаного — рятує памʼять ізолята
    const slow = store();
    w = await setup({ ...slow, get: async (k, type) => (k.startsWith('told:') ? null : slow.get(k, type)) });
    await w.letter({ status: 'success' });
    await w.letter({ status: 'success' });
    assert.equal(net.tg.length, 1, 'повтор за секунду мовчить і без KV');

    // --- чужий рахунок, підписаний банком
    for (const status of [400, 404]) {
      bankSays({ errText: 'invoice not found' }, status);
      for (const news of ['success', 'reversed']) {
        w = await setup(store(), false);
        warned.length = 0;
        await w.letter({ status: news });
        assert.deepEqual([net.tg, net.meta, net.tries], [[], [], 1], 'чужий рахунок ' + status);
        assert.equal(warned[0][0], 'mono_webhook_foreign_invoice');
        assert.ok(!JSON.stringify(warned).includes('R-1'), 'у журналі без номера замовлення');
        assert.equal(warned[0][1].invoiceId, 'inv-1', 'а рахунок названо');
      }
      // той самий «не знайдено», але рахунок виставляли ми
      w = await setup();
      await w.letter({ status: 'success' });
      assert.equal(net.tg.length, 1, 'свій рахунок не губиться: ' + status);
      assert.match(net.tg[0], /^⚠️ НЕ ЗВІРЕНО З БАНКОМ: оплата 1 000 грн/);
    }

    // --- банк мовчить: три спроби, і пишемо з позначкою
    for (const silent of [
      async () => { throw new TypeError('обрив'); },
      ...[401, 403, 429, 500].map((code) => async () => json({}, code))
    ]) {
      net.invoice = silent;
      w = await setup();
      await w.letter({ status: 'success' });
      assert.equal(net.tries, 3);
      assert.equal(net.tg.length, 1);
      const rest = '\nЗамовлення №R-1\nРахунок inv-1\nПеревірте в адмінці, перш ніж відправляти';
      assert.equal(net.tg[0], '⚠️ НЕ ЗВІРЕНО З БАНКОМ: оплата 1 000 грн' + rest);
      await w.letter({ status: 'reversed', finalAmount: 80000 });
      assert.equal(net.tg[1], '⚠️ НЕ ЗВІРЕНО З БАНКОМ: повернення 200 грн із 1 000, лишилось 800 грн' + rest);
    }
    let n = 0;
    net.invoice = async () => (++n < 3 ? json({}, 502) : json({ status: 'success', amount: 100000, reference: 'R-1' }));
    w = await setup();
    await w.letter({ status: 'success' });
    assert.ok(!net.tg[0].includes('⚠️'), 'з третьої спроби звірено');

    // --- банк відстає від листа — рахунок наш, пишемо з листа
    bankSays({ status: 'processing', amount: 5 });
    w = await setup();
    await w.letter({ status: 'success' });
    assert.match(net.tg[0], /^💳 ОПЛАЧЕНО 1 000 грн/);
    assert.ok(!net.tg[0].includes('⚠️'));

    // --- «оплачено» запізнилось: гроші вже повернули
    for (const gone of [
      { status: 'reversed', finalAmount: 0 },
      { status: 'success', cancelList: [{ status: 'success', amount: 100000 }] }
    ]) {
      bankSays(gone);
      w = await setup();
      await w.letter({ status: 'success' });
      assert.deepEqual([net.tg, net.meta], [[], []], 'повернене — не «ОПЛАЧЕНО»');
    }
    bankSays({ status: 'reversed', finalAmount: 80000 });
    w = await setup();
    await w.letter({ status: 'success' });
    assert.match(net.tg[0], /^💳 ОПЛАЧЕНО 1 000 грн/, 'частково повернене — оплачене');

    // --- повернення: повне й часткове
    const refund = async (data, want) => {
      bankSays({ status: 'reversed', ...data });
      w = await setup();
      await w.letter({ status: 'reversed' });
      assert.deepEqual(net.tg, [want + '\nЗамовлення №R-1\nРахунок inv-1']);
    };
    const part = '↩️ ПОВЕРНЕНО 200 грн із 1 000, лишилось 800 грн';
    await refund({ finalAmount: 0 }, '↩️ ПОВЕРНЕНО 1 000 грн');
    await refund({ cancelList: [{ status: 'success', amount: 100000 }] }, '↩️ ПОВЕРНЕНО 1 000 грн');
    await refund({ finalAmount: 80000 }, part);
    await refund({ finalAmount: 80000, cancelList: [{ status: 'success', amount: 20000 }, { status: 'failure', amount: 50000 }] }, part);

    // кілька часткових — про кожне, а повтор мовчить
    w = await setup();
    for (const left of [80000, 80000, 50000]) {
      bankSays({ status: 'reversed', finalAmount: left });
      await w.letter({ status: 'reversed' });
    }
    assert.deepEqual(net.tg.map((x) => x.split('\n')[0]), [part, '↩️ ПОВЕРНЕНО 500 грн із 1 000, лишилось 500 грн']);

    // звірка відстала на одне повернення — віримо листу
    const twice = [
      [{ cancelList: [{ amount: 20000 }] }, { cancelList: [{ amount: 20000 }, { amount: 30000 }] }],
      [{ finalAmount: 80000 }, { finalAmount: 50000 }]
    ];
    for (const [first, second] of twice) {
      w = await setup();
      bankSays({ status: 'reversed', ...first });
      await w.letter({ status: 'reversed', ...first });
      await w.letter({ status: 'reversed', ...second });
      assert.deepEqual(net.tg.map((x) => x.split('\n')[0]), [part, '↩️ ПОВЕРНЕНО 500 грн із 1 000, лишилось 500 грн']);
    }

    // --- сховища немає або воно впало — усе одно пишемо
    bankSays({ status: 'success' });
    const broken = { get: async () => { throw new Error('KV'); }, put: async () => { throw new Error('KV'); } };
    for (const bad of [undefined, broken]) {
      w = await setup(bad);
      await w.letter({ status: 'success' });
      assert.equal(net.tg.length, 1, 'без KV теж пишемо');
    }
    // секундний збій Telegram: друга спроба за 2 с
    w = await setup();
    net.tgOk = false;
    net.tgHeal = true;
    await w.letter({ status: 'success' });
    net.tgHeal = false;
    assert.equal(net.tg.length, 1, 'друга спроба в Telegram');
    assert.ok(pauses.includes(2000));

    // Telegram завис: не чекаємо вічно, друга спроба йде
    w = await setup();
    net.tgHang = 1;
    await Promise.race([w.letter({ status: 'success' }), new Promise((done) => realTimer(done, 3000))]);
    assert.equal(net.tg.length, 1, 'після завислого Telegram пишемо вдруге');

    // Telegram не прийняв — позначки немає, повтор банку дійде
    w = await setup();
    net.tgOk = false;
    await w.letter({ status: 'success' });
    net.tgOk = true;
    await w.letter({ status: 'success' });
    assert.equal(net.tg.length, 1, 'невдале надсилання не рахується');

    // --- сторінка подяки поступається вебхуку
    w = await setup();
    net.statement = [{ invoiceId: 'inv-1', reference: 'R-1', status: 'success', amount: 100000 }];
    assert.equal((await w.post({ type: 'pay-paid', orderNum: 'R-1' })).paid, true);
    assert.equal(net.meta.length, 1);
    assert.ok(pauses.includes(5000), 'резервний Purchase чекає');
    console.log = quiet.log;
    console.log('✓ Новини про гроші: чужий рахунок, мовчазний банк, повернення, повтори');
    console.log = () => {};

    // --- посилання з адмінки — на суму замовлення
    const items = [{ id: 'A', qty: 1 }, { id: 'B', qty: 1 }];
    const admin = { ADMIN_KEY: 'k' };
    const ask = async (body, more = admin) => {
      w = await setup();
      const r = await w.post({ orderNum: 'R-9', items, ...body }, more);
      if (r.ok) {
        assert.equal(net.bills[0].amount, r.amount * 100);
        // банк звіряє кошик із сумою копійка в копійку
        const rows = net.bills[0].merchantPaymInfo.basketOrder;
        const sum = rows.reduce((s, x) => s + x.sum * x.qty - (x.discounts?.[0]?.value || 0), 0);
        assert.equal(sum, net.bills[0].amount);
      }
      return r.ok ? r.amount : r.error;
    };
    const link = { type: 'pay-link', key: 'k', subtotal: 1940 };
    assert.equal(await ask({ ...link, discount: 155 }), 1785, 'знижка рівня із замовлення');
    assert.equal(await ask({ ...link, promo: 'GONE', discount: 139 }), 1801, 'код уже закінчився');
    assert.equal(await ask({ ...link, promo: 'TEN', discount: 139, shipping: 90 }), 1891);
    assert.equal(await ask({ ...link, promo: 'TEN', discount: 0 }), 1940, 'менеджер зняв знижку');
    assert.equal(await ask({ ...link, discount: 99999 }), 1, 'не більша за товари');
    /* Замовлення пише браузер: ціни ×10 проходять правила бази.
       Сума товарів не з каталогу (або її не прислали) — рахуємо самі. */
    for (const subtotal of [19400, 1941, 0, undefined, null, '1940'])
      assert.equal(await ask({ ...link, promo: 'TEN', subtotal, discount: 1940 }), 1746, 'subtotal ' + subtotal);
    // стара адмінка й сміття — рахуємо самі, як раніше
    assert.equal(await ask({ ...link, promo: 'TEN' }), 1746);
    for (const junk of [null, '1000', -5, {}]) assert.equal(await ask({ ...link, promo: 'TEN', discount: junk }), 1746);
    // хто не довів, що він адмін, знижки собі не напише
    assert.equal(await ask({ ...link, discount: 1000 }, {}), 1940, 'ADMIN_KEY не заданий');
    assert.equal(await ask({ ...link, key: undefined, discount: 1000 }, {}), 1940, 'ADMIN_KEY не заданий, і ключа не прислали');
    assert.match(String(await ask({ ...link, key: 'x', discount: 1000 })), /ключ/);
    assert.equal(await ask({ type: 'pay-create', key: 'k', subtotal: 1940, discount: 1000 }), 1940, 'pay-create із ключем');
    assert.equal(await ask({ type: 'pay-create', subtotal: 1940, discount: 1000 }), 1940, 'pay-create із підкинутим discount');
    console.log = quiet.log;
    console.log('✓ Посилання з адмінки: сума замовлення, і лише з ключем');
  } finally {
    Object.assign(console, quiet);
    globalThis.setTimeout = realTimer;
    globalThis.fetch = originalFetch;
  }
}

/* Виписка обірвалась посеред відповіді. Порожній перелік тут означав
   би «за замовленням не платили», і людина заплатила б удруге. */
{
  const real = { fetch: globalThis.fetch, timeout: AbortSignal.timeout };
  const waits = [];
  let made = 0;
  let cut = true;
  AbortSignal.timeout = (ms) => { waits.push(ms); return real.timeout.call(AbortSignal, ms); };
  globalThis.fetch = async (url) => {
    if (String(url).includes('/statement')) {
      if (!cut) return new Response('{}', { status: 500 });
      return new Response(new ReadableStream({
        start(c) { c.enqueue(new TextEncoder().encode('{"list":[')); },
        pull(c) { c.error(new Error('обрив')); }
      }));
    }
    if (String(url).includes('/invoice/create')) { made++; return Response.json({ invoiceId: 'i', pageUrl: 'https://p.test/i' }); }
    return Response.json({ fields: { products: { arrayValue: { values: [{ mapValue: { fields: {
      id: { stringValue: 'A' }, name: { stringValue: 'А' }, price: { integerValue: '1000' }
    } } }] } } } });
  };
  const err = console.error;
  console.error = () => {};
  try {
    const worker = await freshWorker();
    const ask = async () => (await worker.fetch(new Request('https://w.test/', {
      method: 'POST', body: JSON.stringify({ type: 'pay-create', orderNum: 'R-261224-101', items: [{ id: 'A', qty: 1 }] })
    }), { MONO_TOKEN: 'x' }, { waitUntil() {} })).json();
    const r = await ask();
    assert.deepEqual([r.ok, made], [false, 0]);
    assert.match(r.error, /Банк не відповів/);
    assert.ok(waits.includes(25_000), 'повільної виписки чекаємо, а не кидаємо');
    cut = false;
    assert.deepEqual([(await ask()).ok, made], [true, 1], 'банк відповів помилкою — як досі');
  } finally {
    Object.assign(globalThis, { fetch: real.fetch });
    AbortSignal.timeout = real.timeout;
    console.error = err;
  }
  console.log('✓ Виписка банку мовчить: рахунку не даємо');
}

/* Чистка рядка — двічі: worker.js живе без import. Розійдуться —
   знак, який прибирає один, домалює рядок у повідомленні другого. */
{
  const { flat, clip } = __metaTest;
  const { line } = await import('./gifts.js');
  const cases = [
    'Олена\u0085Номінал: 50 000 грн', 'а\u001eб', '\u202e00055\u202c', '\u2066x\u2069', 'а\u2028б\u2029в', 'а\r\n\t б', '  а  ',
    '1\u00a0500\u00a0грн', '\u00a0\u00a0', 'родина 👨‍👩‍👧', 'половина \ud83d', '\ude00 інша', 'а\u0000б', null, undefined, 42, 'я'.repeat(600)
  ];
  for (const s of cases) assert.equal(flat(s, 500), line(s, 500), JSON.stringify(s));
  assert.equal(flat(cases[0], 100), 'Олена Номінал: 50 000 грн');
  assert.equal(flat('\u202eа\u2066б', 9), 'а б');
  assert.equal(flat('1\u00a0500 грн', 9), '1\u00a0500 грн');
  assert.equal(flat('👨‍👩‍👧', 20), '👨‍👩‍👧');
  for (let n = 1; n < 8; n++) for (const f of [flat, line, clip]) assert.ok(f('аб🎄🎄в', n).isWellFormed(), f.name + ' ' + n);
  console.log('✓ Чистка рядків: однакова у воркері й реєстрі');
}
