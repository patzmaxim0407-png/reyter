import assert from 'node:assert/strict';

/* ============================================================
   Заплановані розсилки — проти підробленого Resend
   ------------------------------------------------------------
   Справжній Resend тут не чіпається НІКОЛИ: у ньому живі
   покупці. fetch підмінено моделлю, яка поводиться так, як
   описано в документації Resend: розсилка читає свій сегмент у
   мить відправлення, scheduled → cancel → draft, PATCH лише
   чернеток і запланованих, DELETE лише їх же, груп на
   безкоштовному тарифі три.

   node broadcast.test.mjs
   ============================================================ */

const { default: worker } = await import('./worker.js');

function fakeResend() {
  const segments = new Map(); // id → { id, name, members:Set }
  const contacts = new Map(); // email → { id, email }
  const broadcasts = new Map(); // id → { id, status, segment_id, scheduled_at, subject, html }
  const calls = [];
  let n = 0;
  const id = (p) => p + '_' + ++n;
  const json = (body, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

  /** Що з розсилкою станеться «в мить відправлення»: хто в її
   *  сегменті ЗАРАЗ. */
  function deliver(bid) {
    const b = broadcasts.get(bid);
    b.status = 'sent';
    b.got = [...(segments.get(b.segment_id)?.members || [])].sort();
    return b.got;
  }

  async function fetch(url, init = {}) {
    const u = new URL(String(url));
    assert.equal(u.origin, 'https://api.resend.com', 'лише Resend: ' + url);
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : {};
    const path = u.pathname;
    calls.push({ method, path, body });
    let m;

    if (path === '/segments' && method === 'GET') {
      return json({ data: [...segments.values()].map((s) => ({ id: s.id, name: s.name })) });
    }
    if (path === '/segments' && method === 'POST') {
      if (segments.size >= 3) return json({ name: 'validation_error', message: 'Segment limit reached' }, 422);
      const s = { id: id('seg'), name: body.name, members: new Set() };
      segments.set(s.id, s);
      return json({ id: s.id, name: s.name });
    }
    if ((m = path.match(/^\/segments\/([^/]+)$/))) {
      const s = segments.get(m[1]);
      if (!s) return json({ message: 'not found' }, 404);
      if (method === 'GET') return json({ id: s.id, name: s.name });
      if (method === 'DELETE') {
        segments.delete(s.id);
        return json({ id: s.id, deleted: true });
      }
    }
    if ((m = path.match(/^\/segments\/([^/]+)\/contacts$/))) {
      const s = segments.get(m[1]);
      if (!s) return json({ message: 'not found' }, 404);
      return json({ data: [...s.members].map((e) => ({ id: contacts.get(e).id, email: e })), has_more: false });
    }
    if (path === '/contacts' && method === 'POST') {
      if (contacts.has(body.email)) return json({ message: 'exists' }, 409);
      contacts.set(body.email, { id: id('c'), email: body.email });
      (body.segments || []).forEach((x) => segments.get(x.id)?.members.add(body.email));
      return json({ id: contacts.get(body.email).id });
    }
    if ((m = path.match(/^\/contacts\/([^/]+)\/segments\/([^/]+)$/))) {
      const email = decodeURIComponent(m[1]);
      const s = segments.get(m[2]);
      if (!s || !contacts.has(email)) return json({ message: 'not found' }, 404);
      if (method === 'POST') s.members.add(email);
      if (method === 'DELETE') s.members.delete(email);
      return json({ ok: true });
    }
    if (path === '/broadcasts' && method === 'POST') {
      if (!segments.has(body.segment_id)) return json({ message: 'segment not found' }, 422);
      const b = {
        id: id('bc'),
        segment_id: body.segment_id,
        subject: body.subject,
        html: body.html,
        scheduled_at: body.scheduled_at || null,
        status: body.send ? (body.scheduled_at ? 'scheduled' : 'queued') : 'draft'
      };
      broadcasts.set(b.id, b);
      return json({ id: b.id });
    }
    if ((m = path.match(/^\/broadcasts\/([^/]+)$/))) {
      const b = broadcasts.get(m[1]);
      if (!b) return json({ message: 'not found' }, 404);
      if (method === 'GET') return json({ id: b.id, status: b.status, scheduled_at: b.scheduled_at, segment_id: b.segment_id });
      if (method === 'DELETE') {
        if (b.status !== 'draft' && b.status !== 'scheduled') return json({ message: 'cannot delete' }, 422);
        broadcasts.delete(b.id);
        return json({ id: b.id, deleted: true });
      }
      if (method === 'PATCH') {
        if (b.status !== 'draft' && b.status !== 'scheduled') return json({ message: 'cannot update' }, 422);
        Object.assign(b, {
          subject: body.subject ?? b.subject,
          html: body.html ?? b.html,
          segment_id: body.segment_id ?? b.segment_id
        });
        return json({ id: b.id });
      }
    }
    if ((m = path.match(/^\/broadcasts\/([^/]+)\/cancel$/))) {
      const b = broadcasts.get(m[1]);
      if (!b) return json({ message: 'not found' }, 404);
      if (b.status === 'scheduled') b.status = 'draft';
      else if (b.status === 'queued') b.status = 'canceled';
      else return json({ message: 'cannot cancel' }, 422);
      return json({ id: b.id });
    }
    if ((m = path.match(/^\/broadcasts\/([^/]+)\/send$/))) {
      const b = broadcasts.get(m[1]);
      if (!b) return json({ message: 'not found' }, 404);
      if (fake.failSend) return json({ message: 'boom' }, 500);
      if (b.status !== 'draft') return json({ message: 'not a draft' }, 422);
      b.scheduled_at = body.scheduled_at || null;
      b.status = body.scheduled_at ? 'scheduled' : 'queued';
      return json({ id: b.id });
    }
    return json({ message: 'unexpected ' + method + ' ' + path }, 500);
  }

  const fake = { fetch, segments, contacts, broadcasts, calls, deliver, failSend: false };
  return fake;
}

function fakeKV() {
  const values = new Map();
  return {
    values,
    async get(key, type) {
      const v = values.get(key) ?? null;
      return type === 'json' && v ? JSON.parse(v) : v;
    },
    async put(key, value) { values.set(key, value); },
    async delete(key) { values.delete(key); },
    async list({ prefix }) {
      return { keys: [...values.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true };
    }
  };
}

const kv = fakeKV();
const env = { RESEND_KEY: 're_test', ADMIN_KEY: 'admin', MAIL_FROM: 'REYTER <hi@reyter.men>', CAPI_PENDING: kv };
const fake = fakeResend();
const realFetch = globalThis.fetch;
globalThis.fetch = fake.fetch;

async function call(body) {
  const req = new Request('https://reyter.example.workers.dev', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://admin.reyter.men' },
    body: JSON.stringify({ key: 'admin', ...body })
  });
  const res = await worker.fetch(req, env, { waitUntil() {} });
  return res.json();
}

const letter = { subject: 'Знижка для найцінніших', text: 'Привіт.\n\nДругий абзац.', button: 'До магазину' };
const vip = [{ email: 'a@x.ua', name: 'Анна' }, { email: 'b@x.ua', name: 'Богдан' }];
const all = [...vip, { email: 'c@x.ua', name: 'Віра' }, { email: 'd@x.ua', name: 'Гліб' }];
const inHours = (h) => new Date(Date.now() + h * 3600_000).toISOString();

try {
  /* ---------- Ключ адміністратора ---------- */
  {
    const r = await call({ type: 'mk-plans', key: 'wrong' });
    assert.equal(r.ok, false);
    assert.match(r.error, /ADMIN_KEY/);
  }

  /* ---------- «Пізніше» через спільну групу заборонено ----------
     Раніше «через 15 хвилин» ставило в розклад розсилку на
     СПІЛЬНУ групу, яку наступна розсилка переписувала. */
  {
    const r = await call({ type: 'mk-send', people: vip, at: 'in 15 min', ...letter });
    assert.equal(r.ok, false);
    assert.equal([...fake.broadcasts.values()].length, 0, 'нічого не поставлено в розклад');
  }

  /* ---------- Час ---------- */
  {
    const past = await call({ type: 'mk-plan', people: vip, at: inHours(-1), ...letter });
    assert.equal(past.ok, false);
    assert.match(past.error, /минув/);
    const far = await call({ type: 'mk-plan', people: vip, at: inHours(24 * 31), ...letter });
    assert.equal(far.ok, false);
    assert.match(far.error, /30 днів/);
    const junk = await call({ type: 'mk-plan', people: vip, at: 'in 15 min', ...letter });
    assert.equal(junk.ok, false);
    assert.equal(fake.segments.size, 0, 'жодної групи не заведено');
  }

  /* ---------- Запланувати: своя група ---------- */
  const at1 = inHours(48);
  const plan = await call({
    type: 'mk-plan', people: vip, at: at1, who: 'vip', loyal: 'any', audience: 'Найцінніші', ...letter
  });
  assert.equal(plan.ok, true, plan.error);
  assert.equal(plan.saved, true);
  const b1 = fake.broadcasts.get(plan.id);
  assert.equal(b1.status, 'scheduled');
  assert.equal(b1.scheduled_at, new Date(at1).toISOString(), 'у Resend іде ISO, а не «in …»');
  const planSeg = fake.segments.get(b1.segment_id);
  assert.ok(planSeg.name.startsWith('REYTER · план'), 'група розсилки своя');
  assert.deepEqual([...planSeg.members].sort(), ['a@x.ua', 'b@x.ua']);
  const rec = JSON.parse(kv.values.get('mk-plan:' + plan.id));
  assert.equal(rec.letter.subject, letter.subject);
  assert.equal(rec.letter.text, letter.text);
  assert.equal(rec.who, 'vip');
  assert.equal(rec.count, 2);

  /* ---------- ГОЛОВНА ПАСТКА: розсилка «зараз» усім ----------
     Не має чіпати групу запланованої. */
  {
    const now = await call({ type: 'mk-send', people: all, ...letter, subject: 'Усім' });
    assert.equal(now.ok, true, now.error);
    const sharedId = fake.broadcasts.get(now.id).segment_id;
    assert.notEqual(sharedId, b1.segment_id, 'спільна група — не група запланованої');
    assert.deepEqual([...planSeg.members].sort(), ['a@x.ua', 'b@x.ua'], 'запланована група не змінилась');
    /* А тепер «настає» відправлення запланованої — вона йде тим,
       кого обрали, а не тим, кому писали останнім. */
    assert.deepEqual(fake.deliver(plan.id), ['a@x.ua', 'b@x.ua']);
    fake.broadcasts.get(plan.id).status = 'scheduled'; // повертаємо для наступних кроків
  }

  /* ---------- Список ---------- */
  {
    const r = await call({ type: 'mk-plans' });
    assert.equal(r.ok, true);
    assert.equal(r.plans.length, 1);
    assert.equal(r.plans[0].id, plan.id);
    assert.equal(r.plans[0].status, 'scheduled');
    assert.equal(r.plans[0].letter.subject, letter.subject);
  }

  /* ---------- Змінити: той самий id, новий час, нові люди ---------- */
  const at2 = inHours(72);
  {
    const r = await call({
      type: 'mk-plan-edit', id: plan.id, people: all, at: at2, who: 'all', loyal: 'any', ...letter, subject: 'Нова тема'
    });
    assert.equal(r.ok, true, r.error);
    const b = fake.broadcasts.get(plan.id);
    assert.equal(fake.broadcasts.size, 2, 'нової розсилки не зʼявилось — лише одна запланована й одна «зараз»');
    assert.equal(b.status, 'scheduled');
    assert.equal(b.scheduled_at, new Date(at2).toISOString());
    assert.equal(b.subject, 'Нова тема');
    assert.deepEqual([...fake.segments.get(b.segment_id).members].sort(), ['a@x.ua', 'b@x.ua', 'c@x.ua', 'd@x.ua']);
    const saved = JSON.parse(kv.values.get('mk-plan:' + plan.id));
    assert.equal(saved.at, new Date(at2).toISOString());
    assert.equal(saved.letter.subject, 'Нова тема');
    assert.equal(saved.paused, false);
    /* Порядок: зняти з розкладу → переписати → поставити знову. */
    const seq = fake.calls
      .filter((c) => c.path.startsWith('/broadcasts/' + plan.id))
      .map((c) => c.method + ' ' + c.path.replace(plan.id, 'ID'));
    const tail = seq.slice(seq.lastIndexOf('POST /broadcasts/ID/cancel'));
    assert.deepEqual(tail, ['POST /broadcasts/ID/cancel', 'PATCH /broadcasts/ID', 'POST /broadcasts/ID/send']);
  }

  /* ---------- Зміна зламалась посередині — людина знає ---------- */
  {
    fake.failSend = true;
    const r = await call({ type: 'mk-plan-edit', id: plan.id, people: vip, at: at2, ...letter });
    fake.failSend = false;
    assert.equal(r.ok, false);
    assert.equal(r.paused, true);
    assert.match(r.error, /НЕ піде/);
    assert.equal(fake.broadcasts.get(plan.id).status, 'draft', 'не піде — і так і сказано');
    const list = await call({ type: 'mk-plans' });
    assert.equal(list.plans[0].status, 'draft', 'у списку видно, що вона знята');
    /* Повторне збереження ставить її назад. */
    const again = await call({ type: 'mk-plan-edit', id: plan.id, people: vip, at: at2, ...letter });
    assert.equal(again.ok, true, again.error);
    assert.equal(fake.broadcasts.get(plan.id).status, 'scheduled');
  }

  /* ---------- Надто близько до відправлення — не змінюємо ---------- */
  {
    const near = JSON.parse(kv.values.get('mk-plan:' + plan.id));
    const keep = near.at;
    near.at = new Date(Date.now() + 60_000).toISOString();
    kv.values.set('mk-plan:' + plan.id, JSON.stringify(near));
    const r = await call({ type: 'mk-plan-edit', id: plan.id, people: vip, at: at2, ...letter });
    assert.equal(r.ok, false);
    assert.match(r.error, /двох хвилин/);
    assert.equal(fake.broadcasts.get(plan.id).status, 'scheduled', 'розклад не чіпали');
    near.at = keep;
    kv.values.set('mk-plan:' + plan.id, JSON.stringify(near));
  }

  /* ---------- Межа груп ---------- */
  {
    const p2 = await call({ type: 'mk-plan', people: vip, at: inHours(5), ...letter });
    assert.equal(p2.ok, true, p2.error);
    /* Груп уже три: спільна + дві заплановані. */
    const before = fake.broadcasts.size;
    const p3 = await call({ type: 'mk-plan', people: vip, at: inHours(6), ...letter });
    assert.equal(p3.ok, false);
    assert.match(p3.error, /три/);
    assert.equal(fake.broadcasts.size, before, 'без групи розсилку не створено');

    /* Друга пішла — її група звільняється, і місце знову є. */
    fake.deliver(p2.id);
    const p4 = await call({ type: 'mk-plan', people: vip, at: inHours(6), ...letter });
    assert.equal(p4.ok, true, p4.error);
    assert.equal(kv.values.has('mk-plan:' + p2.id), false, 'запис про надіслану прибрано');

    /* ---------- Скасувати ---------- */
    const segOf4 = fake.broadcasts.get(p4.id).segment_id;
    const c = await call({ type: 'mk-plan-cancel', id: p4.id });
    assert.equal(c.ok, true, c.error);
    assert.equal(fake.broadcasts.has(p4.id), false, 'розсилку видалено — вона не піде');
    assert.equal(fake.segments.has(segOf4), false, 'її групу прибрано');
    assert.equal(kv.values.has('mk-plan:' + p4.id), false);

    const again = await call({ type: 'mk-plan-cancel', id: p4.id });
    assert.equal(again.ok, false);
  }

  /* ---------- Спільна розсилка не бере групу запланованої ----------
     Навіть коли інших груп немає зовсім. */
  {
    const shared = [...fake.segments.values()].find((s) => !s.name.startsWith('REYTER · план'));
    fake.segments.delete(shared.id);
    const now = await call({ type: 'mk-send', people: vip, ...letter });
    assert.equal(now.ok, true, now.error);
    assert.ok(!fake.segments.get(fake.broadcasts.get(now.id).segment_id).name.startsWith('REYTER · план'));
  }
} finally {
  globalThis.fetch = realFetch;
}

console.log('✓ Заплановані розсилки: своя група, зміна, скасування, межі');
