/* ============================================================
   REYTER — реєстр подарункових сертифікатів (Durable Object)
   ------------------------------------------------------------
   Сертифікат — це чужі гроші, які лежать у нас до покупки. Тому
   правда про коди й залишки живе в одному місці — тут. Документ
   замовлення лише памʼятає, що йому відповіли, а доказом не є.

   Чому Durable Object, а не KV: два покупці можуть натиснути
   «Оплатити» з одним кодом в одну мить. Тут екземпляр один,
   операції йдуть по черзі, а кожна — одна транзакція SQLite, без
   жодного await усередині. Списати більше за номінал не вийде,
   хоч би скільки запитів прийшло разом.

   Клас навмисно звичайний, без `extends DurableObject`: інакше
   знадобився б import 'cloudflare:workers', а з ним модуль не
   завантажиться у Node — і грошову логіку не було б чим швидко
   перевіряти (gifts.test.mjs). Ціна — кличемо через fetch, а не
   методами.

   Залишок не зберігається, а рахується:
     номінал − Σ(списано − повернуто) за рядками held і spent.
   Окреме поле «залишок» рано чи пізно розійшлося б із рядками.
   ============================================================ */

/* Без 0/O, 1/I/L та без S, Z, B: код читають із паперу, і там їх
   плутають із 5, 2, 8. */
export const GIFT_ALPHABET = '23456789ACDEFGHJKMNPQRTVWXY';
export const GIFT_MIN = 550;
/* Межа технічна: правила бази приймають замовлення до мільйона
   разом із послугою й доставкою. */
export const GIFT_MAX = 900000;
export const GIFT_FEE = { print: 100, online: 50 };

const SHIPPING_MAX = 5000;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/* Неоплачена купівля стільки лежить у реєстрі, а потім зникає. */
const WAITING_DAYS = 60;
/* Виписка, яку приносить sync, — за 30 днів. Оплати, старшої за
   неї, у ній просто немає, і «нуль» там означає не «повернули», а
   «не видно». */
const STATEMENT_DAYS = 29;
const TELL_TRIES = 5;

const TWINS = {
  А: 'A', В: 'B', Е: 'E', К: 'K', М: 'M', Н: 'H', О: 'O', Р: 'P',
  С: 'C', Т: 'T', Х: 'X', У: 'Y', І: 'I', З: '3'
};
const LOOKALIKE = { S: '5', Z: '2', B: '8' };
const BODY_RE = new RegExp('^[' + GIFT_ALPHABET + ']{10}$');

/** Код у тому вигляді, в якому він лежить у реєстрі, або ''.
 *  Двійник — app/lib/gift.ts; однаковість стереже
 *  app/tools/gift-check.ts. */
export function giftNormalize(raw) {
  if (typeof raw !== 'string' && typeof raw !== 'number') return '';
  const s = String(raw)
    .toUpperCase()
    .replace(/[^\p{L}\p{Nd}]/gu, '')
    .replace(/[АВЕКМНОРСТХУІЗ]/g, (ch) => TWINS[ch]);
  if (!s.startsWith('RG')) return '';
  const body = s.slice(2).replace(/[SZB]/g, (ch) => LOOKALIKE[ch]);
  return BODY_RE.test(body) ? 'RG-' + body.slice(0, 5) + '-' + body.slice(5) : '';
}

/** Новий код. Байти від 243 відкидаємо: 256 на 27 не ділиться, і
 *  без цього перші знаки алфавіту випадали б частіше. */
export function giftCode() {
  const n = GIFT_ALPHABET.length;
  const top = 256 - (256 % n);
  let out = '';
  while (out.length < 10) {
    for (const b of crypto.getRandomValues(new Uint8Array(16))) {
      if (b < top && out.length < 10) out += GIFT_ALPHABET[b % n];
    }
  }
  return 'RG-' + out.slice(0, 5) + '-' + out.slice(5);
}

/** Ціле невідʼємне число або −1. */
const whole = (v) => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v) : NaN;
  return Number.isSafeInteger(n) && n >= 0 ? n : -1;
};
const line = (v, max) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
/* 067… і +38067… — та сама людина. */
const phoneTail = (v) => String(v == null ? '' : v).replace(/\D/g, '').slice(-9);
const no = (reason, error, more) => ({ ok: false, reason, error, ...more });

const BAD_SHAPE = 'Код сертифіката набрано не повністю. Він має вигляд RG-XXXXX-XXXXX';
const MISSING = 'Такого сертифіката немає. Перевірте код';
const BLOCKED = 'Цей сертифікат не діє. Напишіть нам — розберемось';
const EMPTY = 'На цьому сертифікаті вже нічого не лишилось';

/** Купівля: що прийшло з форми → що ляже в реєстр. */
function readBuy(d) {
  const kind = d.kind === 'print' || d.kind === 'online' ? d.kind : '';
  const who = d.who === 'other' ? 'other' : 'self';
  const buyer = d.buyer && typeof d.buyer === 'object' ? d.buyer : {};
  const receiver = d.receiver && typeof d.receiver === 'object' ? d.receiver : {};

  if (!/^G-\d{6}-\d{5}$/.test(String(d.orderNum || ''))) return no('num', 'Хибний номер замовлення');
  const nominal = whole(d.nominal);
  if (nominal < GIFT_MIN || nominal > GIFT_MAX) {
    return no('nominal', nominal > GIFT_MAX
      ? 'Сума завелика для одного сертифіката'
      : 'Мінімальна сума сертифіката — ' + GIFT_MIN + ' грн');
  }
  const toName = line(d.toName, 80);
  if (!toName) return no('name', 'Вкажіть, на чиє імʼя сертифікат');
  if (!kind) return no('contact', 'Оберіть друкований чи електронний сертифікат');
  if (!line(buyer.name, 80) || phoneTail(buyer.phone).length < 8) {
    return no('contact', 'Вкажіть ваше імʼя й телефон');
  }

  const info = {
    who,
    buyer: { name: line(buyer.name, 80), phone: line(buyer.phone, 40), email: line(buyer.email, 120) },
    delivery: line(d.delivery, 200),
    comment: String(d.comment == null ? '' : d.comment).trim().slice(0, 500),
    lang: d.lang === 'en' ? 'en' : 'uk'
  };
  let shipping = 0;

  if (kind === 'print') {
    if (who === 'other') {
      info.receiver = { name: line(receiver.name, 80), phone: line(receiver.phone, 40) };
      if (!info.receiver.name || phoneTail(info.receiver.phone).length < 8) {
        return no('contact', 'Вкажіть імʼя й телефон отримувача');
      }
    }
    shipping = whole(d.shipping ?? 0);
    /* Людина, якій дарують, не має платити за подарунок — навіть
       за його доставку. */
    if (shipping < (who === 'other' ? 1 : 0) || shipping > SHIPPING_MAX) {
      return no('shipping', 'Не вдалося порахувати доставку. Спробуйте ще раз');
    }
  } else {
    info.via = ['email', 'telegram', 'whatsapp', 'viber'].includes(d.via) ? d.via : '';
    info.at = line(d.at, 120);
    if (!info.via || !info.at) return no('contact', 'Вкажіть, куди надіслати сертифікат');
  }

  return { ok: true, nominal, fee: GIFT_FEE[kind], shipping, kind, toName, info };
}

const MIGRATIONS = [
  `CREATE TABLE certs (
     order_num TEXT PRIMARY KEY, code TEXT UNIQUE, nominal INTEGER NOT NULL, fee INTEGER NOT NULL,
     shipping INTEGER NOT NULL, kind TEXT NOT NULL, to_name TEXT NOT NULL, info TEXT NOT NULL,
     state TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', invoice TEXT NOT NULL DEFAULT '',
     got INTEGER NOT NULL DEFAULT 0, made INTEGER NOT NULL, paid INTEGER NOT NULL DEFAULT 0,
     telling INTEGER NOT NULL DEFAULT 0, told INTEGER NOT NULL DEFAULT 0,
     tries INTEGER NOT NULL DEFAULT 0, changed INTEGER NOT NULL
   );
   CREATE TABLE spends (
     order_num TEXT PRIMARY KEY, code TEXT NOT NULL, amount INTEGER NOT NULL,
     returned INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL, state TEXT NOT NULL,
     invoice TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '',
     got INTEGER NOT NULL DEFAULT 0, plain INTEGER NOT NULL DEFAULT 0,
     made INTEGER NOT NULL, changed INTEGER NOT NULL
   );
   CREATE INDEX spends_code ON spends (code);
   CREATE TABLE moves (
     id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, order_num TEXT NOT NULL,
     code TEXT NOT NULL, op TEXT NOT NULL, amount INTEGER NOT NULL, left_after INTEGER NOT NULL,
     who TEXT NOT NULL
   );`
];

const OPS = new Set([
  'create', 'invoice', 'order', 'bank', 'look', 'hold', 'release',
  'back', 'apply', 'block', 'unblock', 'sync', 'told', 'list'
]);

export class GiftLedger {
  constructor(ctx) {
    this.ctx = ctx;
    this.sql = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => this.migrate());
  }

  migrate() {
    this.ctx.storage.transactionSync(() => {
      this.sql.exec('CREATE TABLE IF NOT EXISTS _sql_schema_migrations (id INTEGER PRIMARY KEY, at INTEGER NOT NULL)');
      const have = this.one('SELECT COALESCE(MAX(id), 0) AS n FROM _sql_schema_migrations').n;
      MIGRATIONS.slice(have).forEach((step, i) => {
        for (const q of step.split(';').map((s) => s.trim()).filter(Boolean)) this.sql.exec(q);
        this.sql.exec('INSERT INTO _sql_schema_migrations (id, at) VALUES (?, ?)', have + i + 1, this.now());
      });
    });
  }

  async fetch(request) {
    const d = await request.json().catch(() => null);
    if (!d || !OPS.has(d.op)) return Response.json({ ok: false, error: 'Невідома операція' }, { status: 400 });
    try {
      return Response.json(this.run(d));
    } catch (e) {
      console.error('gift_ledger_failed', { op: d.op, message: String((e && e.message) || e).slice(0, 180) });
      return Response.json({ ok: false, error: 'Збій реєстру' }, { status: 500 });
    }
  }

  /** Одна операція = одна транзакція. Await тут не буває. */
  run(d) {
    return this.ctx.storage.transactionSync(() => this[d.op](d));
  }

  now() {
    return Date.now();
  }

  rows(q, ...args) {
    return this.sql.exec(q, ...args).toArray();
  }

  one(q, ...args) {
    return this.rows(q, ...args)[0] || null;
  }

  cert(num) {
    return this.one('SELECT * FROM certs WHERE order_num = ?', String(num || ''));
  }

  certByCode(code) {
    return this.one('SELECT * FROM certs WHERE code = ?', code);
  }

  spend(num) {
    return this.one('SELECT * FROM spends WHERE order_num = ?', String(num || ''));
  }

  sums(code) {
    return this.one(
      `SELECT COALESCE(SUM(amount - returned), 0) AS used,
              COALESCE(SUM(CASE WHEN state = 'held' THEN amount - returned ELSE 0 END), 0) AS held
         FROM spends WHERE code = ? AND state IN ('held', 'spent')`, code
    );
  }

  left(cert) {
    return cert.nominal - this.sums(cert.code).used;
  }

  /* Мітка рядка. Вона ж і версія: хто прийшов зі старою, той
     запізнився. Тому завжди зростає, навіть у межах мілісекунди. */
  stamp(row) {
    return Math.max(this.now(), row ? row.changed + 1 : 0);
  }

  /** Журнал. amount — зі знаком: сума рядків за кодом і є залишком. */
  move(op, num, code, amount, who) {
    this.sql.exec(
      'INSERT INTO moves (at, order_num, code, op, amount, left_after, who) VALUES (?, ?, ?, ?, ?, ?, ?)',
      this.now(), num, code, op, amount, this.left(this.certByCode(code)), line(who, 20) || 'site'
    );
  }

  certView(row, sums) {
    const s = row.code ? sums || this.sums(row.code) : { used: row.nominal, held: 0 };
    return {
      orderNum: row.order_num, code: row.code || '', nominal: row.nominal, fee: row.fee,
      shipping: row.shipping, kind: row.kind, toName: row.to_name, state: row.state,
      left: row.nominal - s.used, held: s.held, note: row.note,
      got: row.got, made: row.made, paid: row.paid, info: JSON.parse(row.info)
    };
  }

  spendView(row) {
    return {
      orderNum: row.order_num, code: row.code, amount: row.amount, returned: row.returned,
      due: row.due, got: row.got, state: row.state, made: row.made, changed: row.changed, note: row.note
    };
  }

  /* --- Купівля --- */

  create(d) {
    const buy = readBuy(d);
    if (!buy.ok) return buy;
    const now = this.now();
    this.sql.exec(
      "DELETE FROM certs WHERE state = 'waiting' AND got = 0 AND made < ?", now - WAITING_DAYS * DAY
    );

    const was = this.cert(d.orderNum);
    if (was) {
      const mine = phoneTail(JSON.parse(was.info).buyer.phone) === phoneTail(buy.info.buyer.phone);
      if (was.state !== 'waiting' || was.got > 0 || !mine) return no('num', 'Цей номер уже зайнятий');
      /* Рахунок за цим номером ще живий. Міняти суму під ним не
         можна: заплатять стару. Хто його погасив — назве його в
         полі dead. */
      if (was.invoice && was.invoice !== d.dead) return no('busy', 'Є живий рахунок', { invoice: was.invoice });
    }
    const rev = this.stamp(was);
    this.sql.exec(
      `INSERT INTO certs (order_num, nominal, fee, shipping, kind, to_name, info, state, made, changed)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'waiting', ?, ?)
       ON CONFLICT (order_num) DO UPDATE SET nominal = excluded.nominal, fee = excluded.fee,
         shipping = excluded.shipping, kind = excluded.kind, to_name = excluded.to_name,
         info = excluded.info, invoice = '', made = excluded.made, changed = excluded.changed`,
      d.orderNum, buy.nominal, buy.fee, buy.shipping, buy.kind, buy.toName, JSON.stringify(buy.info), now, rev
    );
    return { ok: true, changed: true, rev, cert: this.certView(this.cert(d.orderNum)) };
  }

  /* --- Спільне --- */

  /** Запамʼятати рахунок. rev — та версія рядка, під яку його
   *  просили: якщо рядок відтоді змінився, рахунок уже зайвий, і
   *  той, хто його зробив, мусить його погасити. */
  invoice(d) {
    const cert = this.cert(d.orderNum);
    const row = cert || this.spend(d.orderNum);
    // відповідь загубилась, і нас питають удруге
    if (row && row.invoice && row.invoice === d.invoiceId) return { ok: true, changed: false, rev: row.changed };
    const open = cert
      ? cert.state === 'waiting'
      : row && (row.state === 'held' || (row.state === 'spent' && row.got < row.due) ||
          (row.state === 'back' && row.plain > 0));
    if (!open || row.changed !== d.rev) return no('stale', 'Замовлення щойно змінилось');
    const rev = this.stamp(row);
    this.sql.exec(
      `UPDATE ${cert ? 'certs' : 'spends'} SET invoice = ?, changed = ? WHERE order_num = ?`,
      line(d.invoiceId, 60), rev, d.orderNum
    );
    return { ok: true, changed: true, rev };
  }

  order(d) {
    const cert = this.cert(d.orderNum);
    if (cert) return { ok: true, kind: 'buy', cert: this.certView(cert), invoice: cert.invoice, rev: cert.changed };
    const row = this.spend(d.orderNum);
    if (!row) return { ok: true, kind: '' };
    return {
      ok: true, kind: 'spend', spend: this.spendView(row), invoice: row.invoice, rev: row.changed,
      left: this.left(this.certByCode(row.code))
    };
  }

  /** Гроші за номером: got — чисті, сплачено мінус повернуто.
   *
   *  event — що сталося САМЕ ЗАРАЗ. Повторний виклик із тим самим
   *  числом нічого не міняє й подій не дає, тож вебхук, сторінка
   *  подяки й адмінка можуть приносити ту саму новину скільки
   *  завгодно, а в Telegram піде одне повідомлення. */
  bank(d) {
    const got = whole(d.got);
    if (got < 0) return no('got', 'Хибна сума');
    const cert = this.cert(d.orderNum);
    if (cert) return this.bankCert(cert, got, d.who);
    const row = this.spend(d.orderNum);
    if (row) return this.bankSpend(row, got, d.who);
    return { ok: true, kind: '', changed: false, event: '' };
  }

  bankCert(row, got, who) {
    const num = row.order_num;
    const answer = (event, more) => ({
      ok: true, kind: 'buy', changed: true, event, before: row.got, got,
      cert: this.certView(this.cert(num)), ...more
    });
    if (got === row.got) return { ...answer(''), changed: false };

    const sum = row.nominal + row.fee + row.shipping;
    const now = this.now();
    this.sql.exec('UPDATE certs SET got = ?, changed = ? WHERE order_num = ?', got, this.stamp(row), num);

    if (row.state === 'waiting') {
      if (got < sum) return answer(got > row.got ? 'short' : '');
      let code = giftCode();
      while (this.certByCode(code)) code = giftCode();
      /* Заплатили більше, ніж коштує, — лише коли суму змінили,
         поки йшла оплата. Гроші покупця, тож сліду не губимо. */
      const note = got > sum ? 'Сплачено ' + got + ' грн, а до сплати було ' + sum + ' грн' : '';
      this.sql.exec(
        `UPDATE certs SET state = 'active', code = ?, paid = ?, telling = ?, tries = 1, note = ? WHERE order_num = ?`,
        code, now, now, note, num
      );
      this.move('active', num, code, row.nominal, who);
      return answer('active', { tell: true });
    }

    /* Блокуємо лише на самому переході «гроші були — і їх не
       стало». Інакше сертифікат, який власник розблокував руками,
       блокувався б знову на кожному оновленні адмінки. */
    if (row.state === 'active' && got < row.nominal && row.got >= row.nominal) {
      const used = this.sums(row.code).used;
      this.sql.exec(
        `UPDATE certs SET state = 'blocked', note = ? WHERE order_num = ?`,
        'Кошти за сертифікат повернуто' + (used > 0 ? ', а ' + used + ' грн із нього вже використано' : ''), num
      );
      this.move('block', num, row.code, 0, who);
      return answer('blocked');
    }
    return answer(got > sum && got > row.got ? 'extra' : '');
  }

  bankSpend(row, got, who) {
    const num = row.order_num;
    const cert = this.certByCode(row.code);
    const answer = (event, more) => ({
      ok: true, kind: 'spend', changed: true, event, before: row.got, got,
      spend: this.spendView(this.spend(num)), left: this.left(cert), blocked: cert.state === 'blocked', ...more
    });
    if (got === row.got) return { ...answer(''), changed: false };

    const more = got > row.got;
    this.sql.exec('UPDATE spends SET got = ?, changed = ? WHERE order_num = ?', got, this.stamp(row), num);

    if (row.state === 'held') {
      /* Карткою прийшла повна ціна, разом із тим, що мав закрити
         сертифікат. Значить, платили без нього — віддаємо гроші
         назад на код, інакше людина заплатила б двічі. */
      if (row.amount > 0 && got >= row.amount + row.due) {
        this.sql.exec(`UPDATE spends SET state = 'back', plain = ? WHERE order_num = ?`, got, num);
        this.move('release', num, row.code, row.amount, who);
        return answer('plain');
      }
      if (got < row.due) return answer(more ? 'short' : '');
      this.sql.exec(`UPDATE spends SET state = 'spent' WHERE order_num = ?`, num);
      this.move('spent', num, row.code, 0, who);
      return answer('spent');
    }

    if (row.state === 'spent') {
      if (!more) return answer('');
      if (row.got >= row.due) return answer(got > row.due ? 'extra' : '');
      return answer(got >= row.due ? 'spent' : 'short');
    }

    /* back: списання вже немає, а гроші прийшли. */
    if (!more) return answer('');
    if (row.plain > 0 && got >= row.plain) return answer('plain');
    if (row.returned === 0 && got < row.due) return answer('short');
    /* Старий рахунок оплатили в останню мить, коли резерв уже
       звільнили. Покупець заплатив рівно доплату, тож решту знову
       беремо з коду. Якщо там уже порожньо або сертифікат закрили —
       вирішує людина, але мовчати не можна. */
    if (row.returned === 0 && cert.state === 'active' && this.left(cert) >= row.amount) {
      this.sql.exec(`UPDATE spends SET state = 'spent', plain = 0 WHERE order_num = ?`, num);
      this.move('retake', num, row.code, -row.amount, who);
      return answer('spent', { again: true });
    }
    return answer('lost');
  }

  /* --- Оплата сертифікатом --- */

  look(d) {
    const code = giftNormalize(d.code);
    if (!code) return no('shape', BAD_SHAPE);
    const cert = this.certByCode(code);
    if (!cert) return no('missing', MISSING);
    if (cert.state !== 'active') return no('blocked', BLOCKED);
    const s = this.sums(code);
    const left = cert.nominal - s.used;
    if (left + s.held <= 0) return no('empty', EMPTY);
    return { ok: true, code, nominal: cert.nominal, left, held: s.held };
  }

  /** Забронювати гроші за замовленням. Повтор із тим самим номером
   *  і кодом перераховує бронь, а не додає другу. */
  hold(d) {
    const num = line(d.orderNum, 40);
    const want = whole(d.want);
    const shipping = whole(d.shipping ?? 0);
    if (!num || want < 0 || shipping < 0) return no('num', 'Хибне замовлення');
    const code = giftNormalize(d.code);
    if (!code) return no('shape', BAD_SHAPE);
    const cert = this.certByCode(code);
    if (!cert) return no('missing', MISSING);

    const was = this.spend(num);
    const taken = no('num', 'Цей номер замовлення вже зайнятий');
    if (this.cert(num) || (was && was.code !== code)) return taken;
    /* Списане не перераховуємо, хоч би що було в кошику: цей
       запит може надіслати хто завгодно, а зменшити сплачене має
       право лише адмінка. */
    if (was && was.state === 'spent') {
      return {
        ok: true, changed: false, state: 'spent', code, amount: was.amount - was.returned, due: was.due,
        got: was.got, left: this.left(cert), rev: was.changed, others: []
      };
    }
    // за цим номером уже ходили гроші — нова спроба хай має новий
    if (was && (was.returned > 0 || was.got > 0)) return taken;
    if (was && was.invoice && was.invoice !== d.dead) return no('busy', 'Є живий рахунок', { invoice: was.invoice });
    if (cert.state !== 'active') return no('blocked', BLOCKED);

    const own = was && was.state === 'held' ? was.amount : 0;
    const free = this.left(cert) + own;
    const others = () => this.rows(
      `SELECT order_num, invoice, changed FROM spends
        WHERE code = ? AND state = 'held' AND order_num <> ? ORDER BY changed LIMIT 5`, code, num
    ).map((r) => ({ orderNum: r.order_num, invoice: r.invoice, rev: r.changed, age: this.now() - r.changed }));
    if (free <= 0) return no('empty', EMPTY, { left: 0, others: others() });

    const amount = Math.min(want, free);
    const due = want - amount + shipping;
    const state = due > 0 ? 'held' : 'spent';
    const rev = this.stamp(was);
    this.sql.exec(
      `INSERT INTO spends (order_num, code, amount, due, state, made, changed) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (order_num) DO UPDATE SET amount = excluded.amount, due = excluded.due,
         state = excluded.state, invoice = '', plain = 0, changed = excluded.changed`,
      num, code, amount, due, state, this.now(), rev
    );
    if (amount !== own || state === 'spent') {
      this.move(state === 'spent' ? 'spent' : 'hold', num, code, own - amount, d.who);
    }
    return {
      ok: true, changed: true, state, code, amount, due, got: 0, left: this.left(cert), rev,
      others: amount < want ? others() : []
    };
  }

  /** Відпустити бронь. plain — повна ціна, якщо далі платитимуть
   *  без сертифіката: такі гроші не означають, що бронь ожила. */
  release(d) {
    const row = this.spend(d.orderNum);
    if (!row || row.state === 'spent') return { ok: true, changed: false, state: row ? row.state : '' };
    if (d.rev != null && row.changed !== d.rev) return no('stale', 'Замовлення щойно змінилось');
    if (row.invoice && row.invoice !== d.dead) return no('busy', 'Є живий рахунок', { invoice: row.invoice });
    const plain = Math.max(0, whole(d.plain ?? 0));
    if (row.state === 'back' && !plain) return { ok: true, changed: false, state: 'back', rev: row.changed };
    // частину грошей уже заплачено — таке розбирає людина
    if (row.state === 'held' && row.got > 0) return no('paid', 'За замовленням уже є гроші');
    const rev = this.stamp(row);
    this.sql.exec(
      `UPDATE spends SET state = 'back', plain = ?, invoice = '', changed = ? WHERE order_num = ?`,
      plain, rev, d.orderNum
    );
    if (row.state === 'held') this.move('release', d.orderNum, row.code, row.amount, d.who);
    return { ok: true, changed: true, state: 'back', rev };
  }

  /* --- Адмінка --- */

  both(num, changed) {
    const row = this.spend(num);
    return {
      ok: true, changed, spend: this.spendView(row), cert: this.certView(this.certByCode(row.code))
    };
  }

  back(d) {
    const row = this.spend(d.orderNum);
    if (!row) return no('missing', 'За цим замовленням сертифікатом не платили');
    if (row.state === 'back') return this.both(d.orderNum, false);
    const rest = row.amount - row.returned;
    const amount = d.amount == null || d.amount === '' ? rest : whole(d.amount);
    if (row.state === 'held') {
      if (amount !== rest) return no('held', 'Замовлення ще не оплачено — повернути можна лише все разом');
      if (row.invoice && row.invoice !== d.dead) return no('busy', 'Є живий рахунок', { invoice: row.invoice });
      this.sql.exec(`UPDATE spends SET state = 'back', invoice = '', changed = ? WHERE order_num = ?`, this.stamp(row), d.orderNum);
      this.move('release', d.orderNum, row.code, rest, 'admin');
      return this.both(d.orderNum, true);
    }
    if (amount > rest || (amount <= 0 && rest > 0)) {
      return no('amount', 'Повернути можна від 1 до ' + rest + ' грн');
    }
    this.sql.exec(
      'UPDATE spends SET returned = returned + ?, state = ?, changed = ? WHERE order_num = ?',
      amount, amount === rest ? 'back' : 'spent', this.stamp(row), d.orderNum
    );
    this.move('back', d.orderNum, row.code, amount, 'admin');
    return this.both(d.orderNum, true);
  }

  apply(d) {
    const num = line(d.orderNum, 40);
    const want = whole(d.want);
    if (!num || this.cert(num)) return no('num', 'Вкажіть номер замовлення');
    if (want < 1) return no('amount', 'Вкажіть, скільки списати');
    const code = giftNormalize(d.code);
    const was = this.spend(num);
    if (was && was.state !== 'back') {
      if (was.code !== code) return no('num', 'За цим замовленням уже платять іншим сертифікатом');
      if (was.state === 'spent') return this.both(num, false);
      return no('held', 'Покупець саме оплачує це замовлення. Спершу поверніть гроші на сертифікат');
    }
    const found = this.look(d);
    if (!found.ok) return found;
    if (found.left <= 0) return no('empty', 'Гроші цього сертифіката тримає інше неоплачене замовлення');
    const amount = Math.min(want, found.left);
    this.sql.exec(
      `INSERT INTO spends (order_num, code, amount, due, state, made, changed) VALUES (?, ?, ?, ?, 'spent', ?, ?)
       ON CONFLICT (order_num) DO UPDATE SET code = excluded.code, amount = excluded.amount, returned = 0,
         due = excluded.due, state = 'spent', invoice = '', plain = 0, changed = excluded.changed`,
      num, code, amount, want - amount, this.now(), this.stamp(was)
    );
    this.move('apply', num, code, -amount, 'admin');
    return this.both(num, true);
  }

  block(d) {
    return this.lock(d, 'blocked');
  }

  unblock(d) {
    return this.lock(d, 'active');
  }

  lock(d, state) {
    const row = this.cert(d.orderNum);
    if (!row) return no('missing', 'Такого сертифіката немає');
    if (row.state === 'waiting') return no('waiting', 'Сертифікат ще не оплачено');
    const changed = row.state !== state;
    this.sql.exec(
      'UPDATE certs SET state = ?, note = ?, changed = ? WHERE order_num = ?',
      state, line(d.note, 300), this.stamp(row), d.orderNum
    );
    if (changed) this.move(state === 'blocked' ? 'block' : 'unblock', d.orderNum, row.code, 0, 'admin');
    return { ok: true, changed, cert: this.certView(this.cert(d.orderNum)) };
  }

  told(d) {
    this.sql.exec('UPDATE certs SET told = ? WHERE order_num = ? AND told = 0', this.now(), String(d.orderNum || ''));
    return { ok: true };
  }

  /** Виписка → реєстр. Другий шлях для всього, що не доніс вебхук:
   *  кличе його адмінка, поки відкрита. */
  sync(d) {
    const map = d.map && typeof d.map === 'object' ? d.map : {};
    const now = this.now();
    const events = [];
    const step = (row, fn) => {
      // номера немає у виписці — це «не видно», а не «нуль»
      const got = Object.hasOwn(map, row.order_num) ? whole(map[row.order_num]) : -1;
      if (got < 0 || got === row.got) return;
      const r = fn.call(this, row, got, 'sync');
      if (r.event) events.push(r);
    };
    const since = now - STATEMENT_DAYS * DAY;
    this.rows(`SELECT * FROM certs WHERE state = 'waiting' OR (state = 'active' AND paid > ?)`, since)
      .forEach((r) => step(r, this.bankCert));
    this.rows(`SELECT * FROM spends WHERE state = 'held' OR made > ?`, since)
      .forEach((r) => step(r, this.bankSpend));

    /* Код народився, а Telegram про нього так і не сказав. */
    const tells = this.rows(
      `SELECT * FROM certs WHERE state = 'active' AND told = 0 AND telling < ? AND tries < ?`,
      now - MINUTE, TELL_TRIES
    ).map((r) => {
      this.sql.exec('UPDATE certs SET telling = ?, tries = tries + 1 WHERE order_num = ?', now, r.order_num);
      return this.certView(r);
    });

    const old = now - 120 * DAY;
    const sums = this.allSums();
    const certs = {};
    for (const r of this.rows('SELECT * FROM certs WHERE made > ? ORDER BY made DESC LIMIT 500', old)) {
      const v = this.certView(r, sums.get(r.code) || { used: 0, held: 0 });
      certs[v.orderNum] = {
        code: v.code, nominal: v.nominal, left: v.left, state: v.state, kind: v.kind, toName: v.toName, note: v.note
      };
    }
    const spends = {};
    for (const r of this.rows('SELECT * FROM spends WHERE made > ? ORDER BY made DESC LIMIT 500', old)) {
      spends[r.order_num] = { code: r.code, off: r.amount, returned: r.returned, due: r.due, state: r.state };
    }
    return { ok: true, events, tells, certs, spends };
  }

  allSums() {
    return new Map(this.rows(
      `SELECT code, SUM(amount - returned) AS used,
              SUM(CASE WHEN state = 'held' THEN amount - returned ELSE 0 END) AS held
         FROM spends WHERE state IN ('held', 'spent') GROUP BY code`
    ).map((r) => [r.code, r]));
  }

  list() {
    const sums = this.allSums();
    const byCode = new Map();
    for (const r of this.rows('SELECT * FROM spends ORDER BY made DESC')) {
      if (!byCode.has(r.code)) byCode.set(r.code, []);
      byCode.get(r.code).push(this.spendView(r));
    }
    const totals = { count: 0, sold: 0, spent: 0, left: 0, waiting: 0 };
    /* Неоплачені — лише свіжі: рахунок просить хто завгодно, і
       сміття не має заступати справжні сертифікати. */
    const certs = this.rows(
      `SELECT * FROM certs WHERE state <> 'waiting'
       UNION ALL SELECT * FROM (SELECT * FROM certs WHERE state = 'waiting' ORDER BY made DESC LIMIT 200)
       ORDER BY made DESC`
    ).map((r) => {
      const v = { ...this.certView(r, sums.get(r.code) || { used: 0, held: 0 }), spends: byCode.get(r.code) || [] };
      if (r.state === 'waiting') totals.waiting++;
      else {
        totals.count++;
        totals.sold += v.nominal;
        totals.spent += v.nominal - v.left - v.held;
        if (r.state === 'active') totals.left += v.left;
      }
      return v;
    });
    return { ok: true, certs, totals };
  }
}
