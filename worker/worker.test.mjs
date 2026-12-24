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
  sendMetaPurchase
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
