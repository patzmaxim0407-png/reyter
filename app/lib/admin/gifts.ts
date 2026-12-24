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
import type { GiftMap, GiftMapCert, PaySum } from '../pay';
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

  const net = spend ? Math.max(0, Math.round(spend.off - spend.returned)) : 0;
  const confirmed = spend?.state === 'spent' ? net : 0;
  const held = spend?.state === 'held' ? net : 0;

  const at = Date.parse(String(o.date || ''));
  const old = Number.isFinite(at) && now.getTime() - at > MAP_DAYS * day;

  let state: GiftPayState;
  if (isGiftBuy(o) || (!said && !spend)) state = 'none';
  else if (!gifts) state = 'unknown';
  else if (!spend) state = old ? 'old' : 'missing';
  else if (!net || spend.state === 'back') state = 'back';
  else if (spend.state === 'held') state = 'held';
  else state = confirmed < claimed ? 'less' : 'ok';

  const due = total - Math.min(confirmed + held, goods);

  /* Без реєстру різницю не рахуємо: він міг закрити більше, ніж
     видно звідси, і повернення вийшло б навмання. */
  const known = state !== 'unknown' && state !== 'old';
  return {
    state,
    code: spend?.code || said?.code || '',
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
  invoiceState: string | undefined
): boolean {
  if (o.status !== 'new') return false;
  const paid = !!String(o.payInvoiceId || '') && invoiceState === 'success';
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

/** Хто прийде на пошту за посилкою. */
export function receiverOf(o: GiftOrder): { name: string; phone: string } {
  const cu = (o.customer || {}) as { name?: unknown; phone?: unknown };
  const own = { name: String(cu.name ?? ''), phone: String(cu.phone ?? '') };
  if (!forOther(o)) return own;
  const r = giftBuyOf(o)?.receiver;
  return { name: r?.name || own.name, phone: r?.phone || own.phone };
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
  /** Замовлення й реєстр називають різний номінал. */
  mismatch: string;
}

/** Куплений сертифікат: реєстр головний, замовлення — запасне. */
export function buyView(o: GiftOrder, gifts: GiftMap | null | undefined): BuyView | null {
  if (!isGiftBuy(o)) return null;
  const b = giftBuyOf(o);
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
    mismatch:
      cert && b && cert.nominal !== b.nominal
        ? 'у замовленні номінал ' + b.nominal.toLocaleString('uk-UA') +
          ' грн, а оплачують ' + cert.nominal.toLocaleString('uk-UA') + ' грн'
        : ''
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
