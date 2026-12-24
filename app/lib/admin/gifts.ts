/* ============================================================
   REYTER — сертифікат очима адмінки
   ------------------------------------------------------------
   Про сертифікат у замовленні є два різні твердження:

   • customer.gift.off — що написав браузер покупця;
   • gifts.spends[номер] — що списав реєстр воркера.

   Перше може бути підробленим, друге — ні. Тому гроші рахуємо
   лише за другим, а перше потрібне рівно для одного: помітити,
   коли вони розійшлись.

   Модуль чистий, без Firebase і мережі: картка, рядок списку,
   черга й автопідтвердження питають те саме в одному місці.
   ============================================================ */

import {
  dueOf,
  giftBuyOf,
  giftMoney,
  giftNormalize,
  giftPayOf,
  isGiftBuy,
  type GiftKind,
  type GiftVia
} from '../gift';
import type { GiftCert, GiftSpend } from '../gift-api';
import type { GiftMap, GiftMapCert, PaySum, RefundGift } from '../pay';
import { telegramOf } from '../site-config';

/** Замовлення настільки, наскільки воно потрібне тут. */
export interface GiftOrder {
  num?: string;
  date?: string;
  status?: string;
  total?: number;
  shipping?: number;
  items?: unknown;
  customer?: unknown;
  payInvoiceId?: string;
}

const day = 86_400_000;
/* Реєстр віддає останні 120 днів. Межа трохи ближча: на самому
   краю замовлення то було б у відповіді, то ні. */
const MAP_DAYS = 115;

export type GiftPayState =
  /** Сертифіката в замовленні немає. */
  | 'none'
  /** Реєстр не відповів — не знаємо нічого. */
  | 'unknown'
  /** Замовлення старше за те, що віддає реєстр. */
  | 'old'
  /** У замовленні вписано, а в реєстрі списання немає. */
  | 'missing'
  /** Гроші відкладено, доплата карткою ще не прийшла. */
  | 'held'
  /** Списано менше, ніж стоїть у замовленні. */
  | 'less'
  /** Не списано нічого: гроші повернуто або бронь відпущено, бо
   *  доплата так і не прийшла. */
  | 'back'
  /** Списання є, але платили з іншого телефону: замовлення могли
   *  вписати в базу під чужим номером. */
  | 'alien'
  | 'ok';

export interface OrderMoney {
  state: GiftPayState;
  code: string;
  /** Скільки вписано в замовленні. */
  claimed: number;
  /** Скільки справді списано й не повернуто. */
  confirmed: number;
  /** Відкладено під доплату, яка ще не прийшла. */
  held: number;
  /** Скільки менеджер повернув на сертифікат. Відпущена бронь
   *  лишає тут нуль: її ніхто не повертав. */
  returned: number;
  /** Скільки має прийти карткою чи готівкою. */
  due: number;
  /** Скільки вже прийшло карткою, за вирахуванням повернень. */
  card: number;
  /** Карткою взято більше, ніж треба: повернути покупцеві. */
  extra: number;
  /** Із сертифіката списано більше, ніж коштує товар: замовлення
   *  здешевшало після оплати. Повертається на сертифікат. */
  over: number;
  /** Картка не потрібна: усе закрив сертифікат. */
  covered: boolean;
}

/** Телефон для порівняння: +380…, 380… і 0… — той самий номер. */
const digits9 = (v: unknown) => String(v ?? '').replace(/\D/g, '').slice(-9);

/** Списання за цим номером робили з іншого телефону. Порожній
 *  хвіст — реєстр не знає, і ми не вигадуємо. */
function alienSpend(o: GiftOrder, gifts: GiftMap | null | undefined): string {
  const tail = isGiftBuy(o) ? '' : gifts?.spends[String(o.num || '')]?.tail || '';
  const cu = (o.customer || {}) as { phone?: unknown };
  return tail && !digits9(cu.phone).endsWith(tail) ? tail : '';
}

/** Гроші замовлення. gifts: null — реєстр мовчить. */
export function orderMoney(
  o: GiftOrder,
  gifts: GiftMap | null | undefined,
  pay?: PaySum | null,
  now: Date = new Date()
): OrderMoney {
  const total = Math.max(0, Math.round(Number(o.total) || 0));
  const card = pay ? Math.max(0, pay.paid - pay.refunded) : 0;
  const said = giftPayOf(o);
  const spend = isGiftBuy(o) ? undefined : gifts?.spends[String(o.num || '')];

  /* Сертифікат покриває лише товари: гривні понад їхню ціну не
     гасять доставки, а мають вернутись на баланс. Тим самим
     обрізаємо й вписане: замовлення здешевшало, зайве повернули —
     і картка не має шукати гривень, яких більше не треба. */
  const goods = Math.max(0, total - Math.max(0, Math.round(Number(o.shipping) || 0)));
  const claimed = Math.min(said?.off ?? 0, goods);

  const alien = !!alienSpend(o, gifts);

  const net = spend ? Math.max(0, Math.round(spend.off - spend.returned)) : 0;
  const confirmed = !alien && spend?.state === 'spent' ? net : 0;
  const held = !alien && spend?.state === 'held' ? net : 0;

  const at = Date.parse(String(o.date || ''));
  const old = Number.isFinite(at) && now.getTime() - at > MAP_DAYS * day;

  let state: GiftPayState;
  if (isGiftBuy(o) || (!said && !spend)) state = 'none';
  else if (!gifts) state = 'unknown';
  else if (!spend) state = old ? 'old' : 'missing';
  else if (alien) state = 'alien';
  else if (!net || spend.state === 'back') state = 'back';
  else if (spend.state === 'held') state = 'held';
  else state = confirmed < claimed ? 'less' : 'ok';

  const due = total - Math.min(confirmed + held, goods);

  /* Без реєстру різницю не рахуємо: він міг закрити більше, ніж
     видно звідси, і повернення вийшло б навмання. Так само, коли
     невідомо, чиє це замовлення. */
  const known = state !== 'unknown' && state !== 'old' && state !== 'alien';
  return {
    state,
    // код із чужого списання цьому замовленню не показуємо
    code: (alien ? '' : spend?.code) || said?.code || '',
    claimed,
    confirmed,
    held,
    returned: spend ? Math.max(0, Math.round(spend.returned)) : 0,
    due,
    card,
    extra: known ? Math.max(0, card - due) : 0,
    over: Math.max(0, confirmed - goods),
    covered: state === 'ok' && due === 0
  };
}

/** Що має прийти через касу за цим замовленням. Де реєстр не дав
 *  відповіді, лишається вписане в замовленні. */
export function cashOf(o: GiftOrder, gifts?: GiftMap | null): number {
  const m = orderMoney(o, gifts);
  return m.state === 'unknown' || m.state === 'old' ? dueOf(o) : m.due;
}

/** Чи можна підтвердити замовлення без людини. Звичайне — щойно
 *  пройшов рахунок. Із сертифікатом цього мало: спершу списання
 *  має підтвердити реєстр. */
export function readyToConfirm(
  o: GiftOrder,
  gifts: GiftMap | null | undefined,
  invoiceState: string | undefined,
  twins?: ReadonlySet<string>
): boolean {
  if (o.status !== 'new') return false;
  const paid = !!String(o.payInvoiceId || '') && invoiceState === 'success';
  /* Чи це справді те замовлення, за яке платили, має вирішити
     людина. */
  if (giftAlarms(o, gifts, twins).length) return false;
  /* Купівлю звіряємо з реєстром: без нього оплаченим здалось би й
     замовлення, вписане в базу під чужим номером. */
  if (isGiftBuy(o)) return paid && gifts?.certs[String(o.num || '')]?.state === 'active';
  const m = orderMoney(o, gifts);
  if (m.state === 'none') return paid;
  if (m.state !== 'ok') return false;
  if (m.covered) return true;
  /* Рахунок міг бути виставлений на меншу суму, ніж стоїть у
     замовленні: тоді «оплачено» ще не означає «оплачено все». */
  const asked = gifts?.spends[String(o.num || '')]?.due ?? 0;
  return paid && asked >= m.due - 1;
}

/** Мітка оплати, коли сертифікат каже більше за рахунок у банку.
 *  null — показуємо стан рахунку, як у звичайного замовлення. */
export function giftBadge(m: OrderMoney): { text: string; tone: 0 | 1 | 2 } | null {
  switch (m.state) {
    case 'ok':
      return m.covered ? { text: 'Сплачено сертифікатом', tone: 0 } : null;
    case 'missing':
    case 'less':
    case 'alien':
      return { text: 'Сертифікат не підтверджено', tone: 2 };
    case 'back':
      return { text: 'Сертифікат не списано', tone: 1 };
    case 'unknown':
      return { text: 'Сертифікат не звірено', tone: 1 };
    default:
      return null;
  }
}

/** Пояснення під сумою в картці. */
export function giftNote(m: OrderMoney): { text: string; bad: boolean } | null {
  const n = (v: number) => v.toLocaleString('uk-UA') + ' грн';
  switch (m.state) {
    case 'unknown':
      return {
        text:
          'Дані сертифіката недоступні: реєстр не відповів. У замовленні вписано ' +
          n(m.claimed) + ', але це ще не доказ оплати.',
        bad: true
      };
    case 'old':
      return {
        text:
          'У замовленні вписано ' + n(m.claimed) + ' із сертифіката. Замовлення давнє — ' +
          'списання дивіться у «Промокоди → Сертифікати».',
        bad: false
      };
    case 'missing':
      return {
        text:
          'Реєстр не знає списання за цим замовленням, хоча вписано ' + n(m.claimed) +
          '. Не відправляйте товар, поки оплату не зʼясовано.',
        bad: true
      };
    case 'less':
      return {
        text:
          'Із сертифіката списано ' + n(m.confirmed) + ', а в замовленні вписано ' + n(m.claimed) +
          '. Бракує ' + n(m.claimed - m.confirmed) + '.',
        bad: true
      };
    case 'held':
      return { text: n(m.held) + ' відкладено на сертифікаті й спишеться, щойно пройде доплата.', bad: false };
    case 'back':
      return {
        text:
          (m.returned
            ? n(m.returned) + ' повернуто на сертифікат'
            : 'Із сертифіката нічого не списано: доплата не надійшла, і гроші знову на ньому') +
          '. До сплати — вся сума замовлення.',
        bad: true
      };
    default:
      return null;
  }
}

/* ============================================================
   КУПІВЛЯ
   ============================================================ */

/** Електронний сертифікат: посилки немає, отже й накладної. */
export function noParcel(o: GiftOrder): boolean {
  return isGiftBuy(o) && giftBuyOf(o)?.kind === 'online';
}

/** Сертифікат їде не покупцеві: адреса й отримувач у замовленні
 *  чужі, і вважати їх його власними не можна. */
export function forOther(o: GiftOrder): boolean {
  return isGiftBuy(o) && giftBuyOf(o)?.who === 'other';
}

/** Замовлення, з якого можна взяти адресу самого покупця. */
export function hasOwnAddress(o: GiftOrder): boolean {
  return !forOther(o) && !noParcel(o);
}

/** Хто прийде на пошту за посилкою. Замовлення сюди дають уже
 *  звіреним: див. trustedOrder. */
export function receiverOf(o: GiftOrder): { name: string; phone: string } {
  const cu = (o.customer || {}) as { name?: unknown; phone?: unknown };
  const own = { name: String(cu.name ?? ''), phone: String(cu.phone ?? '') };
  if (!forOther(o)) return own;
  const r = giftBuyOf(o)?.receiver;
  return { name: r?.name || own.name, phone: r?.phone || own.phone };
}

/** Чи знає реєстр, хто купив цей сертифікат. */
export function buyVerified(o: GiftOrder, gifts: GiftMap | null | undefined): boolean {
  return isGiftBuy(o) && !!gifts?.certs[String(o.num || '')]?.owner;
}

/** Купівля з людьми й контактами з реєстру.
 *
 *  Замовлення в базу може записати будь-хто, зокрема під номером
 *  чужої оплаченої купівлі й зі СВОЇМ контактом. Код у картці
 *  справжній — і поїхав би злодієві. Тому все, за чим надсилають,
 *  беремо з реєстру; решта замовлень вертається такою, як була. */
export function trustedOrder<T extends GiftOrder>(o: T, gifts: GiftMap | null | undefined): T {
  if (!isGiftBuy(o)) return o;
  const cert = gifts?.certs[String(o.num || '')];
  const owner = cert?.owner;
  if (!cert || !owner) return o;
  // «передзвонити на інший номер» — теж контакт, і теж не з реєстру
  const { confirm: _, ...cu } = (o.customer || {}) as Record<string, unknown>;
  return {
    ...o,
    customer: {
      ...cu,
      name: owner.buyer.name,
      phone: owner.buyer.phone,
      giftBuy: {
        nominal: cert.nominal,
        fee: giftBuyOf(o)?.fee ?? 0,
        kind: cert.kind,
        toName: cert.toName,
        who: owner.who,
        ...(cert.kind === 'online' ? { via: owner.via, at: owner.at } : {}),
        ...(cert.kind === 'print' && owner.receiver ? { receiver: owner.receiver } : {})
      }
    }
  };
}

const KIND_TITLE: Record<GiftKind, string> = { print: 'друкований', online: 'електронний' };
const VIA_SAY: Record<GiftVia, string> = {
  email: 'пошта', telegram: 'Telegram', whatsapp: 'WhatsApp', viber: 'Viber'
};

/** Контакт для порівняння: телефон — девʼятьма цифрами, логін і
 *  пошта — без @, посилання й великих літер. */
function sameContact(a: string, b: string): boolean {
  const flat = (v: string) => {
    const raw = v.trim();
    if (/^\+?[\d\s()-]{9,}$/.test(raw)) return digits9(raw);
    return raw.toLowerCase().replace(/^(?:https?:\/\/)?(?:t\.me\/|@)/, '');
  };
  return flat(a) === flat(b);
}
const sameName = (a: string, b: string) => {
  const flat = (v: string) => v.trim().replace(/\s+/g, ' ').toLowerCase();
  return flat(a) === flat(b);
};

/** Чим замовлення відрізняється від реєстру — словами. */
export function buyMismatch(o: GiftOrder, gifts: GiftMap | null | undefined): string[] {
  const cert = isGiftBuy(o) ? gifts?.certs[String(o.num || '')] : undefined;
  if (!cert) return [];
  const b = giftBuyOf(o);
  if (!b) return ['у замовленні немає даних про сертифікат'];

  const out: string[] = [];
  const say = (what: string, here: string, there: string) =>
    out.push(what + ': у замовленні ' + (here || 'порожньо') + ', у реєстрі ' + (there || 'порожньо'));

  if (cert.nominal !== b.nominal) say('номінал', uah(b.nominal), uah(cert.nominal));
  if (cert.kind !== b.kind) say('вид', KIND_TITLE[b.kind], KIND_TITLE[cert.kind]);

  const owner = cert.owner;
  if (!owner) return out;
  if (cert.kind === 'online' && b.kind === 'online') {
    if (owner.via !== b.via) {
      say('спосіб', b.via ? VIA_SAY[b.via] : '', owner.via ? VIA_SAY[owner.via] : '');
    }
    if (!sameContact(owner.at, b.at || '')) say('контакт', b.at || '', owner.at);
  }
  const phone = String(((o.customer || {}) as { phone?: unknown }).phone ?? '');
  if (digits9(phone) !== digits9(owner.buyer.phone)) say('телефон покупця', phone, owner.buyer.phone);

  const here = b.receiver;
  const there = owner.receiver;
  if (
    !sameName(here?.name || '', there?.name || '') ||
    digits9(here?.phone) !== digits9(there?.phone)
  ) {
    const line = (r?: { name: string; phone: string }) =>
      r ? [r.name, r.phone].filter(Boolean).join(', ') : 'сам покупець';
    say('отримувач', line(here), line(there));
  }
  return out;
}

/* ---------- Чи те це замовлення ---------- */

export interface GiftAlarm {
  /** Коротко — червоною міткою в рядку. */
  mark: string;
  /** Повністю — у картці. */
  text: string;
}

/** Номери, які в базі стоять більше ніж раз. Лише там, де замішані
 *  гроші сертифіката: G-… і R- із пʼятьма цифрами. Трицифрові
 *  номери звичайних замовлень збігаються й чесно. */
export function twinNums(orders: GiftOrder[], gifts?: GiftMap | null): Set<string> {
  const seen = new Set<string>();
  const out = new Set<string>();
  for (const o of orders) {
    const num = String(o.num || '');
    const ours = /^G-\d/.test(num) || /^R-\d{6}-\d{5}$/.test(num) || !!gifts?.spends[num];
    if (!ours) continue;
    if (seen.has(num)) out.add(num);
    seen.add(num);
  }
  return out;
}

/** Чому цьому замовленню не можна вірити на слово. Порожньо —
 *  усе гаразд, і так у кожного звичайного. */
export function giftAlarms(
  o: GiftOrder,
  gifts: GiftMap | null | undefined,
  twins?: ReadonlySet<string>
): GiftAlarm[] {
  const out: GiftAlarm[] = [];
  if (twins?.has(String(o.num || ''))) {
    out.push({
      mark: 'Є ще одне замовлення з цим номером',
      text:
        'Є ще одне замовлення з цим номером, а гроші прийшли за одним. Знайдіть обидва пошуком за ' +
        'номером і зʼясуйте, котре справжнє, — доти нічого не надсилайте.'
    });
  }
  const diff = buyMismatch(o, gifts);
  if (diff.length) {
    out.push({
      mark: 'Не збігається з реєстром',
      text:
        'Не збігається з реєстром — ' + diff.join('; ') +
        '. Вірте реєстру: замовлення в базі міг записати хтось інший.'
    });
  }
  const tail = alienSpend(o, gifts);
  if (tail) {
    const phone = String(((o.customer || {}) as { phone?: unknown }).phone ?? '');
    out.push({
      mark: 'Платили з іншого телефону',
      text:
        'Сертифікатом платили з іншого телефону: у замовленні ' + (phone || 'порожньо') +
        ', у реєстрі номер закінчується на ' + tail +
        '. Не відправляйте товар, поки не зʼясуєте, хто платив.'
    });
  }
  return out;
}

export interface BuyView {
  nominal: number;
  fee: number;
  kind: GiftKind;
  toName: string;
  who: 'self' | 'other';
  via?: GiftVia;
  at?: string;
  receiver?: { name: string; phone: string };
  /** Порожній, поки сертифікат не діє. */
  code: string;
  state: 'waiting' | 'active' | 'blocked' | 'unknown';
  left: number;
  /** Скільки з номіналу вже витрачено або відкладено. */
  used: number;
  note: string;
  /** Кому й куди — зі слів реєстру, а не самого замовлення. */
  verified: boolean;
}

/** Куплений сертифікат: реєстр головний, замовлення — запасне. */
export function buyView(o: GiftOrder, gifts: GiftMap | null | undefined): BuyView | null {
  if (!isGiftBuy(o)) return null;
  const b = giftBuyOf(trustedOrder(o, gifts));
  const cert: GiftMapCert | undefined = gifts?.certs[String(o.num || '')];
  if (!b && !cert) return null;

  const nominal = cert?.nominal || b?.nominal || 0;
  return {
    nominal,
    fee: b?.fee ?? 0,
    kind: cert?.kind ?? b?.kind ?? 'print',
    toName: cert?.toName || b?.toName || '',
    who: b?.who ?? 'self',
    ...(b?.via ? { via: b.via } : {}),
    ...(b?.at ? { at: b.at } : {}),
    ...(b?.receiver ? { receiver: b.receiver } : {}),
    code: cert?.state === 'active' ? cert.code : '',
    state: cert?.state ?? 'unknown',
    left: cert?.left ?? 0,
    used: cert && cert.state !== 'waiting' ? Math.max(0, nominal - cert.left) : 0,
    note: cert?.note ?? '',
    verified: !!cert?.owner
  };
}

/** Куди написати людині. Порожньо — посилання скласти нема з чого:
 *  показуємо контакт словами, а не ведемо в нікуди. */
export function contactLink(via: GiftVia | undefined, at: string | undefined): string {
  const raw = String(at || '').trim();
  if (!raw) return '';
  if (via === 'email') return raw.includes('@') ? 'mailto:' + raw : '';

  let digits = raw.replace(/\D/g, '');
  if (/^0\d{9}$/.test(digits)) digits = '38' + digits;
  const phone = /^[+\d][\d\s()+.-]*$/.test(raw) && digits.length >= 10 ? digits : '';

  if (via === 'telegram') {
    const nick = raw.replace(/^(?:https?:\/\/)?(?:t\.me\/|@)/i, '');
    if (phone) return telegramOf('+' + phone);
    return /^[a-z]\w{3,31}$/i.test(nick) ? telegramOf(nick) : '';
  }
  if (!phone) return '';
  if (via === 'whatsapp') return 'https://wa.me/' + phone;
  return via === 'viber' ? 'viber://chat?number=%2B' + phone : '';
}

/* ============================================================
   ЩО СПИТАТИ ПЕРЕД НЕБЕЗПЕЧНИМ
   ============================================================ */

const uah = (v: number) => v.toLocaleString('uk-UA') + ' грн';

/** Скасовують або видаляють замовлення, сплачене сертифікатом.
 *  null — повертати нічого. */
export function backQuestion(o: GiftOrder, m: OrderMoney): { title: string; text: string; amount: number } | null {
  if (!m.confirmed) return null;
  return {
    amount: m.confirmed,
    title: 'Повернути ' + uah(m.confirmed) + ' на сертифікат ' + m.code + '?',
    text:
      'За замовлення №' + (o.num || '') + ' із сертифіката списано ' + uah(m.confirmed) +
      '. Після повернення ними знову можна буде розрахуватись.' +
      (m.card ? '\n\nОплачене карткою (' + uah(m.card) + ') повертається окремо — кнопкою «Повернути кошти».' : '')
  };
}

/** Попередження перед поверненням грошей за купівлю. */
export function refundWarning(v: BuyView | null): string {
  if (!v) return '';
  if (v.state === 'unknown') {
    return 'Реєстр сертифікатів не відповів: перевірте у «Промокоди → Сертифікати», чи ним уже не розрахувались.';
  }
  if (v.state === 'waiting') return '';
  return (
    (v.used
      ? 'УВАГА: із сертифіката вже використано ' + uah(v.used) + ' із ' + uah(v.nominal) +
        ' — ці гроші покупець отримав товаром. '
      : '') +
    (v.state === 'blocked'
      ? 'Сертифікат уже заблоковано.'
      : 'Повернення заблокує сертифікат ' + v.code + ': розрахуватись ним більше не можна буде.')
  );
}

/** Ручне списання: скільки просимо й що лишиться доплатити. Доплату
 *  рахуємо так само, як воркер: total − списане − сплачене карткою.
 *  left — залишок на сертифікаті. */
export function applyPlan(
  o: GiftOrder,
  m: Pick<OrderMoney, 'card'>,
  left: number
): { want: number; total: number; card: number; shipping: number; take: number; rest: number } {
  const total = Math.max(0, Math.round(Number(o.total) || 0));
  const shipping = Math.min(total, Math.max(0, Math.round(Number(o.shipping) || 0)));
  const card = Math.round(m.card);
  // уже сплачене карткою вдруге не беремо
  const want = Math.min(total - shipping, Math.max(0, total - card));
  const take = Math.min(want, left);
  return { want, total, card, shipping, take, rest: Math.max(0, total - take - card) };
}

/** Чим скінчилось повернення. Відповідь загубилась — гроші могли вже
 *  піти, і «спробуйте ще раз» віддало б їх удруге. */
export function refundSaidText(
  r: { ok: boolean; error: string; lost: boolean; gift?: RefundGift },
  done: string
): string {
  if (r.ok) return done;
  // банк відмовив — воркер відкриває код назад; закритий означає «не знаємо»
  return r.lost || r.gift?.state === 'blocked'
    ? (r.lost ? 'Відповідь не дійшла.' : r.error) +
        ' Перевірте в банку, чи повернення вже пройшло, перш ніж повторювати.'
    : 'Не вдалося: ' + r.error;
}

export const LOST_GIFT =
  'Відповідь не дійшла. Перевірте у «Промокоди → Сертифікати», чи гроші вже зрушили, перш ніж повторювати.';

/** Що стало із сертифікатом після повернення грошей за нього.
 *  Порожньо — повертали не за сертифікат. */
export function refundGiftText(g: RefundGift | undefined): string {
  if (!g) return '';
  const note = g.note.trim().replace(/\.$/, '');
  if (g.state === 'active') {
    return 'Сертифікат діє й далі: ним можна розраховуватись.' + (note ? ' ' + note + '.' : '');
  }
  return (
    'Сертифікат закрито: розрахуватись ним більше не можна.' +
    (/ще йде/i.test(note)
      ? ' Повернення ще йде — банк не сказав останнього слова. Якщо він відмовить, код відкриють ' +
        'у «Промокоди → Сертифікати».'
      : note
        ? ' ' + note + '.'
        : '')
  );
}

/** Промокод, який прочитався б як код сертифіката. Поле в кошику
 *  одне, і такий промокод не спрацював би ніколи. */
export function looksLikeGiftCode(code: string): boolean {
  return String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').startsWith('RG');
}

/** Код з поля пошуку — щоб знайти й набраний без рисок. */
export function searchCode(q: string): string {
  return giftNormalize(q).toLowerCase();
}

/** Сума з поля вводу: лише цілі гривні в межах того, що можна. */
export function askedSum(raw: unknown, max: number): number {
  const n = Math.round(giftMoney(raw));
  return n > 0 && n <= max ? n : 0;
}

/* ============================================================
   ВКЛАДКА «СЕРТИФІКАТИ»
   ============================================================ */

export type CertGroup = 'waiting' | 'active' | 'used' | 'blocked';

export const CERT_GROUPS: Record<CertGroup, { title: string; cls: string }> = {
  active: { title: 'Діє', cls: 'is-on' },
  waiting: { title: 'Не оплачено', cls: 'is-soon' },
  used: { title: 'Використано', cls: 'is-off' },
  blocked: { title: 'Заблоковано', cls: 'is-bad' }
};

/** Стан сертифіката словами менеджера. Відкладене під доплату ще
 *  може повернутись, тож «використано» — лише коли не лишилось
 *  нічого й нічого не тримають. */
export function certGroup(c: Pick<GiftCert, 'state' | 'left' | 'held'>): CertGroup {
  if (c.state !== 'active') return c.state;
  return c.left > 0 || c.held > 0 ? 'active' : 'used';
}

/** Пошук так, як питає покупець: код, імʼя, номер, контакт. */
export function findCerts(list: GiftCert[], search: string): GiftCert[] {
  const q = search.trim().toLowerCase();
  if (!q) return list;
  const code = searchCode(search);
  if (code) return list.filter((c) => c.code.toLowerCase() === code);
  return list.filter((c) =>
    [
      c.code, c.orderNum, c.toName,
      c.info.buyer.name, c.info.buyer.phone, c.info.buyer.email,
      c.info.receiver?.name, c.info.receiver?.phone, c.info.at,
      ...c.spends.map((s) => s.orderNum)
    ].some((x) => String(x || '').toLowerCase().includes(q))
  );
}

/** Свіжа відповідь на дію — у список. Історію списань відповідь
 *  не несе, тому беремо стару й міняємо в ній один рядок. */
export function patchCerts(list: GiftCert[], cert?: GiftCert, spend?: GiftSpend): GiftCert[] {
  if (!cert) return list;
  return list.map((c) =>
    c.orderNum !== cert.orderNum
      ? c
      : { ...cert, spends: c.spends.map((s) => (spend && s.orderNum === spend.orderNum ? spend : s)) }
  );
}

/* Замовлення пишеться за мить після оплати. Даємо йому час, щоб
   не кричати на те, що саме зараз записується. */
const LOST_AFTER = 10 * 60_000;

/** Списання, за якими замовлення вже мало б бути в базі. */
export function spendsToCheck(list: GiftCert[], now: Date): string[] {
  const out = new Set<string>();
  for (const c of list) {
    for (const s of c.spends) {
      const at = Date.parse(s.made || s.changed);
      if (s.state !== 'spent' || s.amount - s.returned <= 0) continue;
      if (Number.isFinite(at) && now.getTime() - at < LOST_AFTER) continue;
      out.add(s.orderNum);
    }
  }
  return [...out];
}

/** Гроші списано, а замовлення немає. missing — номери, про які
 *  база прямо відповіла «немає». */
export function lostSpends(
  list: GiftCert[],
  missing: ReadonlySet<string>
): { cert: GiftCert; spend: GiftSpend }[] {
  return list.flatMap((cert) =>
    cert.spends
      .filter((s) => s.state === 'spent' && s.amount - s.returned > 0 && missing.has(s.orderNum))
      .map((spend) => ({ cert, spend }))
  );
}

/** Чому список не прийшов — із порадою, що зробити. */
export function listTrouble(error: string): string {
  /* Старий воркер не знає gift-list і провалює запит у гілку
     замовлення: звідти «порожнє замовлення». */
  if (/порожнє замовлення|email отримувача|невідом/i.test(error)) {
    return 'Воркер ще не вміє сертифікатів — викладіть його командою npx wrangler deploy із теки worker.';
  }
  // решту воркер пояснює сам, зокрема чого бракує з ключем
  return error;
}
