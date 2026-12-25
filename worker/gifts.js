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

   Списуємо у два кроки. hold лише відкладає гроші, навіть коли
   сертифікат закрив усе; списує take, а його кличуть, коли
   замовлення вже записане. Закрили вкладку посередині — гроші
   вернуться на код, а не зникнуть за замовленням, якого немає.

   Гроші — теж рядками, по одному на РАХУНОК (pays). Новини про них
   приходять у довільному порядку, а виписка банку відстає; одне
   число на замовлення кожен перезаписував би своїм. Оплату й
   завершене повернення банк назад не забирає, тож беремо більше з
   баченого — і порядок новин перестає важити.

   Що з грошима сталось, лягає в news тією ж транзакцією й лежить,
   доки воркер не скаже: «сказано». Повторює їх будь-який наступний
   запит, тож Telegram може лежати скільки завгодно.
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
// стільки невідомих номерів за хвилину з однієї адреси
const MISS_TOP = 20;
const MISS_MS = 60_000;
/* Стільки лежить купівля, за яку так і не заплатили. */
const IDLE_DAYS = 60;
/* Що бачить адмінка: за скільки днів і скільки рядків. */
const SHOW_DAYS = 120;
const SHOW_CERTS = 1000;
const SHOW_SPENDS = 2000;
/* Незавершене повернення допитуємо стільки: далі це вже не «банк
   обробляє», а щось, із чим розбирається людина. */
const ASK_DAYS = 14;
/* Виписка сягає 30 днів. Старші купівлі, коди яких діють, питаємо
   поштучно, кожну раз на добу: гроші могли повернути в кабінеті. */
const OLD_DAYS = 29;
/* Один чат новину прийняв, другий відмовляє: стільки разів спробуємо,
   це години чотири. Номер чату буває й хибний, а новину вже
   прочитали. Не прийняв НІХТО — повторюємо без межі. */
const PART_TRIES = 10;
/* Стільки сертифікатів показує кабінет і стільки ж памʼятає доданих
   кодом: більше — уже не покупець. */
const MINE_TOP = 30;

const BUY_RE = /^G-\d{6}-\d{5}$/;
const UID_RE = /^[\w-]{1,128}$/;
const MAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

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
/** Одним рядком і без знаків, якими в повідомленні домальовують
 *  чуже. Двійник — flat у worker.js. */
const DIRT = /(?:[^\S\u00a0\u202f]|[\p{Cc}\p{Cs}\p{Bidi_Control}])+/gu;
export const line = (v, max) => String(v == null ? '' : v).replace(DIRT, ' ').trim().slice(0, max).replace(/[\ud800-\udbff]$/, '');
/* Пробіли нерозривні. Двійник — uah у worker.js. */
const grouped = (n) => String(n).replace(/\B(?=(\d{3})+$)/g, '\u00a0');
const uah = (n) => grouped(n) + '\u00a0грн';
/** Чому код закрито, коли повернуто гроші за купівлю. Повернути могли
 *  й частину: тоді решта в магазину, а подарунок уже не діє, і хтось
 *  має це вирішити. dead — номінал віддано весь: діяти далі нема чому.
 *  Скільки з нього взято, тут не пишемо: примітка лишається, а
 *  відкладене звільнять або спишуть. Це додає noteOf, коли показує. */
const RETURNED = 'Кошти за сертифікат повернуто';
const DECIDE = '. Має діяти далі — розблокуйте; ні — поверніть решту';
const refundNote = (took, got, dead, part = got > 0 && got < took) => RETURNED + (part
  ? ' частково: ' + grouped(took - got) + ' із ' + uah(took) + ', цього досить, щоб закрити сертифікат' + (dead ? '' : DECIDE)
  : '');
/** Із грошей за номінал не лишилось нічого — хіба послуга й доставка.
 *  took = 0 буває в рядка, вписаного руками: про гроші там не знаємо. */
const spentBack = (row, took, got) => took > 0 && got <= row.fee + row.shipping;
/* 067… і +38067… — та сама людина. */
const phoneTail = (v) => String(v == null ? '' : v).replace(/\D/g, '').slice(-9);
/* Пошта, за якою шукають власника: одним виглядом у купівлі, у токені
   й у того, хто питає. */
const mailOf = (v) => {
  const s = line(v, 200).toLowerCase();
  return s.length <= 120 && MAIL_RE.test(s) ? s : '';
};
const tail9 = (v) => { const t = phoneTail(v); return t.length === 9 ? t : ''; };
/** Чиє це буде: пошта й телефон власника. Подарунок — отримувачів, а не
 *  того, хто платив. Телефон без пошти лише підказує, що сертифікат є. */
function ownerOf(kind, info) {
  if (info.who === 'self') return { mail: mailOf(info.buyer.email), tail: tail9(info.buyer.phone) };
  if (kind === 'print') return { mail: '', tail: tail9(info.receiver.phone) };
  if (info.via === 'email') return { mail: mailOf(info.at), tail: '' };
  // «@логін» чи посилання — не телефон, хоч цифри там і бувають
  return { mail: '', tail: /[\p{L}@]/u.test(info.at) ? '' : tail9(info.at) };
}
/** Слова імені. Апостроф і дефіс набирають по-різному, а «й» з айфона
 *  буває з двох знаків: імʼя від того інше не стає. */
const words = (v) => String(v).normalize('NFC').toLowerCase()
  .replace(/[’‘ʼ'`´′]/g, "'").replace(/[-‐‑‒–—−]/g, '-').match(/[\p{L}\p{N}]+(?:['-][\p{L}\p{N}]+)*/gu) || [];
/** Чи людина купила сертифікат собі, а не щоб подарувати самій: КОЖНЕ
 *  слово на ньому є в її імені. Одного спільного мало — прізвище в
 *  подружжя те саме, а чужий подарунок пропонувати не можна. Ініціал —
 *  теж слово: перша літера ще не зайнятого. Сумнів — отже, не собі. */
const named = (row, info) => {
  const own = words(info.buyer.name);
  // повні слова — перші: інакше ініціал зайняв би чуже місце
  const his = words(row.to_name).sort((a, b) => b.length - a.length);
  return his.length > 0 && his.every((w) => {
    let i = own.indexOf(w);
    if (i < 0 && w.length === 1) i = own.findIndex((x) => x.startsWith(w));
    if (i >= 0) own.splice(i, 1);
    return i >= 0;
  });
};
const no = (reason, error, more) => ({ ok: false, reason, error, ...more });

const BAD_SHAPE = 'Код сертифіката набрано не повністю. Він має вигляд RG-XXXXX-XXXXX';
const MISSING = 'Такого сертифіката немає. Перевірте код';
const BLOCKED = 'Цей сертифікат не діє. Напишіть нам — розберемося';
const EMPTY = 'На цьому сертифікаті вже нічого не лишилось';
const REPLACED = 'Ви оформили це замовлення ще раз, під іншим номером';
const GOING = 'Повернення ще йде';
const REFUSED = 'Банк відхилив повернення. Розблокуйте сертифікат або поверніть кошти ще раз';

/** Купівля: що прийшло з форми → що ляже в реєстр. */
function readBuy(d) {
  const kind = d.kind === 'print' || d.kind === 'online' ? d.kind : '';
  const who = d.who === 'other' ? 'other' : 'self';
  const buyer = d.buyer && typeof d.buyer === 'object' ? d.buyer : {};
  const receiver = d.receiver && typeof d.receiver === 'object' ? d.receiver : {};

  if (!BUY_RE.test(String(d.orderNum || ''))) return no('num', 'Хибний номер замовлення');
  const nominal = whole(d.nominal);
  if (nominal < GIFT_MIN || nominal > GIFT_MAX) {
    return no('nominal', nominal > GIFT_MAX
      ? 'Сума завелика для одного сертифіката'
      : 'Мінімальна сума сертифіката — ' + uah(GIFT_MIN));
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
    // в один рядок: інакше покупець домалює в повідомленні свій блок
    comment: line(d.comment, 500),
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
    // без «@» логін у повідомленні не відкрити дотиком, а схожих імен багато
    if (info.via === 'telegram' && /^[a-z]\w{4,31}$/i.test(info.at)) info.at = '@' + info.at;
    if (!info.via || !info.at) return no('contact', 'Вкажіть, куди надіслати сертифікат');
  }

  return { ok: true, nominal, fee: GIFT_FEE[kind], shipping, kind, toName, info };
}

/* pays.gone — повернуто разом із тим, що банк іще обробляє;
   pays.wait — відколи чекаємо, чим скінчиться повернення (0 — ні);
   pays.asked — коли востаннє питали банк про стару купівлю;
   spends.gone — номер, під яким покупку оформили наново: за цим грошей
   більше не беруть;
   certs.mail, tail, uid — власник; given — відколи йому видно (0 — ще
   ні: подарунок не має виказати себе, поки їде); handed — коли власник
   сам позначив, що надіслав (замовлення в базі могло й не бути);
   keeps — у чиї кабінети код додали, ввівши його. */
const MIGRATIONS = [
  `CREATE TABLE certs (
     order_num TEXT PRIMARY KEY, code TEXT UNIQUE, nominal INTEGER NOT NULL, fee INTEGER NOT NULL,
     shipping INTEGER NOT NULL, kind TEXT NOT NULL, to_name TEXT NOT NULL, info TEXT NOT NULL,
     state TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', auto INTEGER NOT NULL DEFAULT 0,
     refunds INTEGER NOT NULL DEFAULT 0, invoice TEXT NOT NULL DEFAULT '', page TEXT NOT NULL DEFAULT '',
     took INTEGER NOT NULL DEFAULT 0, got INTEGER NOT NULL DEFAULT 0,
     made INTEGER NOT NULL, paid INTEGER NOT NULL DEFAULT 0, changed INTEGER NOT NULL,
     mail TEXT NOT NULL DEFAULT '', tail TEXT NOT NULL DEFAULT '', uid TEXT NOT NULL DEFAULT '',
     given INTEGER NOT NULL DEFAULT 0, handed INTEGER NOT NULL DEFAULT 0
   );
   CREATE INDEX certs_state ON certs (state, made);
   CREATE INDEX certs_mail ON certs (mail) WHERE mail <> '';
   CREATE INDEX certs_tail ON certs (tail) WHERE tail <> '';
   CREATE INDEX certs_uid ON certs (uid) WHERE uid <> '';
   CREATE TABLE keeps (
     uid TEXT NOT NULL, code TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (uid, code)
   );
   CREATE INDEX keeps_code ON keeps (code);
   CREATE TABLE spends (
     order_num TEXT PRIMARY KEY, code TEXT NOT NULL, amount INTEGER NOT NULL,
     returned INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL, state TEXT NOT NULL,
     invoice TEXT NOT NULL DEFAULT '', tail TEXT NOT NULL DEFAULT '',
     took INTEGER NOT NULL DEFAULT 0, got INTEGER NOT NULL DEFAULT 0, plain INTEGER NOT NULL DEFAULT 0,
     made INTEGER NOT NULL, changed INTEGER NOT NULL, gone TEXT NOT NULL DEFAULT ''
   );
   CREATE INDEX spends_code ON spends (code, state);
   CREATE TABLE pays (
     invoice TEXT PRIMARY KEY, order_num TEXT NOT NULL, paid INTEGER NOT NULL, back INTEGER NOT NULL,
     gone INTEGER NOT NULL, refused INTEGER NOT NULL, wait INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL,
     asked INTEGER NOT NULL DEFAULT 0
   );
   CREATE INDEX pays_order ON pays (order_num);
   CREATE INDEX pays_wait ON pays (wait) WHERE wait > 0;
   CREATE TABLE news (
     id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, order_num TEXT NOT NULL, event TEXT NOT NULL,
     body TEXT NOT NULL, tries INTEGER NOT NULL, again INTEGER NOT NULL, sent INTEGER NOT NULL DEFAULT 0,
     told TEXT NOT NULL DEFAULT '[]'
   );
   CREATE INDEX news_open ON news (again) WHERE sent = 0;
   CREATE TABLE moves (
     id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, order_num TEXT NOT NULL,
     code TEXT NOT NULL, op TEXT NOT NULL, amount INTEGER NOT NULL, left_after INTEGER NOT NULL,
     who TEXT NOT NULL
   );`
];

const OPS = new Set([
  'create', 'drop', 'forget', 'invoice', 'order', 'bank', 'refund', 'look', 'hold', 'release', 'take', 'price',
  'back', 'apply', 'block', 'unblock', 'sync', 'sent', 'list', 'row', 'own', 'wallet', 'keep', 'mail', 'handed', 'replace', 'gone'
]);

export class GiftLedger {
  constructor(ctx) {
    this.ctx = ctx;
    this.sql = ctx.storage.sql;
    this.misses = new Map();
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
      const often = no('often', 'Забагато спроб. Зачекайте хвилину.');
      const guess = !!d.from && this.guessing(d.from);
      // take відчиняє лише правильний код — його чужі промахи не спиняють
      if (guess && d.op !== 'take') return Response.json(often);
      const r = this.run(d);
      if (guess && r.reason === 'missing') return Response.json(often);
      if (d.from && (r.kind === '' || r.reason === 'missing')) this.misses.get(d.from).push(this.now());
      return Response.json(r);
    } catch (e) {
      console.error('gift_ledger_failed', { op: d.op, message: String((e && e.message) || e).slice(0, 180) });
      return Response.json({ ok: false, error: 'Збій реєстру' }, { status: 500 });
    }
  }

  /** Хто перебирає номери. Ізолятів воркера багато, і кожен лічить лише
   *  своє, а реєстр один — від нього перебір не розсіяти. Рахуємо
   *  самі промахи: власний номер питають скільки треба. */
  guessing(from) {
    const now = this.now();
    if (this.misses.size > 5000) this.misses.clear();
    const live = (this.misses.get(from) || []).filter((t) => now - t < MISS_MS);
    this.misses.set(from, live);
    return live.length >= MISS_TOP;
  }

  /** Одна операція = одна транзакція. Await тут не буває. */
  run(d) {
    this.fresh = [];
    return this.ctx.storage.transactionSync(() => {
      const r = this[d.op](d);
      const news = d.op === 'sent' ? [] : this.toTell();
      return news.length ? { ...r, news } : r;
    });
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

  /** Скільки покупець вважає своїм після цього замовлення: разом із
   *  тим, що тримають інші, ще не оплачені. Інакше на формі він
   *  бачить одне число, а на сторінці подяки — менше. */
  mine(cert, num) {
    const s = this.sums(cert.code);
    const own = this.spend(num);
    return cert.nominal - s.used + s.held - (own && own.state === 'held' ? own.amount - own.returned : 0);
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

  /** Прибрати купівлі, за які так і не заплатили. Дивимось на останній
   *  рух: за давньою купівлею могли щойно відкрити новий рахунок. */
  sweep() {
    const old = this.now() - IDLE_DAYS * DAY;
    this.sql.exec("DELETE FROM certs WHERE state = 'waiting' AND changed < ? AND took = 0", old);
    this.sql.exec("DELETE FROM news WHERE event = 'forgotten' AND at < ?", old);
  }

  /** Примітка разом із тим, що з коду взято саме зараз. brief — для
   *  Telegram: відкладене там перелічено поруч. */
  noteOf(row, s, brief) {
    if (!row.code || !row.note.startsWith(RETURNED) || this.byHand(row)) return row.note;
    const spent = s.used - s.held;
    const used = [];
    if (spent > 0) used.push(uah(spent) + ' із нього вже використано');
    if (s.held > 0 && !brief) {
      const nums = this.rows("SELECT order_num FROM spends WHERE code = ? AND state = 'held' AND amount > returned ORDER BY made, order_num", row.code);
      used.push((spent > 0 ? 'ще ' + uah(s.held) : uah(s.held) + ' із нього') + ' відкладено під ' + (nums.length > 3
        ? nums.length + ' ще не оплачених замовлень'
        : 'ще не оплачен' + (nums.length > 1 ? 'і' : 'е') + ' замовлення ' + nums.map((r) => '№' + r.order_num).join(', ')));
    }
    if (!used.length) return row.note;
    const [head, tip] = row.note.split(DECIDE);
    return head + ', а ' + used.join(', ') + (tip === undefined ? '' : DECIDE);
  }

  certView(row, sums, kept, brief) {
    const s = row.code ? sums || this.sums(row.code) : { used: row.nominal, held: 0 };
    return {
      orderNum: row.order_num, code: row.code || '', nominal: row.nominal, fee: row.fee,
      shipping: row.shipping, kind: row.kind, toName: row.to_name, state: row.state,
      left: row.nominal - s.used, held: s.held, note: this.noteOf(row, s, brief),
      took: row.took, got: row.got, made: row.made, paid: row.paid, info: JSON.parse(row.info),
      mail: row.mail, given: row.given, handed: row.handed,
      kept: kept ?? this.one('SELECT COUNT(*) AS n FROM keeps WHERE code = ?', row.code || '').n
    };
  }

  /** Чому списаному з цього коду вже не можна вірити на слово.
   *  Сам закритий сертифікат — не біда: ним заплатили 820, а решту
   *  повернули покупцеві, і гроші за товар у магазині є.
   *    money — у магазині лишилось менше, ніж ним узято;
   *    hand  — закрила людина: гроші є, а чиє замовлення — питання.
   *  Рахуємо окремо й гроші першими: закрити руками могли й уже
   *  повернене. Самих списань це не рухає. */
  shutOf(code) {
    const c = this.certByCode(code);
    if (!c || c.state !== 'blocked') return null;
    const { used } = this.sums(code);
    // без того, що вже в дорозі до покупця
    let left = Math.floor(this.one('SELECT COALESCE(SUM(paid - gone), 0) AS n FROM pays WHERE order_num = ?', c.order_num).n / 100);
    /* Повернення почали, а банк ще не відповів: у рахунках його не
       видно, скільки просили — памʼятає лише новина про нього. */
    if (c.refunds > 0 && left >= c.nominal) {
      const n = this.one("SELECT body FROM news WHERE order_num = ? AND event = 'limbo' ORDER BY id DESC LIMIT 1", c.order_num);
      if (n) left = Math.max(0, left - whole(JSON.parse(n.body).amount));
    }
    if (left < used) return { by: 'money', left, used, ...(c.got >= used ? { going: true } : {}) };
    return this.byHand(c) ? { by: 'hand', note: c.note } : null;
  }

  /** Закрила людина, а не ми через повернення чи відмову банку. */
  byHand(row) {
    return row.state === 'blocked' && !row.auto && row.note !== GOING && row.note !== REFUSED;
  }

  /** Те саме для рядка списання: повернуте вже нічого не винне. */
  shut(row, known) {
    if (row.state === 'back' || row.amount <= row.returned) return {};
    let s = known && known.get(row.code);
    if (s === undefined) {
      s = this.shutOf(row.code);
      if (known) known.set(row.code, s);
    }
    return s ? { shut: s } : {};
  }

  /** Живі списання коду, найновіші попереду: які замовлення спинити. */
  paidFor(code) {
    return this.rows(
      `SELECT * FROM spends WHERE code = ? AND state IN ('held', 'spent') AND amount > returned
        ORDER BY made DESC, order_num LIMIT 3`, code
    ).map((r) => ({ orderNum: r.order_num, sum: r.amount - r.returned, ...(r.state === 'held' ? { held: true } : {}) }));
  }

  spendView(row, known) {
    return {
      orderNum: row.order_num, code: row.code, amount: row.amount, returned: row.returned,
      due: row.due, plain: row.plain, took: row.took, got: row.got, state: row.state, tail: row.tail,
      made: row.made, changed: row.changed, gone: row.gone, ...this.shut(row, known)
    };
  }

  /* --- Новини --- */

  /** Записати новину. now — сказати з цією ж відповіддю; інакше вона
   *  озветься за хвилину сама, якщо доти її не знімуть. */
  tell(num, event, body, now = true) {
    const at = this.now();
    const { id } = this.one(
      'INSERT INTO news (at, order_num, event, body, tries, again) VALUES (?, ?, ?, ?, ?, ?) RETURNING id',
      at, num, event, JSON.stringify(body), now ? 1 : 0, at + MINUTE
    );
    if (now) this.fresh.push({ id, order_num: num, event, body });
    return id;
  }

  /** Що сказати зараз: щойно народжене й несказане, якому настав час.
   *  Повторюємо дедалі рідше, але не кидаємо ніколи. */
  toTell() {
    const now = this.now();
    const out = this.fresh;
    for (const n of this.rows('SELECT * FROM news WHERE sent = 0 AND again <= ? ORDER BY again LIMIT 5', now)) {
      this.sql.exec('UPDATE news SET tries = tries + 1, again = ? WHERE id = ?', now + Math.min(60, 2 ** n.tries) * MINUTE, n.id);
      out.push({ ...n, body: JSON.parse(n.body) });
    }
    // сертифікат — яким він є зараз: за годину його могли й закрити
    return out.map((n) => {
      const cert = n.body.code ? this.certByCode(n.body.code) : this.cert(n.order_num);
      const spend = n.event === 'refunded' && this.spend(n.order_num);
      // код закрито, а ним уже платили — менеджер має знати, що спинити
      const paidFor = cert && cert.state === 'blocked' && cert.order_num === n.order_num ? this.paidFor(cert.code) : [];
      return {
        id: n.id, event: n.event, orderNum: n.order_num, ...n.body, told: JSON.parse(n.told || '[]'),
        ...(cert ? { cert: this.certView(cert, undefined, undefined, true) } : {}), ...(spend ? { spend: this.spendView(spend) } : {}),
        ...(paidFor.length ? { paidFor } : {})
      };
    });
  }

  /** ids — сказано всім; part — [{ id, told }]: кому вже дійшло. */
  sent(d) {
    for (const p of (Array.isArray(d.part) ? d.part : []).slice(0, 20)) {
      this.sql.exec(
        'UPDATE news SET told = ?, sent = CASE WHEN tries >= ? THEN ? ELSE 0 END WHERE id = ? AND sent = 0',
        JSON.stringify(p.told), PART_TRIES, this.now(), whole(p.id)
      );
    }
    for (const id of (Array.isArray(d.ids) ? d.ids : []).slice(0, 20)) {
      this.sql.exec('UPDATE news SET sent = ? WHERE id = ? AND sent = 0', this.now(), whole(id));
    }
    return { ok: true };
  }

  /* --- Купівля --- */

  create(d) {
    const buy = readBuy(d);
    if (!buy.ok) return buy;
    this.sweep();

    const was = this.cert(d.orderNum);
    if (was) {
      const mine = phoneTail(JSON.parse(was.info).buyer.phone) === phoneTail(buy.info.buyer.phone);
      /* Рахунок уже виставлено — купівлю не міняємо. Номер і телефон
         можна вгадати й перенаправити чужий подарунок собі на пошту;
         а хто передумав, оформить нову під новим номером. */
      if (was.state !== 'waiting' || was.took > 0 || was.invoice || !mine) return no('num', 'Цей номер уже зайнятий');
    }
    const rev = this.stamp(was);
    const made = this.now();
    const owner = ownerOf(buy.kind, buy.info);
    this.sql.exec(
      `INSERT INTO certs (order_num, nominal, fee, shipping, kind, to_name, info, state, made, changed, mail, tail, given)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'waiting', ?, ?, ?, ?, ?)
       ON CONFLICT (order_num) DO UPDATE SET nominal = excluded.nominal, fee = excluded.fee,
         shipping = excluded.shipping, kind = excluded.kind, to_name = excluded.to_name,
         info = excluded.info, invoice = '', page = '', made = excluded.made, changed = excluded.changed,
         mail = excluded.mail, tail = excluded.tail, uid = '', given = excluded.given`,
      d.orderNum, buy.nominal, buy.fee, buy.shipping, buy.kind, buy.toName, JSON.stringify(buy.info), made, rev,
      owner.mail, owner.tail, buy.info.who === 'self' ? made : 0
    );
    return { ok: true, changed: true, first: !was, rev, cert: this.certView(this.cert(d.orderNum)) };
  }

  /** Банк рахунку не дав — і рядка не треба. */
  drop(d) {
    const row = this.cert(d.orderNum);
    if (!row || row.state !== 'waiting' || row.took > 0 || row.invoice || row.changed !== d.rev) return { ok: true, changed: false };
    this.sql.exec('DELETE FROM certs WHERE order_num = ?', d.orderNum);
    return { ok: true, changed: true };
  }

  /** Менеджер прибирає неоплачену купівлю. Де бодай раз були гроші чи
   *  код — ніколи. dead — рахунок, який уже погашено; sure — виписка є,
   *  seen — рахунки цієї купівлі в ній: оплату вебхук міг ще не донести.
   *  Рахунок звіряємо тут-таки, у транзакції: поки питали банк, покупець
   *  міг дістати новий. Повтор — те саме «готово».
   *
   *  Слід лишаємо новиною, яку ніхто не шле: прийдуть гроші пізніше —
   *  скажемо, чиї вони (late). */
  forget(d) {
    const num = String(d.orderNum || '');
    if (!BUY_RE.test(num)) return no('num', 'Прибрати можна лише купівлю сертифіката');
    if (d.sure) this.money(num, d.seen, 'admin');
    const row = this.cert(num);
    if (!row) return { ok: true, changed: false };
    if (row.state !== 'waiting' || row.code || row.took > 0 || this.one('SELECT 1 AS n FROM pays WHERE order_num = ? LIMIT 1', num)) {
      const why = row.state !== 'waiting' ? 'Цей сертифікат уже оплачено'
        : row.took > 0 && row.got <= 0 ? 'Гроші за цей сертифікат приходили й уже повернуті, тож запис лишається. Замовлення скасуйте'
          : row.code ? 'За цим записом уже є код' : 'За цей сертифікат уже приходили гроші';
      return no('paid', why, { cert: this.certView(row) });
    }
    if (row.invoice && row.invoice !== d.dead) return no('busy', 'Є живий рахунок', { invoice: row.invoice });
    if (!d.sure) return no('look', 'Спершу виписка');
    const { buyer } = JSON.parse(row.info);
    const id = this.tell(num, 'forgotten', { nominal: row.nominal, toName: row.to_name, buyer: { name: buyer.name, phone: buyer.phone } }, false);
    this.sql.exec('UPDATE news SET sent = ? WHERE id = ?', this.now(), id);
    this.sql.exec('DELETE FROM certs WHERE order_num = ?', num);
    return { ok: true, changed: true };
  }

  /** Що прибрали під цим номером, або null. */
  forgotten(num) {
    return BUY_RE.test(num)
      ? this.one("SELECT body FROM news WHERE order_num = ? AND event = 'forgotten' ORDER BY id DESC LIMIT 1", num) : null;
  }

  /** Гроші за прибраною купівлею: коду вже не буде, але й мовчати не
   *  можна. Раз на рахунок, хоч би скільки шляхів їх принесло. */
  late(num, list) {
    const was = this.forgotten(num);
    if (!was) return;
    for (const x of Array.isArray(list) ? list : []) {
      const invoice = line(x && x.invoice, 60);
      const kop = whole(x && x.paid) - Math.max(0, whole(x && x.back));
      if (!invoice || kop <= 0) continue;
      if (this.one("SELECT 1 AS n FROM news WHERE order_num = ? AND event = 'late' AND json_extract(body, '$.invoice') = ?", num, invoice)) continue;
      this.tell(num, 'late', { ...JSON.parse(was.body), invoice, came: Math.floor(kop / 100) });
    }
  }

  /* --- Кабінет покупця --- */

  /** Купував собі, увійшовши. invoice — рахунок саме цієї купівлі: під
   *  тим самим номером могла встигнути інша форма, і чужий кабінет
   *  дістав би код. */
  own(d) {
    if (!UID_RE.test(d.uid) || !d.invoice) return { ok: true, changed: false };
    const r = this.rows(
      `UPDATE certs SET uid = ? WHERE order_num = ? AND invoice = ? AND uid = '' AND json_extract(info, '$.who') = 'self'
       RETURNING order_num`, d.uid, String(d.orderNum || ''), d.invoice
    );
    return { ok: true, changed: r.length > 0 };
  }

  /** Те, що бачить покупець: без номера купівлі, приміток і контактів. */
  walletView(row, mine) {
    const s = this.sums(row.code);
    return {
      code: row.code, nominal: row.nominal, left: row.nominal - s.used + s.held, state: row.state,
      toName: row.to_name, kind: row.kind, paid: row.paid, mine
    };
  }

  /** Чи показувати взагалі. Повернене — ні; відкрите людиною показуємо
   *  й тоді, коли частину грошей віддали: код же діє. */
  shown(row) {
    return row.state === 'active' || (row.state === 'blocked' && row.got >= row.nominal);
  }

  /** Сертифікати людини й підказка. uid і mail воркер довів, а phone і
   *  email вона просто вписала: за ними — лише «є» чи «немає». */
  wallet(d) {
    const uid = UID_RE.test(d.uid || '') ? d.uid : '';
    const mail = mailOf(d.mail);
    const kept = new Set(uid ? this.rows('SELECT code FROM keeps WHERE uid = ?', uid).map((r) => r.code) : []);
    const found = new Map();
    const add = (rows, mine) => {
      for (const row of rows) {
        if (this.shown(row)) found.set(row.code, found.get(row.code) || this.walletView(row, kept.has(row.code) || mine(row)));
      }
    };
    const live = "state IN ('active', 'blocked')";
    if (mail) add(this.rows(`SELECT * FROM certs WHERE mail = ? AND mail <> '' AND given > 0 AND ${live}`, mail), (r) => this.meant(r));
    if (uid) {
      add(this.rows(`SELECT * FROM certs WHERE uid = ? AND uid <> '' AND given > 0 AND ${live}`, uid), (r) => this.meant(r));
      add(this.rows(`SELECT * FROM certs WHERE code IN (SELECT code FROM keeps WHERE uid = ?) AND ${live}`, uid), () => true);
    }
    const rank = (c) => (c.state !== 'active' ? 2 : c.left > 0 ? 0 : 1);
    const certs = [...found.values()].sort((a, b) => rank(a) - rank(b) || b.paid - a.paid).slice(0, MINE_TOP);

    const waits = (rows) => rows.some((r) => !found.has(r.code) && this.meant(r) && this.walletView(r).left > 0);
    const email = mailOf(d.email);
    const tail = tail9(d.phone);
    let hint = '';
    if (email && waits(this.rows("SELECT * FROM certs WHERE mail = ? AND mail <> '' AND given > 0 AND state = 'active'", email))) hint = 'mail';
    // пошту змінив менеджер — телефон покупця вже не телефон власника
    else if (tail && waits(this.rows("SELECT * FROM certs WHERE tail = ? AND tail <> '' AND given > 0 AND state = 'active'", tail)
      .filter((r) => !this.moved(r)))) hint = 'phone';
    return { ok: true, certs, hint };
  }

  /** Купівлю «собі» менеджер привʼязав до іншої пошти. */
  moved(row) {
    const info = JSON.parse(row.info);
    return info.who === 'self' && row.mail !== mailOf(info.buyer.email);
  }

  /** Чи призначено це самому власникові: прийшло йому як отримувачу
   *  або він купив собі, і на сертифікаті його імʼя. */
  meant(row) {
    const info = JSON.parse(row.info);
    return info.who === 'other' || this.moved(row) || named(row, info);
  }

  /** Додати в кабінет код, який людина ввела. Уже доданий віддаємо й
   *  витраченим: запит могли повторити.
   *
   *  Куплене в подарунок своїм від цього не стає: людина лише глянула
   *  залишок чи витратила частину сама, а гроші — братові. mail —
   *  підтверджена пошта; had — код і так був у кабінеті. */
  keep(d) {
    if (!UID_RE.test(d.uid || '')) return no('auth', 'Увійдіть у кабінет ще раз');
    const code = giftNormalize(d.code);
    const row = code ? this.certByCode(code) : null;
    const had = row && this.one('SELECT at FROM keeps WHERE uid = ? AND code = ?', d.uid, code);
    const mail = mailOf(d.mail);
    const here = !!row && row.given > 0 && this.shown(row) && (row.uid === d.uid || (!!mail && row.mail === mail));
    if (here && !had && !this.meant(row)) return { ok: true, had: true, cert: this.walletView(row, false) };
    if (!had || !this.shown(row)) {
      const found = this.look(d);
      if (!found.ok) return found;
    }
    this.sql.exec('INSERT INTO keeps (uid, code, at) VALUES (?, ?, ?) ON CONFLICT (uid, code) DO UPDATE SET at = excluded.at', d.uid, code, this.now());
    this.sql.exec(
      `DELETE FROM keeps WHERE uid = ? AND code <> ? AND code NOT IN
        (SELECT code FROM keeps WHERE uid = ? AND code <> ? ORDER BY at DESC, rowid DESC LIMIT ?)`,
      d.uid, code, d.uid, code, MINE_TOP - 1
    );
    return { ok: true, had: !!had || here, cert: this.walletView(row, true) };
  }

  /** Менеджер змінив пошту власника. Кабінет, привʼязаний під час
   *  купівлі, відвʼязуємо, а де код увели руками — ні: його там знають.
   *  Порожня пошта нічого не відкриває: подарунок міг ще не доїхати. */
  mail(d) {
    const row = this.cert(d.orderNum);
    if (!row) return no('missing', 'Такого сертифіката немає');
    const mail = mailOf(d.mail);
    if (!mail && line(d.mail, 200)) return no('mail', 'Перевірте пошту: у ній помилка');
    const given = row.given || (mail ? this.now() : 0);
    const changed = mail !== row.mail || row.uid !== '' || given !== row.given;
    if (changed) {
      this.sql.exec("UPDATE certs SET mail = ?, uid = '', given = ? WHERE order_num = ?", mail, given, d.orderNum);
      if (row.code) this.move('mail', d.orderNum, row.code, 0, 'admin');
    }
    return { ok: true, changed, cert: this.certView(this.cert(d.orderNum)) };
  }

  /** Власник надіслав сертифікат сам: замовлення в базі немає, і
   *  позначити «надіслано» більше ніде. Подарунок уже в руках — ховати
   *  його від отримувача нема чого. */
  handed(d) {
    const row = this.cert(d.orderNum);
    if (!row) return no('missing', 'Такого сертифіката немає');
    if (row.state === 'waiting') return no('waiting', 'Цей сертифікат ще не оплачено');
    const now = this.now();
    if (!row.handed) {
      this.sql.exec('UPDATE certs SET handed = ?, given = ? WHERE order_num = ?', now, row.given || now, d.orderNum);
      this.move('handed', d.orderNum, row.code, 0, 'admin');
    }
    return { ok: true, changed: !row.handed, cert: this.certView(this.cert(d.orderNum)) };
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
    const id = line(d.invoiceId, 60);
    if (cert) this.sql.exec('UPDATE certs SET invoice = ?, page = ?, changed = ? WHERE order_num = ?', id, line(d.page, 300), rev, d.orderNum);
    else this.sql.exec('UPDATE spends SET invoice = ?, changed = ? WHERE order_num = ?', id, rev, d.orderNum);
    return { ok: true, changed: true, rev };
  }

  order(d) {
    const cert = this.cert(d.orderNum);
    if (cert) {
      return { ok: true, kind: 'buy', cert: this.certView(cert), invoice: cert.invoice, page: cert.page, rev: cert.changed };
    }
    const row = this.spend(d.orderNum);
    if (!row) return { ok: true, kind: '' };
    return {
      ok: true, kind: 'spend', spend: this.spendView(row), invoice: row.invoice, rev: row.changed,
      same: giftNormalize(d.code) === row.code, // чи знає код той, хто питає
      left: this.mine(this.certByCode(row.code), row.order_num)
    };
  }

  /* --- Гроші --- */

  /** Рахунки замовлення, якими їх щойно бачив банк:
   *  [{ invoice, paid, back, wait, refused }], копійки. Хто скільки з
   *  них побачив, той стільки й приносить: чого немає — не міняється. */
  bank(d) {
    const num = String(d.orderNum || '');
    const changed = this.money(num, d.list, d.who);
    const book = this.order({ orderNum: num });
    // late — про ці гроші скаже сам реєстр
    return { ...book, changed, ...(!book.kind && this.forgotten(num) ? { late: true } : {}) };
  }

  money(num, list, who, quiet) {
    const cert = BUY_RE.test(num) ? this.cert(num) : null;
    const row = cert || this.spend(num);
    if (!row) {
      this.late(num, list);
      return false;
    }

    const pays = new Map(this.rows('SELECT * FROM pays WHERE order_num = ?', num).map((p) => [p.invoice, p]));
    const sum = () => {
      const s = { took: 0, got: 0, safe: 0, refused: 0 };
      for (const p of pays.values()) {
        s.took += p.paid;
        s.got += p.paid - p.back;
        s.safe += p.paid - p.gone;
        s.refused += p.refused;
      }
      for (const k of ['took', 'got', 'safe']) s[k] = Math.floor(s[k] / 100);
      return s;
    };
    const was = sum();
    let moved = false;
    let from = '';
    let came = 0;
    const returned = [];
    for (const x of Array.isArray(list) ? list : []) {
      const id = line(x && x.invoice, 60);
      const old = pays.get(id) || { paid: 0, back: 0, gone: 0, refused: 0, wait: 0 };
      const paid = Math.max(old.paid, whole(x.paid));
      if (!id || paid <= 0) continue;
      const back = Math.min(paid, Math.max(old.back, whole(x.back)));
      /* gone — що вже пішло або йде. Банк ще обробляє — це не
         «повернуто», але й платити таким сертифікатом уже не можна.
         Банк відмовив, і в дорозі нічого — тоді рахуємо наново: інакше
         відхилене лишилось би «в дорозі» назавжди. */
      const failed = whole(x.refused) > old.refused && whole(x.wait) <= 0;
      const gone = Math.min(paid, Math.max(failed ? 0 : old.gone, back, whole(x.back) + Math.max(0, whole(x.wait))));
      const refused = Math.max(old.refused, whole(x.refused));
      /* Відмови в поверненні виписка не показує: чим воно скінчилось,
         каже лише стан самого рахунку (sure). Доти питаємо його.
         «Нічого не йде» одразу після повернення — ще не кінець:
         відповідь могли зняти до нього, а принести після. І повернута
         частина не кінець, поки в дорозі більше (gone). */
      const over = (back > old.back && back >= gone) || refused > old.refused || (x.sure && this.now() - old.wait > 5 * MINUTE);
      const wait = whole(x.wait) > 0 ? old.wait || this.now() : over ? 0 : old.wait;
      const same = paid === old.paid && back === old.back && gone === old.gone && refused === old.refused;
      if (same && wait === old.wait) continue;
      // прийшло й одразу повернулось — про це скаже лист про повернення
      if (paid > old.paid && paid > back) { came += paid - old.paid; from = id; }
      this.sql.exec(
        `INSERT INTO pays (invoice, order_num, paid, back, gone, refused, wait, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (invoice) DO UPDATE SET paid = excluded.paid, back = excluded.back,
           gone = excluded.gone, refused = excluded.refused, wait = excluded.wait`,
        id, num, paid, back, gone, refused, wait, this.now()
      );
      pays.set(id, { invoice: id, paid, back, gone, refused, wait });
      if (back > old.back) returned.push({ invoice: id, back, paid });
      moved = moved || !same;
    }
    if (!moved) return false;
    const now = { ...sum(), came: Math.floor(came / 100), invoice: from };
    if (cert) this.moneyCert(cert, was, now, who, returned.length > 0);
    else this.moneySpend(row, was, now, who, quiet);
    /* Повернення кажемо раз на суму: далі той самий рахунок з листа
       банку, виписки чи адмінки нічого тут уже не змінить. */
    for (const b of quiet ? [] : returned) this.tell(num, 'refunded', { ...b, ...(cert ? {} : { code: row.code }) });
    return true;
  }

  moneyCert(row, was, now, who, told) {
    const num = row.order_num;
    const price = row.nominal + row.fee + row.shipping;
    let { state, code, note, auto, refunds, paid } = row;
    const body = { came: now.came, invoice: now.invoice, took: now.took, got: now.got, price };
    // закрила людина: її примітка важливіша за все, що ми допишемо
    const human = this.byHand(row);
    const say = [];
    const born = state === 'waiting' && now.took >= price && now.got >= row.nominal;

    /* Дивимось на СПЛАЧЕНЕ, а не на залишок: доставку могли повернути
       ще до того, як ми почули про саму оплату. */
    if (born) {
      // код уже є — його вписали руками, відновлюючи реєстр: він надрукований
      if (!code) do code = giftCode(); while (this.certByCode(code));
      state = 'active';
      paid = this.now();
      // заплатили більше — лише коли суму змінили, поки йшла оплата
      if (now.got > price) note = 'Сплачено ' + uah(now.got) + ', а до сплати було ' + uah(price);
      say.push('active');
    } else if (now.came > 0) {
      say.push(state === 'waiting' ? 'short' : 'extra');
    }

    /* Закриваємо на КОЖНОМУ падінні нижче номіналу. Самого «нижче»
       мало: сертифікат, який власник розблокував руками, закривався
       б знову щоразу, коли адмінка перечитає ті самі гроші. */
    const less = now.got < row.nominal && now.got < was.got;
    const going = now.safe < row.nominal && (born || now.safe < was.safe);
    if (state === 'active' && (less || going)) {
      state = 'blocked';
      auto = 1;
      if (!less) refunds++;
      // новина про повернення вже каже й це
      if (!told) say.push('blocked');
    }
    /* Не лише auto: після відмови банку рішення за людиною, але примітка
       наша. Повернули вдруге, уже вдало, — порада «розблокуйте» віддала б
       код без грошей. */
    if (state === 'blocked' && !human) {
      if (now.got < row.nominal) {
        note = refundNote(now.took, now.got, spentBack(row, now.took, now.got));
        auto = 1;
      } else if (going) note = GOING;
    }
    /* Повернення так і не відбулось: гроші в магазину, а код закрито.
       Відкривати самим не можна — вирішує людина, але вона має знати.
       Лишилось менше за номінал — примітка вже каже скільки. */
    if (state === 'blocked' && (refunds > 0 || auto) && now.refused > was.refused && now.got > 0) {
      if (!human && now.got >= row.nominal) {
        note = REFUSED;
        auto = 0;
      }
      refunds = 0;
      say.push('refused');
    }

    this.sql.exec(
        `UPDATE certs SET state = ?, code = ?, note = ?, auto = ?, refunds = ?, paid = ?, took = ?, got = ?, changed = ?
        WHERE order_num = ?`,
      state, code, note, auto, refunds, paid, now.took, now.got, this.stamp(row), num
    );
    if (born) this.move('active', num, code, row.nominal, who);
    if (state === 'blocked' && row.state !== 'blocked') this.move('block', num, code, 0, who);
    for (const event of say) this.tell(num, event, { ...body, note, human });
  }

  moneySpend(row, was, now, who, quiet) {
    const num = row.order_num;
    const cert = this.certByCode(row.code);
    const full = row.amount + row.due;
    const { got } = now;
    const came = now.came > 0;
    let { state, plain } = row;
    let event = '';
    let over = 0;
    let again = false;

    if (state === 'held' && row.amount > 0 && got >= full) {
      /* Карткою прийшла повна ціна, разом із тим, що мав закрити
         сертифікат. Значить, платили без нього — віддаємо гроші
         назад на код, інакше людина заплатила б двічі. */
      state = 'back';
      plain = full;
      event = 'plain';
    } else if (state === 'held') {
      /* Доплати не чекали, а гроші прийшли: старий рахунок. Списання
         вони не підтверджують — це зробить take. */
      if (row.due > 0 && got >= row.due) state = 'spent';
      event = state === 'spent' ? 'spent' : came ? (row.due > 0 ? 'short' : 'extra') : '';
    } else if (state === 'spent' && came) {
      event = got < row.due ? 'short' : was.got >= row.due && got > row.due ? 'extra' : 'spent';
    } else if (state === 'back' && came && row.gone) {
      /* Замість нього вже оформлено інше. Хоч би скільки прийшло — повна
         ціна чи доплата, — це друга оплата тієї самої покупки. */
      event = 'lost';
    } else if (state === 'back' && came) {
      /* Списання вже немає, а гроші прийшли. Повна ціна — платили без
         сертифіката. Рівно доплата — старий рахунок оплатили в
         останню мить, коли бронь уже відпустили: решту знову беремо
         з коду. Немає звідки або її повернули руками — вирішує
         людина, але мовчати не можна. plain реєстр записав сам, тож
         ця сума повна й тоді, коли списане повертав менеджер. */
      if (plain > 0 ? got >= plain : row.returned === 0 && got >= full) {
        plain = plain || full;
        event = 'plain';
      } else if (row.returned === 0 && got < row.due) event = 'short';
      else if (row.returned === 0 && row.due > 0 && cert.state === 'active' && this.left(cert) >= row.amount) {
        state = 'spent';
        plain = 0;
        again = true;
        event = 'spent';
      } else event = 'lost';
    }
    if (event === 'plain') over = got - plain;
    if (event === 'spent' || event === 'extra') over = got - row.due;

    this.sql.exec(
        'UPDATE spends SET state = ?, plain = ?, took = ?, got = ?, changed = ? WHERE order_num = ?',
      state, plain, now.took, got, this.stamp(row), num
    );
    if (state !== row.state) {
      if (state === 'back') this.move('release', num, row.code, row.amount, who);
      else this.move(again ? 'retake' : 'spent', num, row.code, again ? -row.amount : 0, who);
    }
    if (event && !quiet) {
      this.tell(num, event, {
        came: now.came, invoice: now.invoice, code: row.code, off: row.amount - row.returned, due: row.due,
        less: event === 'plain' && got < full ? full : 0, state, returned: row.returned, gone: row.gone,
        left: this.mine(cert, num), over: Math.max(0, over), again
      });
    }
  }

  /** Повернення з адмінки, крок за кроком. start — ДО запиту в банк:
   *  гроші вже йдуть, і платити цим кодом не можна. Далі — чим
   *  скінчилось: done, wait (банк обробляє), no (відмовив), lost (не
   *  відповів). Новина про «не відповів» лягає одразу й мовчить
   *  хвилину: якщо воркер загине посередині, вона озветься сама. */
  refund(d) {
    const num = String(d.orderNum || '');
    if (d.list) this.money(num, d.list, 'admin');
    let row = BUY_RE.test(num) ? this.cert(num) : null;
    const pay = this.one('SELECT paid, back FROM pays WHERE invoice = ?', line(d.invoice, 60));
    // чим скінчилось, дізнаємось від банку, навіть якщо відповідь загубиться
    if (d.step === 'start' || d.step === 'lost') {
      this.sql.exec('UPDATE pays SET wait = ? WHERE invoice = ?', this.now(), line(d.invoice, 60));
    }
    if (!row) return { ok: true, pay };

    if (d.step === 'start') {
      const going = whole(d.amount) > 0 ? whole(d.amount) : pay ? pay.paid - pay.back : 0;
      const after = this.one('SELECT COALESCE(SUM(paid - back), 0) AS n FROM pays WHERE order_num = ?', num).n - going;
      if (row.state === 'waiting' || (pay && after >= row.nominal * 100)) return { ok: true, pay, cert: this.certView(row) };
      const open = row.state === 'active';
      this.sql.exec(
        "UPDATE certs SET state = 'blocked', note = ?, auto = ?, refunds = refunds + 1, changed = ? WHERE order_num = ?",
        open || row.note === REFUSED ? GOING : row.note, open ? 1 : row.auto, this.stamp(row), num
      );
      if (open) this.move('block', num, row.code, 0, 'admin');
      const newsId = this.tell(num, 'limbo', { amount: Math.floor(going / 100) }, false);
      return { ok: true, pay, newsId, cert: this.certView(this.cert(num)) };
    }

    const id = whole(d.newsId);
    if (d.step === 'lost') {
      const n = this.one('UPDATE news SET tries = 1, again = ? WHERE id = ? AND sent = 0 RETURNING *', this.now() + MINUTE, id);
      if (n) this.fresh.push({ ...n, body: JSON.parse(n.body) });
    } else if (this.one('UPDATE news SET sent = ? WHERE id = ? AND sent = 0 RETURNING id', this.now(), id) && d.step !== 'wait') {
      row = this.cert(num);
      const refunds = Math.max(0, row.refunds - 1);
      /* Банк відмовив — відкриваємо назад, але лише закрите нами й
         лише коли іншого повернення в дорозі немає, а гроші на місці. */
      const safe = this.one('SELECT COALESCE(SUM(paid - gone), 0) AS n FROM pays WHERE order_num = ?', num).n;
      const free = d.step === 'no' && row.state === 'blocked' && row.auto && !refunds;
      const open = free && safe >= row.nominal * 100;
      let { note } = row;
      if (open) note = '';
      else if (note === GOING && !refunds) note = d.step === 'done' 
        ? refundNote(row.took, row.got, spentBack(row, row.took, row.got)) : REFUSED;
      this.sql.exec(
        'UPDATE certs SET state = ?, note = ?, auto = ?, refunds = ?, changed = ? WHERE order_num = ?',
        open ? 'active' : row.state, note, open ? 0 : row.auto, refunds, this.stamp(row), num
      );
      if (open) this.move('unblock', num, row.code, 0, 'admin');
      // ця відмова вже відома: наступне повернення її за свою не прийме
      if (d.counted) this.sql.exec('UPDATE pays SET refused = refused + 1 WHERE invoice = ?', line(d.invoice, 60));
    }
    return { ok: true, pay, cert: this.certView(this.cert(num)) };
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
    if (BUY_RE.test(num) || (was && was.code !== code)) return taken;
    /* Списане не перераховуємо, хоч би що було в кошику: цей
       запит може надіслати хто завгодно, а зменшити сплачене має
       право лише адмінка. */
    if (was && was.state === 'spent') {
      return {
        ok: true, changed: false, state: 'spent', code, amount: was.amount - was.returned, due: was.due,
        got: was.got, left: this.mine(cert, num), rev: was.changed, others: []
      };
    }
    /* Поки питали банк, покупку могли оформити ще раз: наша заміна вже не
       остання, і другої броні за неї не беремо. */
    if ((was && was.gone) || this.named(d.olds, num).late) return no('num', REPLACED, { gone: true });
    // за цим номером уже ходили гроші — нова спроба хай має новий
    if (was && (was.returned > 0 || was.got > 0)) return taken;
    if (cert.state !== 'active') return no('blocked', BLOCKED);
    if (was && was.invoice && was.invoice !== d.dead) return no('busy', 'Є живий рахунок', { invoice: was.invoice });

    const own = was && was.state === 'held' ? was.amount : 0;
    const free = this.left(cert) + own;
    const tail = phoneTail(d.phone);
    const others = () => this.others(code, num, tail);
    if (free <= 0) return no('empty', EMPTY, { left: this.mine(cert, num), others: others() });

    const amount = Math.min(want, free);
    const due = want - amount + shipping;
    const rev = this.stamp(was);
    this.sql.exec(
      `INSERT INTO spends (order_num, code, amount, due, state, tail, made, changed) VALUES (?, ?, ?, ?, 'held', ?, ?, ?)
       ON CONFLICT (order_num) DO UPDATE SET amount = excluded.amount, due = excluded.due,
         state = excluded.state, invoice = '', plain = 0, changed = excluded.changed,
         tail = CASE WHEN excluded.tail = '' THEN tail ELSE excluded.tail END`,
      num, code, amount, due, tail, this.now(), rev
    );
    if (amount !== own) this.move('hold', num, code, own - amount, d.who);
    return {
      ok: true, changed: true, state: 'held', code, amount, due, got: 0, left: this.mine(cert, num), rev,
      others: amount < want ? others() : []
    };
  }

  /** Хто ще тримає гроші цього коду. same — почала спочатку та сама
   *  людина. Попереду ті, за якими рахунку немає: їх звільняють без
   *  банку, пачками, і живі рахунки не мають їх заступати. */
  others(code, num, tail) {
    return this.rows(
      `SELECT * FROM spends WHERE code = ? AND state = 'held' AND order_num <> ?
        ORDER BY (invoice <> ''), (due = 0 AND tail <> '' AND tail = ?) DESC, changed LIMIT 20`, code, num, tail
    ).map((r) => ({
      orderNum: r.order_num, invoice: r.invoice, rev: r.changed, age: this.now() - r.changed, amount: r.amount,
      same: r.due === 0 && !!tail && r.tail === tail
    }));
  }

  /** Замовлення записане — тепер списуємо насправді. Лише те, що
   *  закрито сертифікатом повністю: доплату підтверджує тільки банк.
   *  admin — натиснув менеджер: код він і так бачить, а новина йому
   *  не потрібна. */
  take(d) {
    const num = line(d.orderNum, 40);
    const row = this.spend(num);
    if (!row || (!d.admin && giftNormalize(d.code) !== row.code)) {
      return no('missing', 'За цим замовленням сертифіката немає', { left: 0 });
    }
    const cert = this.certByCode(row.code);
    const fail = (reason, error) => no(reason, error, { left: this.mine(cert, num) });
    if (row.state === 'spent') {
      return row.due > 0 && row.got < row.due
        ? fail('due', 'За замовленням ще треба доплатити карткою')
        : { ...this.both(num, false), left: this.mine(cert, num) };
    }
    if (row.gone) {
      return no('back', d.admin ? 'Замість цього замовлення оформлено №' + row.gone : REPLACED, { left: this.mine(cert, num), gone: true });
    }
    if (row.state === 'back' && row.returned > 0) return fail('back', 'Списання за цим замовленням скасовано');
    /* plain — покупець передумав і платить карткою повну ціну. Стара
       вкладка не має списати ще й із коду. */
    if (row.due > 0 || (row.state === 'back' && (row.plain > 0 || row.got > 0))) {
      return fail('due', 'Це замовлення оплачують карткою');
    }
    if (cert.state !== 'active') return fail('blocked', BLOCKED);
    const again = row.state === 'back';
    if (again && this.left(cert) < row.amount) return fail('empty', 'Гроші цього сертифіката вже пішли на інше замовлення');
    this.sql.exec(`UPDATE spends SET state = 'spent', changed = ? WHERE order_num = ?`, this.stamp(row), num);
    this.move('spent', num, row.code, again ? -row.amount : 0, d.admin ? 'admin' : 'site');
    const left = this.mine(cert, num);
    if (!d.admin) this.tell(num, 'covered', { code: row.code, off: row.amount, left });
    return { ...this.both(num, true), left };
  }

  /** Попередні спроби тієї самої покупки, які назвав сайт. mine — ті, чий
   *  код він знає: решта нічого не доводить. late — котрусь уже замінив
   *  номер, про який цей запит не чув: він застряг у дорозі, а чинне
   *  давно інше. */
  named(list, by) {
    const olds = (Array.isArray(list) ? list : []).slice(0, 10).map((x) => [line(x && x.orderNum, 40), giftNormalize(x && x.code)]);
    const names = new Set(olds.map(([num]) => num));
    const mine = olds.filter(([num, code]) => num && num !== by && code).map(([num, code]) => {
      const row = this.spend(num);
      return row && row.code === code ? row : null;
    }).filter(Boolean);
    return { mine, late: mine.some((r) => r.gone && r.gone !== by && !names.has(r.gone)) };
  }

  /** Покупку оформлюють наново під номером by: усі названі спроби гаснуть
   *  назавжди, і жодна вкладка грошей за ними вже не візьме. Код доводить,
   *  що це та сама людина; не збігся — поле просто не діє й мовчить.
   *
   *  Усе або нічого, і лише те, що запит сам назвав: інакше запізніла
   *  спроба вбила б уже прийняте замовлення. seen — [[номер, рахунки]] з
   *  виписки (оплату вебхук міг ще не донести), sure — чи банк її дав. */
  replace(d) {
    const by = line(d.by, 40);
    const { mine, late } = this.named(d.olds, by);
    if (!by || !mine.length) return { ok: true, changed: false };
    const self = this.spend(by);
    if (late || (self && self.gone)) return no('num', REPLACED, { gone: true });
    // спроба карткою рядка тут не має — про неї каже лише той, кого вона замінила
    const nums = new Set(mine.flatMap((r) => [r.order_num, r.gone]).filter((n) => n && n !== by));
    const seen = new Map(Array.isArray(d.seen) ? d.seen : []);
    const before = (orderNum) => no('before', '', { orderNum, paid: true });
    for (const num of nums) {
      const list = seen.get(num) || [];
      if (!this.spend(num)) {
        if (!d.sure) return no('look', 'Спершу виписка');
        if (list.some((x) => x.paid > x.back)) return before(num);
        continue;
      }
      this.money(num, list, 'pay');
      const row = this.spend(num);
      if (row.state === 'spent' || row.got > 0) return before(num);
    }
    /* Міняємо лише те, чий код доведено. Номер у gone міг стояти й
       чужий: досить оформити під ним свою спробу. */
    const rows = mine.map((r) => this.spend(r.order_num));
    const dead = new Set(Array.isArray(d.dead) ? d.dead : []);
    const live = rows.find((r) => r.invoice && !dead.has(r.invoice));
    if (live) return no('busy', 'Є живий рахунок', { orderNum: live.order_num, invoice: live.invoice });

    let changed = false;
    for (const row of rows) {
      if (row.gone === by) continue;
      this.sql.exec(
        `UPDATE spends SET state = 'back', gone = ?, plain = 0, invoice = '', changed = ? WHERE order_num = ?`,
        by, this.stamp(row), row.order_num
      );
      if (row.state === 'held') this.move('release', row.order_num, row.code, row.amount, 'pay');
      changed = true;
    }
    /* Хто вказував на щойно замінений номер, тепер вказує на чинний:
       адмінка веде туди менеджера, а того номера в базі може й не бути. */
    for (const { order_num: num } of rows) this.sql.exec('UPDATE spends SET gone = ? WHERE gone = ?', by, num);
    return { ok: true, changed };
  }

  /** Котрі з названих номерів справді замінило замовлення by. */
  gone(d) {
    const by = line(d.by, 40);
    const nums = (Array.isArray(d.nums) ? d.nums : []).slice(0, 10).map((n) => line(n, 40));
    return { ok: true, nums: [...new Set(nums)].filter((n) => { const r = by && this.spend(n); return !!r && r.gone === by; }) };
  }

  /** Списане замовлення змінили: доплата йде за новою сумою, вгору чи
   *  вниз. total — усе замовлення з доставкою, shipping — доставка в
   *  ньому: сертифікат закриває лише товар. Поки чистих грошей карткою
   *  немає: повернуте не рахується, а сплачене розбирає людина.
   *
   *  Правило живе лише тут, тож dry — спитати, чи зміниться доплата.
   *  Рядок віддаємо й тоді, коли нічого не змінили: перша відповідь
   *  могла загубитись, а рахунок виставляють саме за ним. */
  price(d) {
    const total = whole(d.total);
    const goods = total - whole(d.shipping ?? 0);
    if (total < 0 || goods < 0 || goods > total) return no('amount', 'Хибна сума замовлення');
    const row = this.spend(d.orderNum);
    const same = () => ({ ...this.order({ orderNum: d.orderNum }), changed: false });
    if (!row || row.state !== 'spent' || row.got > 0) return same();
    const due = total - Math.min(row.amount - row.returned, goods);
    if (due === row.due) return same();
    if (d.dry) return { ok: true, changed: true, due };
    if (row.invoice && row.invoice !== d.dead) return no('busy', 'Є живий рахунок', { invoice: row.invoice });
    this.sql.exec("UPDATE spends SET due = ?, invoice = '', changed = ? WHERE order_num = ?", due, this.stamp(row), d.orderNum);
    return { ...this.order({ orderNum: d.orderNum }), changed: true };
  }

  /** Відпустити бронь. plain — повна ціна, якщо далі платитимуть
   *  без сертифіката: такі гроші не означають, що бронь ожила. */
  release(d) {
    const row = this.spend(d.orderNum);
    if (!row) return { ok: true, changed: false, state: '' };
    if (row.state === 'spent') return no('spent', 'Замовлення вже сплачено сертифікатом');
    if (d.rev != null && row.changed !== d.rev) return no('stale', 'Замовлення щойно змінилось');
    if (row.gone && d.plain) return no('gone', REPLACED, { gone: true });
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
    /* Перша відповідь могла загубитись. Повторне натискання без цього
       повернуло б частину вдруге. */
    if (d.returned != null && whole(d.returned) !== row.returned) {
      return no('stale', 'На сертифікат уже повернуто ' + uah(row.returned) + '. Оновіть сторінку');
    }
    if (row.state === 'back') return this.both(d.orderNum, false);
    const rest = row.amount - row.returned;
    const amount = d.amount == null || d.amount === '' ? rest : whole(d.amount);
    if (row.state === 'held' && amount !== rest) {
      return no('held', 'Замовлення ще не оплачено — повернути можна лише все разом');
    }
    if (amount > rest || (amount <= 0 && rest > 0)) {
      return no('amount', 'Повернути можна від 1 до ' + uah(rest));
    }
    /* Рахунок на доплату гасне разом зі списанням — але лише коли за
       ним ще нічого не прийшло й повертають усе. Часткове повернення
       чинної доплати не скасовує, а сплачений рахунок не погасити. */
    const kill = row.got === 0 && amount === rest && row.due > 0;
    if (row.invoice && kill && row.invoice !== d.dead) return no('busy', 'Є живий рахунок', { invoice: row.invoice });
    if (row.state === 'held') {
      /* Частину доплати вже внесли: далі це справа менеджера, і забрати
         ці гроші з коду знову самі ми не маємо права. */
      this.sql.exec(
        `UPDATE spends SET state = 'back', returned = ?, invoice = '', changed = ? WHERE order_num = ?`,
        // закрите повністю чекає на take: скасоване людиною він не забере
        row.got > 0 || row.due === 0 ? rest : 0, this.stamp(row), d.orderNum
      );
      this.move('release', d.orderNum, row.code, rest, 'admin');
      return this.both(d.orderNum, true);
    }
    this.sql.exec(
        `UPDATE spends SET returned = returned + ?, state = ?, invoice = ?, changed = ? WHERE order_num = ?`,
      amount, amount === rest ? 'back' : 'spent', kill ? '' : row.invoice, this.stamp(row), d.orderNum
    );
    this.move('back', d.orderNum, row.code, amount, 'admin');
    return this.both(d.orderNum, true);
  }

  apply(d) {
    const num = line(d.orderNum, 40);
    const want = whole(d.want);
    const shipping = whole(d.shipping ?? 0);
    if (!num || BUY_RE.test(num)) return no('num', 'Вкажіть номер замовлення');
    if (want < 1 || shipping < 0) return no('amount', 'Вкажіть, скільки списати');
    const code = giftNormalize(d.code);
    const was = this.spend(num);
    if (was && was.state !== 'back') {
      if (was.code !== code) return no('num', 'За цим замовленням уже платять іншим сертифікатом');
      if (was.state === 'spent') return this.both(num, false);
      if (was.due === 0) return no('held', 'Гроші за цим замовленням уже відкладено — підтвердьте списання');
      return no('held', 'Покупець саме оплачує це замовлення. Спершу поверніть гроші на сертифікат');
    }
    const found = this.look(d);
    if (!found.ok) return found;
    /* Рівно стільки, скільки бачив менеджер, або нічого: узяти мовчки
       менше — це доплата, про яку ніхто не знає. */
    if (found.left < want) {
      const others = this.others(code, num, '');
      const top = [...others].sort((a, b) => b.amount - a.amount)[0];
      return no('less', 'На сертифікаті зараз вільно ' + uah(found.left) +
        (top ? ', решту тримає неоплачене замовлення №' + top.orderNum : ''),
      { left: found.left, holder: top ? top.orderNum : '', others });
    }
    const amount = want;
    if (d.total != null && whole(d.total) < amount) return no('amount', 'Списати можна не більше, ніж коштує замовлення');
    /* total — усе замовлення з доставкою: доплата тоді рахується від
       нього, і вже сплачене карткою в неї входить, а не губиться. */
    const total = whole(d.total);
    const due = total >= 0 ? Math.max(0, total - amount) : want - amount + shipping;
    if (was && was.got > due) return no('paid', 'Замовлення вже оплачено карткою');
    /* Рахунок покупця гасять лише тоді, коли списання справді буде:
       відмова не має лишати людину без сторінки оплати. dry — лише
       перевірка. */
    if (d.dry) return { ok: true, changed: false };
    if (was && was.invoice && was.invoice !== d.dead) return no('busy', 'Є живий рахунок', { invoice: was.invoice });
    this.sql.exec(
      `INSERT INTO spends (order_num, code, amount, due, state, made, changed) VALUES (?, ?, ?, ?, 'spent', ?, ?)
       ON CONFLICT (order_num) DO UPDATE SET code = excluded.code, amount = excluded.amount, returned = 0,
         due = excluded.due, state = 'spent', invoice = '', plain = 0, changed = excluded.changed, gone = ''`,
      num, code, amount, due, this.now(), this.stamp(was)
    );
    this.move('apply', num, code, -amount, 'admin');
    // гроші попереднього рахунку: про них уже знають, казати вдруге нічого
    if (d.list) this.money(num, d.list, 'admin', true);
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
    /* Лишилась частина номіналу — вирішує людина. Не лишилось нічого — код
       платив би чужими грошима, хоч би що радила примітка на екрані. */
    if (changed && state === 'active' && spentBack(row, row.took, row.got)) {
      return no('refunded', 'За цей сертифікат уже повернуто ' + uah(row.took - row.got) + ' із ' + uah(row.took) +
        ' — розблокувати його не можна. Потрібен новий — оформіть нову купівлю');
    }
    // далі це рішення людини, і самі ми його вже не скасовуємо
    this.sql.exec(
        'UPDATE certs SET state = ?, note = ?, auto = 0, refunds = ?, changed = ? WHERE order_num = ?',
      state, line(d.note, 300), state === 'active' ? 0 : row.refunds, this.stamp(row), d.orderNum
    );
    if (changed) this.move(state === 'blocked' ? 'block' : 'unblock', d.orderNum, row.code, 0, 'admin');
    return { ok: true, changed, cert: this.certView(this.cert(d.orderNum)) };
  }

  /* --- Що бачить адмінка --- */

  /** Справжні сертифікати, а тоді свіжі неоплачені: рахунок просить
   *  хто завгодно, і сміття не має їх заступати. */
  recent(since, waiting) {
    const q = 'SELECT * FROM certs WHERE state = ? AND made > ? ORDER BY made DESC LIMIT ?';
    const live = [...this.rows(q, 'active', since, SHOW_CERTS), ...this.rows(q, 'blocked', since, SHOW_CERTS)]
      .sort((a, b) => b.made - a.made);
    return [...live, ...this.rows(q, 'waiting', since, waiting)];
  }

  allSums() {
    return new Map(this.rows(
      `SELECT code, SUM(amount - returned) AS used,
              SUM(CASE WHEN state = 'held' THEN amount - returned ELSE 0 END) AS held
         FROM spends WHERE state IN ('held', 'spent') GROUP BY code`
    ).map((r) => [r.code, r]));
  }

  allKept() {
    return new Map(this.rows('SELECT code, COUNT(*) AS n FROM keeps GROUP BY code').map((r) => [r.code, r.n]));
  }

  /** Виписка → реєстр. Другий шлях для всього, що не доніс вебхук:
   *  кличе його адмінка, поки відкрита. orders — [номер, рахунки].
   *  ask — про що воркер має спитати банк окремо: повернення, які ще не
   *  завершились (про відмову виписка мовчить), і старі купівлі. */
  sync(d) {
    for (const [num, list] of Array.isArray(d.orders) ? d.orders : []) this.money(String(num), list, 'sync');

    const now = this.now();
    /* Подарунок уже в руках — власникові його видно. Неоплаченого не
       чіпаємо: адмінка назве його знову, доки given порожній. */
    for (const num of (Array.isArray(d.given) ? d.given : []).slice(0, SHOW_CERTS)) {
      this.sql.exec("UPDATE certs SET given = ? WHERE order_num = ? AND given = 0 AND state <> 'waiting'", now, String(num));
    }
    const kept = this.allKept();
    const old = now - SHOW_DAYS * DAY;
    const sums = this.allSums();
    const certs = {};
    for (const row of this.recent(old, SHOW_CERTS).slice(0, SHOW_CERTS)) {
      const c = this.certView(row, sums.get(row.code) || { used: 0, held: 0 }, kept.get(row.code) || 0);
      const i = c.info;
      certs[c.orderNum] = {
        code: c.code, nominal: c.nominal, left: c.left, state: c.state, kind: c.kind, toName: c.toName,
        note: c.note, who: i.who, via: i.via || '', at: i.at || '',
        buyer: { name: i.buyer.name, phone: i.buyer.phone }, receiver: i.receiver || null,
        delivery: i.delivery, email: i.buyer.email, comment: i.comment, paid: c.paid,
        mail: c.mail, given: c.given, kept: c.kept
      };
    }
    const spends = {};
    const known = new Map();
    // порожні відпущені броні — у кінці: справжніх списань вони не витісняють
    for (const r of this.rows(
      `SELECT * FROM spends WHERE made > ?
        ORDER BY (state = 'back' AND returned = 0 AND took = 0), made DESC LIMIT ?`, old, SHOW_SPENDS
    )) {
      spends[r.order_num] = { code: r.code, off: r.amount, returned: r.returned, due: r.due, state: r.state, tail: r.tail, gone: r.gone, ...this.shut(r, known) };
    }
    const waits = this.rows(
      'SELECT invoice, order_num FROM pays WHERE wait > ? ORDER BY wait DESC LIMIT 5', Math.max(0, now - ASK_DAYS * DAY)
    );
    const aged = this.rows(
      `SELECT p.invoice, p.order_num FROM certs c JOIN pays p ON p.order_num = c.order_num
        WHERE c.state = 'active' AND c.paid < ? AND p.paid > p.back AND p.asked < ? ORDER BY p.asked, c.paid LIMIT 2`,
      now - OLD_DAYS * DAY, now - DAY
    );
    for (const p of aged) this.sql.exec('UPDATE pays SET asked = ? WHERE invoice = ?', now, p.invoice);
    const ask = [...waits, ...aged].map((p) => ({ orderNum: p.order_num, invoice: p.invoice }));
    return { ok: true, certs, spends, ...(ask.length ? { ask } : {}) };
  }

  /** Один номер просто зараз: дані pay-map бувають старі на пів
   *  хвилини, а менеджер саме збирається скасувати чи списати. */
  row(d) {
    const cert = this.cert(d.orderNum);
    const spend = this.spend(d.orderNum);
    const known = new Map();
    const spends = cert && cert.code ? this.rows('SELECT * FROM spends WHERE code = ? ORDER BY made DESC, order_num', cert.code) : [];
    return {
      ok: true,
      cert: cert ? { ...this.certView(cert), spends: spends.map((r) => this.spendView(r, known)) } : null,
      spend: spend ? this.spendView(spend) : null
    };
  }

  /** totals: sold = spent + held + left + frozen. Повернені сертифікати
   *  сюди не входять: їхніх грошей у магазині вже немає. */
  list() {
    const sums = this.allSums();
    const kept = this.allKept();
    const byCode = new Map();
    const known = new Map();
    for (const r of this.rows('SELECT * FROM spends ORDER BY made DESC, order_num')) {
      if (!byCode.has(r.code)) byCode.set(r.code, []);
      byCode.get(r.code).push(this.spendView(r, known));
    }
    const totals = { count: 0, sold: 0, spent: 0, held: 0, left: 0, frozen: 0, refunded: 0, waiting: 0 };
    totals.refunded = this.one('SELECT COALESCE(SUM(took - got), 0) AS n FROM certs').n;
    const certs = this.rows(
      `SELECT * FROM certs WHERE state IN ('active', 'blocked')
       UNION ALL SELECT * FROM (SELECT * FROM certs WHERE state = 'waiting' ORDER BY made DESC LIMIT 200)
       ORDER BY made DESC`
    ).map((r) => {
      const v = { ...this.certView(r, sums.get(r.code) || { used: 0, held: 0 }, kept.get(r.code) || 0), spends: byCode.get(r.code) || [] };
      if (r.state === 'waiting') totals.waiting++;
      else if (r.state === 'active' || r.got >= r.nominal) {
        totals.count++;
        totals.sold += v.nominal;
        totals.spent += v.nominal - v.left - v.held;
        totals.held += v.held;
        totals[r.state === 'active' ? 'left' : 'frozen'] += v.left;
      }
      return v;
    });
    return { ok: true, certs, totals };
  }
}
