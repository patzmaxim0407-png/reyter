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
import { CARRIERS, addressLine, type Address } from '../address';
import { EMAIL_RE } from '../order';
import { parcelState } from './np';
import type { GiftCert, GiftRow, GiftSpend } from '../gift-api';
import type { GiftMap, GiftMapCert, GiftMapSpend, GiftShut, PaySum, RefundGift } from '../pay';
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
  /** Хто з менеджерів правив. Покупцеві правила бази цього поля
   *  вписати не дають, тож йому можна вірити. */
  editedBy?: string;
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
  /** Списання не видно, але й дані старші за замовлення. */
  | 'stale'
  /** Замовлення старше за те, що віддає реєстр. */
  | 'old'
  /** У замовленні вписано, а в реєстрі списання немає. */
  | 'missing'
  /** Гроші відкладено, доплата карткою ще не прийшла. */
  | 'held'
  /** Доплати не треба, а списання ще не було: замовлення записане,
   *  та браузер покупця до останнього кроку не дійшов. */
  | 'pending'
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
  /** Списання є, а в самому замовленні його не записано. */
  unwritten: boolean;
  /** Скільки не вистачає після часткового повернення, поки
   *  замовлення ще в роботі. */
  debt: number;
  /** Доплата, яку памʼятає реєстр, коли вона вже не та: склад змінили
   *  після списання. Саме її взяв би з покупця кабінет. null — усе
   *  сходиться або міняти вже пізно. */
  wrongDue: number | null;
  /** Номер замовлення, яким замінили це. */
  gone: string;
  /** Скасоване: платити за ним уже нічого не треба. */
  closed: boolean;
  /** Сертифікат закрито, і його гроші під питанням. */
  shut: GiftShut | null;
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

/** Рядок реєстру, який належить саме цьому замовленню. Сертифіката
 *  в самому замовленні може й не бути: списали руками, а запис у
 *  базу не ліг, — ховати такі гроші не можна. Не його вони лише
 *  тоді, коли номер мають кілька замовлень (давні трицифрові збігаються)
 *  або платили з іншого телефону. */
function spendOf(o: GiftOrder, gifts: GiftMap | null | undefined): GiftMapSpend | undefined {
  if (isGiftBuy(o)) return undefined;
  const num = String(o.num || '');
  const s = gifts?.spends[num];
  if (!s || giftPayOf(o)) return s;
  return gifts?.shared?.has(num) || alienSpend(o, gifts) || s.off <= s.returned || s.state === 'back' ? undefined : s;
}

/** Номер, на який замовлення замінили. Покупець почав оформлення
 *  спочатку, а старий запис дійшов до бази сам: грошей за ним немає
 *  й не буде. Сертифіката в ньому самому може вже не бути, тож питаємо
 *  лише за номером. Списали руками вже після заміни — воно чинне. */
export function goneOf(o: GiftOrder, gifts: GiftMap | null | undefined): string {
  if (isGiftBuy(o)) return '';
  const s = gifts?.spends[String(o.num || '')];
  return s?.gone && s.state === 'back' ? s.gone : '';
}

export const goneText = (num: string) => 'Замінено на №' + num + ' — не відправляйте';

/** Чому замінене замовлення не можна вести далі. Порожньо — можна:
 *  назад і в «Скасовано» дорога відкрита. */
export function goneLock(o: GiftOrder, gifts: GiftMap | null | undefined, next: string): string {
  const num = goneOf(o, gifts);
  if (!num || next === 'cancelled' || next === 'new') return '';
  // уже поїхало — закрити можна, інакше воно висіло б довіку
  if (next === 'done' && o.status === 'shipped') return '';
  return 'Покупець оформив це замовлення ще раз — під №' + num + '. Відправляйте те, а це скасуйте або видаліть';
}

/** Чи торкається замовлення сертифікатів узагалі. Решту реєстр не
 *  цікавить, і питати його про них нічого. */
export function usesGift(o: GiftOrder, gifts?: GiftMap | null): boolean {
  return isGiftBuy(o) || !!giftPayOf(o) || !!spendOf(o, gifts);
}

/** Сума замовлення для реєстру: цілі гривні, доставка — її частина.
 *  Одна на посилання, списання й зміну доплати. */
export function billOf(o: Pick<GiftOrder, 'total' | 'shipping'>): { total: number; shipping: number } {
  const total = Math.max(0, Math.round(Number(o.total) || 0));
  return { total, shipping: Math.min(total, Math.max(0, Math.round(Number(o.shipping) || 0))) };
}

/** Гроші замовлення. gifts: null — реєстр мовчить. */
export function orderMoney(
  o: GiftOrder,
  gifts: GiftMap | null | undefined,
  pay?: PaySum | null,
  now: Date = new Date()
): OrderMoney {
  const { total, shipping } = billOf(o);
  const card = pay ? Math.max(0, pay.paid - pay.refunded) : 0;
  const said = giftPayOf(o);
  const spend = spendOf(o, gifts);

  /* Сертифікат покриває лише товари: гривні понад їхню ціну не
     гасять доставки, а мають вернутись на баланс. Тим самим
     обрізаємо й вписане: замовлення здешевшало, зайве повернули —
     і картка не має шукати гривень, яких більше не треба. */
  const goods = total - shipping;
  const claimed = Math.min(said?.off ?? 0, goods);

  // під номером кілька замовлень — чиє списання, вирішує людина
  const alien = !!spend && (!!gifts?.shared?.has(String(o.num || '')) || !!alienSpend(o, gifts));

  const net = spend ? Math.max(0, Math.round(spend.off - spend.returned)) : 0;
  const confirmed = !alien && spend?.state === 'spent' ? net : 0;
  const held = !alien && spend?.state === 'held' ? net : 0;

  const at = Date.parse(String(o.date || ''));
  const old = Number.isFinite(at) && now.getTime() - at > MAP_DAYS * day;
  const behind = !!gifts && (!!gifts.stale || (!!gifts.at && at > gifts.at));
  const returned = spend ? Math.max(0, Math.round(spend.returned)) : 0;

  let state: GiftPayState;
  if (isGiftBuy(o) || (!said && !spend)) state = 'none';
  else if (!gifts) state = 'unknown';
  else if (!spend) state = old ? 'old' : behind ? 'stale' : 'missing';
  else if (alien) state = 'alien';
  else if (!net || spend.state === 'back') state = 'back';
  else if (spend.state === 'held') state = spend.due > 0 ? 'held' : 'pending';
  // повернене менеджером — не нестача: ці гроші справді списували
  else state = confirmed + returned < claimed ? 'less' : 'ok';

  /* Карткою прийшла вся сума — сертифікат, з якого нічого не взято,
     на оплату вже не впливає. Далі це звичайне оплачене замовлення. */
  if ((state === 'back' || state === 'missing') && total > 0 && card >= total) state = 'none';

  /* Виконане: повернена частина — подарунок покупцеві, а не його
     борг. Борг є лише там, де на нього виставили рахунок. */
  const raw = total - Math.min(confirmed + held, goods);
  const given =
    state === 'ok' && o.status === 'done'
      ? Math.min(returned, Math.max(0, claimed - confirmed), Math.max(0, raw - (spend?.due ?? 0)))
      : 0;
  const due = raw - given;

  /* У роботі повернена частина — справжній борг: на неї ще не
     виставили рахунку, і саме воно підтвердитись не має. */
  const asked = Math.max(spend?.due ?? 0, card);
  const open = o.status !== 'done' && o.status !== 'cancelled';
  const debt = state === 'ok' && returned > 0 && open && due > asked + 1 ? due - asked : 0;

  // карткою вже є гроші — реєстр доплати не міняє, різницю веде картка
  const wrongDue = open && confirmed > 0 && !card && spend && spend.due !== raw ? spend.due : null;

  /* Без реєстру різницю не рахуємо: він міг закрити більше, ніж
     видно звідси, і повернення вийшло б навмання. Так само, коли
     невідомо, чиє це замовлення. */
  const known = !['unknown', 'stale', 'old', 'alien'].includes(state);
  return {
    state,
    // код із чужого списання цьому замовленню не показуємо
    code: state === 'none' ? '' : (alien ? '' : spend?.code) || said?.code || '',
    claimed,
    confirmed,
    held,
    returned,
    due,
    card,
    extra: known ? Math.max(0, card - due) : 0,
    over: Math.max(0, confirmed - goods),
    covered: state === 'ok' && due === 0,
    unwritten: !said && !!spend && state !== 'none',
    debt,
    wrongDue,
    gone: goneOf(o, gifts),
    closed: o.status === 'cancelled',
    shut: (net && spend?.shut) || null
  };
}

/** Що має прийти через касу за цим замовленням. Де реєстр не дав
 *  відповіді, лишається вписане в замовленні. */
export function cashOf(o: GiftOrder, gifts?: GiftMap | null): number {
  const m = orderMoney(o, gifts);
  // за покупку платять під новим номером
  if (m.gone) return m.card;
  return ['unknown', 'stale', 'old'].includes(m.state) ? dueOf(o) : m.due;
}

/** Чи можна підтвердити замовлення без людини. Звичайне — щойно
 *  пройшов рахунок. Із сертифікатом цього мало: спершу списання
 *  має підтвердити реєстр. */
export function readyToConfirm(
  o: GiftOrder,
  gifts: GiftMap | null | undefined,
  invoiceState: string | undefined,
  twins?: ReadonlySet<string>,
  /** Скільки банк знає за ЦИМ номером. Рахунку з замовлення тут не
   *  досить: у чуже замовлення вписали б номер жертви й рахунок від
   *  власної дешевої купівлі. */
  pay?: PaySum | null
): boolean {
  if (o.status !== 'new') return false;
  const paid = !!String(o.payInvoiceId || '') && invoiceState === 'success';
  /* Чи це справді те замовлення, за яке платили, має вирішити
     людина. */
  if (giftAlarms(o, gifts, twins).length) return false;
  /* Купівлю звіряємо з реєстром: без нього оплаченим здалось би й
     замовлення, вписане в базу під чужим номером. */
  // дані старі: списане могли тим часом повернути
  if (gifts?.stale && usesGift(o, gifts)) return false;
  if (isGiftBuy(o)) return gifts?.certs[String(o.num || '')]?.state === 'active';
  const m = orderMoney(o, gifts, pay);
  const inBank = (sum: number) => !!pay && pay.paid - pay.refunded >= sum - 1;
  if (m.state === 'none') {
    return usesGift(o) || LONG_NUM.test(String(o.num || '')) ? inBank(Math.round(Number(o.total) || 0)) : paid;
  }
  if (m.state !== 'ok') return false;
  if (m.covered) return true;
  /* Рахунок міг бути виставлений на меншу суму, ніж стоїть у
     замовленні: тоді «оплачено» ще не означає «оплачено все». */
  return inBank(m.due);
}

/** Мітка оплати, коли сертифікат каже більше за рахунок у банку.
 *  null — показуємо стан рахунку, як у звичайного замовлення. */
export function giftBadge(m: OrderMoney): { text: string; tone: 0 | 1 | 2 } | null {
  if (m.gone) return null; // про це каже тривога
  switch (m.state) {
    case 'ok':
      if (m.debt) return { text: 'Бракує ' + uah(m.debt), tone: 2 };
      return m.covered ? { text: 'Сплачено сертифікатом', tone: 0 } : null;
    case 'missing':
    case 'less':
    case 'alien':
      return { text: 'Сертифікат не підтверджено', tone: 2 };
    case 'back':
      if (m.closed) {
        if (m.card) return { text: 'Карткою ще ' + uah(m.card), tone: 1 };
        return m.returned ? { text: 'Повернуто на сертифікат', tone: 0 } : null;
      }
      return m.card ? { text: 'Бракує ' + uah(m.due - m.card), tone: 2 } : { text: 'Сертифікат не списано', tone: 1 };
    case 'pending':
      return { text: 'Сертифікат ще не списано', tone: 1 };
    case 'stale':
    case 'unknown':
      return { text: 'Сертифікат не звірено', tone: 1 };
    default:
      return null;
  }
}

/** Пояснення під сумою в картці. */
export function giftNote(m: OrderMoney): { text: string; bad: boolean } | null {
  if (m.gone) return null;
  const n = (v: number) => v.toLocaleString('uk-UA') + ' грн';
  if (m.unwritten) {
    return {
      text:
        'Із сертифіката ' + m.code + (m.held ? ' відкладено ' + n(m.held) : ' списано ' + n(m.confirmed)) +
        ', а в замовленні цього не записано. Натисніть «Дописати сертифікат», щоб покупець бачив те саме.' +
        (m.debt ? ' Бракує ' + n(m.debt) + '.' : ''),
      bad: true
    };
  }
  switch (m.state) {
    case 'unknown':
      return {
        text:
          'Дані сертифіката недоступні: реєстр не відповів. У замовленні вписано ' +
          n(m.claimed) + ', але це ще не доказ оплати.',
        bad: true
      };
    case 'stale':
      return {
        text:
          'Дані сертифіката застаріли: реєстр ще не відповів після цього замовлення. Вписано ' +
          n(m.claimed) + ' — чи списано їх, поки не видно. Зачекайте хвилину, перш ніж відправляти.',
        bad: false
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
          '. Бракує ' + n(m.claimed - m.confirmed - m.returned) + '.',
        bad: true
      };
    case 'held':
      return { text: n(m.held) + ' відкладено на сертифікаті й спишеться, щойно пройде доплата.', bad: false };
    case 'pending':
      return {
        text:
          n(m.held) + ' відкладено на сертифікаті, але ще не списано: покупець закрив сторінку раніше, ніж ' +
          'вона закінчила. Буває, що спишеться саме за кілька секунд; ні — натисніть «Списати».',
        bad: false
      };
    case 'ok':
      if (m.debt) {
        return {
          text:
            'Із списаного ' + n(m.returned) + ' повернуто на сертифікат, тож ' + n(m.debt) +
            ' за товар ще ніхто не заплатив. Надішліть посилання на оплату.',
          bad: true
        };
      }
      return m.returned
        ? { text: 'Із списаного ' + n(m.returned) + ' повернуто на сертифікат.', bad: false }
        : null;
    case 'back':
      return {
        text:
          (m.returned
            ? n(m.returned) + ' повернуто на сертифікат'
            : 'Із сертифіката нічого не списано: ' + (m.card || m.closed ? '' : 'доплата не надійшла, і ') + 'гроші знову на ньому') +
          (m.closed
            ? m.card ? '. ' + n(m.card) + ' карткою ще в магазині — поверніть їх кнопкою «Повернути кошти».' : '.'
            : m.card
              ? '. Карткою сплачено ' + n(m.card) + ', бракує ' + n(m.due - m.card) + '.'
              : '. До сплати — вся сума замовлення.'),
        bad: !m.closed || m.card > 0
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

/** Доставка, яку отримувач заплатить у відділенні, або ''. Сайт
 *  пише її, коли ціну показав, а в рахунок не взяв; true — ціни не
 *  знав. Число з браузера, тож лише для ока: у суми воно не йде. */
export function laterShip(o: GiftOrder): string {
  const raw = ((o.customer || {}) as { shipLater?: unknown }).shipLater;
  const sum = giftMoney(raw);
  if (giftMoney(o.shipping) || !(sum || raw === true)) return '';
  return (sum ? '≈' + uah(sum) : 'за тарифом перевізника') + ', у суму не входить — платить отримувач';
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

/** Що в посилці — рядок для накладної. Отримувач бачить його в
 *  застосунку пошти ще дорогою, тому подарунка іншій людині він не
 *  виказує. */
export function parcelText(o: GiftOrder, usual: string): string {
  if (forOther(o)) return 'Друкована продукція';
  return isGiftBuy(o) ? 'Подарунковий сертифікат' : usual || 'Чоловіча білизна';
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
  /* Менеджер правив замовлення: людей і адресу він міг виправити
     свідомо. Номінал, імʼя на сертифікаті й контакт — однаково з
     реєстру: форма їх не змінює. */
  const hand = !!o.editedBy;
  const receiver = hand ? giftBuyOf(o)?.receiver : owner.receiver;
  const line = !hand && cert.kind === 'print' ? addressGap(o, gifts)?.there : undefined;
  return {
    ...o,
    ...(!hand && cert.email !== undefined ? { email: cert.email } : {}),
    customer: {
      ...cu,
      ...(line ? readAddress(line) : {}),
      ...(hand
        ? {}
        : {
            name: owner.buyer.name,
            phone: owner.buyer.phone,
            ...(cert.email !== undefined ? { email: cert.email } : {}),
            ...(cert.comment !== undefined ? { comment: cert.comment } : {})
          }),
      giftBuy: {
        nominal: cert.nominal,
        fee: giftBuyOf(o)?.fee ?? 0,
        kind: cert.kind,
        toName: cert.toName,
        who: owner.who,
        ...(cert.kind === 'online' ? { via: owner.via, at: owner.at } : {}),
        ...(cert.kind === 'print' && receiver ? { receiver } : {})
      }
    }
  };
}

const flatLine = (v: string) => v.replace(/\s+/g, ' ').trim().toLowerCase();
/* Довшу адресу реєстр обрізає. */
const LINE_MAX = 200;

/** Адреса в замовленні не та, що в реєстрі. null — та сама, або
 *  звірити нема з чим. */
export function addressGap(
  o: GiftOrder,
  gifts: GiftMap | null | undefined
): { here: string; there: string } | null {
  const cert = isGiftBuy(o) ? gifts?.certs[String(o.num || '')] : undefined;
  if (cert?.kind !== 'print' || !cert.delivery) return null;
  const here = addressLine(o.customer as Address);
  const there = cert.delivery.trim();
  // спершу пробіли, потім межа — у тому ж порядку, що й воркер
  const same = flatLine(flatLine(here).slice(0, LINE_MAX)) === flatLine(there);
  return same ? null : { here, there };
}

/** Рядок реєстру — назад у поля накладної. Посилань довідника в ньому
 *  немає, і старі сюди не годяться: вони ведуть на іншу адресу. */
export function readAddress(line: string): Address {
  const empty: Address = { carrier: '', carrierId: '', city: '', cityRef: '', branch: '', branchRef: '', intl: null };
  const parts = line.split(',').map((x) => x.trim());
  const carrier = CARRIERS.find((c) => c.title === parts[0] || c.titleEn === parts[0]);
  const title = carrier ? parts.shift()! : '';
  const at = parts.findIndex((x) => /^(відділення|поштомат|пункт|branch|parcel locker|post office)/i.test(x));
  // відділення не впізнали — усе лишаємо видимим, а не губимо
  if (at < 1) return { ...empty, carrier: title, carrierId: carrier?.id ?? '', city: parts.join(', ') };
  return {
    ...empty,
    carrier: title,
    carrierId: carrier?.id ?? '',
    city: parts.slice(0, at).join(', '),
    branch: parts.slice(at).join(', ')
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
  // далі — те, що менеджер міг виправити сам
  if (o.editedBy) return out;
  const gap = addressGap(o, gifts);
  if (gap) say('адреса', gap.here, gap.there);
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
  /** Замінене: справжнє замовлення — під цим номером. */
  gone?: string;
  /** Сертифікат закрито. Чиї це гроші, відомо, тож скасувати й
   *  повернути їх на сертифікат така тривога не заважає. */
  shut?: boolean;
}

/** Сертифікат, яким платили, закрито, а товар ще в магазині. Відправленому
 *  це вже не допоможе, а повернутому на сертифікат — ні до чого. */
function shutAlarm(o: GiftOrder, gifts: GiftMap | null | undefined): GiftAlarm | null {
  if (!['new', 'confirmed', 'packing'].includes(String(o.status || 'new'))) return null;
  const s = spendOf(o, gifts);
  if (!s?.shut || s.state === 'back' || s.off <= s.returned) return null;
  const { by, left, used, going, note } = s.shut;
  if (by === 'hand') {
    return {
      mark: 'Сертифікат заблоковано',
      text:
        'Сертифікат ' + s.code + ', яким платили, заблоковано' + (note ? ': ' + note.replace(/[.\s]+$/, '') : '') +
        '. Перевірте, чи це замовлення його власника, перш ніж відправляти.',
      shut: true
    };
  }
  return {
    mark: going ? 'Гроші за сертифікат повертаються' : 'Гроші за сертифікат повернуто',
    text:
      'Гроші за сертифікат ' + s.code + ', яким платили, ' + (going ? 'саме повертаються' : 'повернуто') +
      ' покупцеві: ним узято товару на ' + uah(used) + ', а в магазині ' + (going ? 'лишиться ' : 'лишилось ') + uah(left) +
      '. Не відправляйте, поки не зʼясуєте.',
    shut: true
  };
}

/* Такі номери дають лише там, де замішаний сертифікат. */
const LONG_NUM = /^G-\d|^R-\d{6}-\d{5}$/;

/** Номери, які в базі стоять більше ніж раз. Лише там, де замішані
 *  гроші сертифіката: G-… і R- із пʼятьма цифрами. Давні
 *  трицифрові номери звичайних замовлень збігаються й чесно. */
export function twinNums(orders: GiftOrder[], gifts?: GiftMap | null): Set<string> {
  const seen = new Set<string>();
  const out = new Set<string>();
  for (const o of orders) {
    const num = String(o.num || '');
    const ours = LONG_NUM.test(num) || !!gifts?.spends[num];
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
  const gone = goneOf(o, gifts);
  if (gone) {
    out.push({
      mark: goneText(gone),
      text:
        goneText(gone) + '. Покупець оформив покупку наново й платить за новим номером. ' +
        'Це замовлення скасуйте або видаліть.',
      gone
    });
  }
  // давньому замовленню сусід із його трицифровим номером не вада
  if (twins?.has(String(o.num || '')) && (usesGift(o) || LONG_NUM.test(String(o.num)))) {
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
  const tail = giftPayOf(o) && !gone ? alienSpend(o, gifts) : '';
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
  const shut = shutAlarm(o, gifts);
  if (shut) out.push(shut);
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
  /** Скільки з номіналу вже витрачено. */
  used: number;
  /** За які замовлення ним уже платили. */
  spent: string[];
  /** Що відкладено під неоплачені замовлення. */
  held: { num: string; sum: number }[];
  note: string;
  /** Кому й куди — зі слів реєстру, а не самого замовлення. */
  verified: boolean;
  /** Пошта покупця — з реєстру. */
  mailKnown: boolean;
  /** Адреса розійшлась із реєстром. edited — її правив менеджер. */
  gap: { here: string; there: string; edited: boolean } | null;
}

const heldSum = (held: { sum: number }[]) => held.reduce((n, x) => n + x.sum, 0);

/** Чому відкладене спершу звільняють. Закритий код броні не гасить: рахунок
 *  на доплату живий, і щойно його оплатять, гроші спишуться. */
function heldText(held: { num: string; sum: number }[], where: (one: boolean) => string): string {
  if (!held.length) return '';
  const one = held.length === 1;
  return (
    uah(heldSum(held)) + ' відкладено під ' + (one ? 'неоплачене замовлення ' : 'неоплачені замовлення ') +
    held.map((x) => '№' + x.num + (one ? '' : ' (' + uah(x.sum) + ')')).join(', ') +
    '. Спершу натисніть ' + where(one) +
    ': щойно доплата прийде, ці гроші спишуться й із закритого сертифіката.'
  );
}

/** Вікно «Заблокувати» у вкладці. */
export function blockText(c: Pick<GiftCert, 'left' | 'nominal' | 'spends'>): string {
  const held = c.spends
    .filter((s) => s.state === 'held' && s.amount > s.returned)
    .map((s) => ({ num: s.orderNum, sum: s.amount - s.returned }));
  return (
    'На ньому ' + uah(c.left) + ' із ' + c.nominal.toLocaleString('uk-UA') +
    '. Розрахуватись ним не вийде, поки не розблокуєте. Гроші покупцеві це не повертає.' +
    (held.length ? '\n\nУВАГА: ще ' + heldText(held, (one) => '«Звільнити» ' + (one ? 'біля нього' : 'біля кожного') + ' тут-таки, у картці сертифіката') : '')
  );
}

/** Куплений сертифікат: реєстр головний, замовлення — запасне. */
export function buyView(o: GiftOrder, gifts: GiftMap | null | undefined): BuyView | null {
  if (!isGiftBuy(o)) return null;
  const b = giftBuyOf(trustedOrder(o, gifts));
  const cert: GiftMapCert | undefined = gifts?.certs[String(o.num || '')];
  if (!b && !cert) return null;

  const nominal = cert?.nominal || b?.nominal || 0;
  const gap = addressGap(o, gifts);
  const taken = cert?.code
    ? Object.entries(gifts?.spends ?? {}).filter(([, s]) => s.code === cert.code && s.state !== 'back' && s.off > s.returned)
    : [];
  const held = taken.filter(([, s]) => s.state === 'held').map(([num, s]) => ({ num, sum: s.off - s.returned }));
  return {
    nominal,
    fee: b?.fee ?? 0,
    kind: cert?.kind ?? b?.kind ?? 'print',
    toName: cert?.toName || b?.toName || '',
    who: b?.who ?? 'self',
    ...(b?.via ? { via: b.via } : {}),
    ...(b?.at ? { at: b.at } : {}),
    ...(b?.receiver ? { receiver: b.receiver } : {}),
    // адреса не та — друкувати рано: конверт поїхав би не туди
    code: cert?.state === 'active' && (!gap || o.editedBy) ? cert.code : '',
    state: cert?.state ?? 'unknown',
    left: cert?.left ?? 0,
    used: cert && cert.state !== 'waiting' ? Math.max(0, nominal - cert.left - heldSum(held)) : 0,
    spent: taken.filter(([, s]) => s.state === 'spent').map(([num]) => num),
    held,
    note: cert?.note ?? '',
    verified: !!cert?.owner,
    mailKnown: cert?.email !== undefined && !o.editedBy,
    gap: gap ? { ...gap, edited: !!o.editedBy } : null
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

/** Чому код купівлі не діє. Порожньо — діє або реєстр мовчить. */
type BuyTrouble = '' | 'waiting' | 'hand' | 'going' | 'part' | 'money';

function buyTrouble(b: BuyView | null): BuyTrouble {
  if (b?.state === 'waiting') return 'waiting';
  if (b?.state !== 'blocked') return '';
  // примітки пише реєстр (worker/gifts.js); чи збігаються слова, звіряє gift-admin-check
  if (/^Повернення ще йде/.test(b.note)) return 'going';
  if (/^Кошти за сертифікат повернуто частково/.test(b.note)) return 'part';
  return /^Кошти за сертифікат повернуто/.test(b.note) ? 'money' : 'hand';
}

const BUY_HINT: Record<Exclude<BuyTrouble, ''>, string> = {
  waiting: 'чекає оплати — нічого не надсилайте',
  hand: 'сертифікат заблоковано — нічого не надсилайте',
  going: 'гроші повертаються — нічого не надсилайте',
  part: 'гроші повернуто частково, код закрито — нічого не надсилайте',
  money: 'гроші повернуто — скасуйте замовлення'
};

/** Підказка черги замість «надішліть» і «надрукувати». Порожньо — код
 *  діє, реєстр мовчить або це не купівля. */
export function buyHint(o: GiftOrder, gifts: GiftMap | null | undefined): string {
  const why = buyTrouble(buyView(o, gifts));
  return why && BUY_HINT[why];
}

/** Чи можна вести купівлю далі головною кнопкою. Неоплачену — лише
 *  підтвердити, і то після питання. */
export function buyStuck(o: GiftOrder, gifts: GiftMap | null | undefined): boolean {
  const why = buyTrouble(buyView(o, gifts));
  return !!why && !(why === 'waiting' && (o.status || 'new') === 'new');
}

/** Чи обіцяє цей перехід покупцеві сертифікат: підтверджене він бачить
 *  як «готуємо», відправлене — як надіслане. Друкований, що вже поїхав,
 *  закривають без питань. */
export function buyAsks(o: GiftOrder, next: string): '' | 'confirm' | 'send' {
  const st = o.status || 'new';
  if (!isGiftBuy(o) || st === next) return '';
  if (next === 'shipped' || next === 'done') return st === 'shipped' && !noParcel(o) ? '' : 'send';
  // накладну вже створено — статус лише наздоганяє її
  return st === 'new' && (next === 'confirmed' || (next === 'packing' && !String((o as { ttn?: string }).ttn || '').trim())) ? 'confirm' : '';
}

const BUY_SAYS: Record<Exclude<BuyTrouble, ''>, string> = {
  waiting: 'Сертифікат ще не оплачено.',
  hand: 'Сертифікат заблоковано: код не діє.',
  going: 'Сертифікат закрито: гроші за нього повертаються, код не діє.',
  part: 'Сертифікат закрито: гроші за нього повернуто частково, код не діє.',
  money: 'Сертифікат закрито: гроші за нього повернуто, код не діє.'
};

/** Застереження там, де сертифікат от-от відправлять. Порожньо — код
 *  діє, реєстр мовчить або це не купівля. */
export function buyWarning(o: GiftOrder, gifts: GiftMap | null | undefined): string {
  const why = buyTrouble(buyView(o, gifts));
  return why && BUY_SAYS[why] + ' Надсилати покупцеві нічого.';
}

/** Питання перед таким переходом. null — питати нема про що. */
export function buyQuestion(
  o: GiftOrder,
  gifts: GiftMap | null | undefined,
  next: string
): { title: string; text: string; okText: string; cancelText: string; danger: boolean } | null {
  const asks = buyAsks(o, next);
  const b = asks ? buyView(o, gifts) : null;
  if (!asks || b?.state === 'active') return null;
  const why = buyTrouble(b);
  // мовчання реєстру підтвердити не заважає — як і досі
  if (asks === 'confirm' && !why) return null;
  const num = 'Замовлення №' + (o.num || '') + '. ';
  const shut = why && why !== 'waiting' ? BUY_SAYS[why] : '';
  if (asks === 'confirm') {
    return {
      title: shut ? 'Сертифікат закрито' : 'Сертифікат ще не оплачено',
      text: num + (shut
        ? shut + ' Покупець побачить «Готуємо сертифікат».'
        : BUY_SAYS.waiting + ' Після оплати замовлення підтвердиться саме.'),
      okText: 'Усе одно підтвердити',
      cancelText: 'Не підтверджувати',
      danger: !!shut
    };
  }
  return {
    title: shut ? 'Сертифікат закрито' : 'Код ще не діє',
    text:
      num +
      (buyWarning(o, gifts) || 'Реєстр сертифікатів не відповів: чи діє код, невідомо. Надсилати покупцеві нічого.') +
      '\n\nПозначити замовлення ' + (next === 'done' ? 'виконаним' : 'відправленим') + ' однаково?',
    okText: 'Позначити ' + (next === 'done' ? 'виконаним' : 'відправленим'),
    cancelText: 'Скасувати',
    danger: true
  };
}

/** Чому за купівлю вже не взяти оплати. */
export function shutBuyText(o: GiftOrder, gifts: GiftMap | null | undefined): string {
  return buyTrouble(buyView(o, gifts)) === 'hand'
    ? 'Сертифікат заблоковано — оплатити його не можна. Причина — у «Промокоди → Сертифікати»'
    : 'Гроші повернуто, код закрито. Потрібен сертифікат — хай покупець оформить новий';
}

const BULK_WHY: Record<Exclude<BuyTrouble, ''>, string> = {
  waiting: 'не оплачено',
  hand: 'заблоковано',
  going: 'гроші повертаються',
  part: 'гроші повернуто частково',
  money: 'гроші повернуто'
};

/** Те саме гуртом: одне вікно, кожне замовлення — зі своєю причиною. */
export function bulkBuyQuestion(
  rows: { o: GiftOrder; map: GiftMap | null | undefined }[],
  next: string
): { title: string; text: string; okText: string; cancelText: string; danger: boolean } | null {
  const bad = rows.filter((x) => buyQuestion(x.o, x.map, next));
  if (!bad.length) return null;
  const confirm = buyAsks(bad[0].o, next) === 'confirm';
  const list = bad
    .map(({ o, map }) => {
      const why = buyTrouble(buyView(o, map));
      const name = String((trustedOrder(o, map).customer as { name?: string } | undefined)?.name || 'без імені');
      return '№' + (o.num || '') + ' — ' + name + ': ' + (why ? BULK_WHY[why] : 'реєстр не відповів');
    })
    .join('\n');
  const mark = next === 'done' ? 'виконаними' : 'відправленими';
  return confirm
    ? {
        title: 'Сертифікати не діють',
        text: list + '\n\nНеоплачені після оплати підтвердяться самі.',
        okText: 'Усе одно підтвердити',
        cancelText: 'Не підтверджувати',
        danger: false
      }
    : {
        title: 'Коди не діють',
        text: 'Надсилати покупцям нічого:\n' + list + '\n\nПозначити й ці замовлення ' + mark + '?',
        okText: 'Позначити ' + mark,
        cancelText: 'Скасувати',
        danger: true
      };
}

/** Скасовують або видаляють замовлення, сплачене сертифікатом.
 *  null — повертати нічого. */
export function backQuestion(o: GiftOrder, m: OrderMoney): { title: string; text: string; amount: number } | null {
  if (!m.confirmed) return null;
  return {
    amount: m.confirmed,
    title: 'Повернути ' + uah(m.confirmed) + ' на сертифікат ' + m.code + '?',
    text:
      'За замовлення №' + (o.num || '') + ' із сертифіката списано ' + uah(m.confirmed) +
      '. ' +
      (!m.shut
        ? 'Після повернення ними знову можна буде розрахуватись.'
        : m.shut.by === 'hand'
          ? 'Сертифікат заблоковано: розрахуватись ними не вийде, поки не розблокуєте.'
          : 'Гроші за цей сертифікат віддали покупцеві, тож розрахуватись ними вже не вийде.') +
      (m.card ? '\n\nОплачене карткою (' + uah(m.card) + ') повертається окремо — кнопкою «Повернути кошти».' : '')
  };
}

/** Номер мають кілька замовлень, і в цьому сертифіката не вписано.
 *  Чиї гроші списано, самі не вирішуємо — кажемо. */
export function strayText(o: GiftOrder, gifts: GiftMap | null | undefined): string {
  if (usesGift(o, gifts)) return '';
  const s = gifts?.spends[String(o.num || '')];
  const net = s && s.state !== 'back' ? s.off - s.returned : 0;
  const phone = digits9(((o.customer || {}) as { phone?: unknown }).phone);
  if (!s || net <= 0 || (s.tail && !phone.endsWith(s.tail))) return '';
  return (
    'Реєстр знає за цим номером списання ' + uah(net) + ' із сертифіката ' + s.code +
    ', але цей номер має ще одне замовлення, тож за оплату тут не рахуємо. Знайдіть обидва пошуком за номером.'
  );
}

/** Відповідь про один номер — у загальну мапу. */
export function mergeRow(map: GiftMap | null | undefined, num: string, row: GiftRow): GiftMap {
  const certs = { ...map?.certs };
  const spends = { ...map?.spends };
  delete certs[num];
  delete spends[num];
  const { cert: c, spend: s } = row;
  if (c) {
    const { info } = c;
    certs[num] = {
      code: c.code, nominal: c.nominal, left: c.left, state: c.state, kind: c.kind, toName: c.toName, note: c.note,
      owner: {
        who: info.who, ...(info.via ? { via: info.via } : {}), at: info.at ?? '',
        buyer: { name: info.buyer.name, phone: info.buyer.phone },
        ...(info.receiver ? { receiver: info.receiver } : {})
      },
      delivery: info.delivery, email: info.buyer.email, comment: info.comment, paid: Date.parse(c.paid) || 0,
      ...(c.mail !== undefined ? { mail: c.mail } : {}),
      ...(c.given !== undefined ? { given: c.given } : {}),
      ...(c.kept !== undefined ? { kept: c.kept } : {})
    };
  }
  if (s) {
    spends[num] = {
      code: s.code ?? map?.spends[num]?.code ?? '', off: s.amount, returned: s.returned, due: s.due,
      state: s.state, tail: s.tail ?? map?.spends[num]?.tail ?? '', ...(s.gone ? { gone: s.gone } : {}),
      ...(s.shut ? { shut: s.shut } : {})
    };
  }
  return { ...map, certs, spends };
}

/** Одне замовлення перед гуртовим скасуванням. */
export interface CancelRow {
  num: string;
  /** Списано з сертифіката. */
  spent: number;
  /** Відкладено: звільниться саме. */
  held: number;
  /** Оплачена купівля сертифіката. */
  bought: boolean;
  /** Реєстр не відповів. */
  silent: boolean;
  /** Чиї це гроші, невідомо. */
  doubt: boolean;
  /** Доплата карткою, яка вже в магазині: сама не повернеться. */
  card: number;
}

export function cancelRow(
  o: GiftOrder,
  /** Щойно з реєстру; null — не відповів. */
  fresh: GiftMap | null,
  doubt: boolean,
  paid = false,
  card = 0
): CancelRow {
  const m = orderMoney(o, fresh);
  return {
    num: String(o.num || ''),
    spent: doubt ? 0 : m.confirmed,
    held: doubt ? 0 : m.held,
    bought: isGiftBuy(o) && (paid || buyView(o, fresh)?.state === 'active'),
    silent: !fresh,
    doubt,
    card: isGiftBuy(o) ? 0 : card
  };
}

/** Один підсумок на все гуртове скасування. null — сертифікатів
 *  воно не зачіпає, і питати нічого. */
export function cancelSummary(
  rows: CancelRow[]
): { title: string; text: string; okText: string; altText?: string; sum: number } | null {
  const spent = rows.filter((r) => r.spent > 0);
  const sum = spent.reduce((n, r) => n + r.spent, 0);
  const nums = (list: CancelRow[]) => list.map((r) => '№' + r.num).join(', ');
  const some = (key: 'silent' | 'doubt' | 'bought') => rows.filter((r) => r[key]);
  const held = rows.filter((r) => r.held > 0);
  const card = rows.filter((r) => r.card > 0);
  const silent = some('silent');
  const doubt = some('doubt').filter((r) => !r.silent);
  const bought = some('bought').filter((r) => !r.doubt && !r.silent);
  const text = [
    spent.length && 'Списано із сертифікатів:\n' + spent.map((r) => '№' + r.num + ' — ' + uah(r.spent)).join('\n'),
    held.length &&
      'Відкладене звільниться саме, рахунки погаснуть:\n' + held.map((r) => '№' + r.num + ' — ' + uah(r.held)).join('\n'),
    card.length &&
      'Карткою вже сплачено: ' + card.map((r) => '№' + r.num + ' — ' + uah(r.card)).join(', ') +
        '; повертають у картці замовлення.',
    silent.length &&
      'Реєстр не відповів про ' + nums(silent) + ': чи списано за ними гроші — невідомо. Після скасування ' +
        'подивіться їхні картки.',
    doubt.length && 'Під питанням, чиї це гроші: ' + nums(doubt) + '. Самі їх не повертаємо — подивіться кожне окремо.',
    bought.length &&
      'Оплачені купівлі: ' + nums(bought) + '. Коди діятимуть, поки гроші не повернуто, — зробіть це в картці кожної.'
  ].filter(Boolean);
  if (!text.length) return null;
  return {
    sum,
    // на телефоні заголовок в один рядок: довший обрізало б
    title: sum ? 'Повернути ' + uah(sum) + '?' : 'Скасувати ці замовлення?',
    text: text.join('\n\n'),
    okText: sum ? 'Скасувати й повернути ' + uah(sum) : 'Скасувати замовлення',
    ...(sum ? { altText: 'Скасувати, гроші лишити' } : {})
  };
}

/** Попередження перед поверненням грошей за купівлю. */
export function refundWarning(v: BuyView | null): string {
  if (!v) return '';
  if (v.state === 'unknown') {
    return 'Реєстр сертифікатів не відповів: перевірте у «Промокоди → Сертифікати», чи ним уже не розрахувались.';
  }
  if (v.state === 'waiting') return '';
  const code = v.code ? ' ' + v.code : '';
  return (
    (v.used
      ? 'УВАГА: із сертифіката вже використано ' + uah(v.used) + ' із ' + uah(v.nominal) +
        // більше трьох номерів вікно не вмістить: решта — у вкладці
        (v.spent.length ? ' (' + v.spent.slice(0, 3).map((x) => '№' + x).join(', ') + (v.spent.length > 3 ? '…' : '') + ')' : '') +
        '. Якщо повернути й ці гроші, товар дістанеться задарма: чого ще не відправлено, спершу скасуйте. '
      : '') +
    (v.held.length ? (v.used ? 'Ще ' : 'УВАГА: ') + heldText(v.held, (one) => '«Звільнити відкладене» ' + (one ? 'в його картці' : 'в їхніх картках')) + ' ' : '') +
    (v.state === 'blocked'
      ? 'Сертифікат уже заблоковано.'
      : 'Повернення заблокує сертифікат' + code + ': розрахуватись ним більше не можна буде.')
  );
}

/** Що зараз на сертифікаті: вільне, відкладене й під чиїми номерами.
 *  Бронь самого цього замовлення чужою не лічимо. */
export function certRoom(
  certs: GiftCert[],
  code: string,
  num: string
): { left: number; held: number; holders: { num: string; sum: number }[] } | null {
  const c = certs.find((x) => x.code === code);
  if (!c) return null;
  const holders = c.spends
    .filter((s) => s.state === 'held' && s.orderNum !== num)
    .map((s) => ({ num: s.orderNum, sum: Math.max(0, s.amount - s.returned) }))
    .filter((x) => x.sum > 0);
  return { left: c.left, held: holders.reduce((n, x) => n + x.sum, 0), holders };
}

/** Ручне списання: скільки просимо й що лишиться доплатити. Доплату
 *  рахуємо так само, як воркер: total − списане − сплачене карткою.
 *  left — залишок на сертифікаті. */
export function applyPlan(
  o: GiftOrder,
  m: Pick<OrderMoney, 'card'>,
  left: number
): { want: number; total: number; card: number; shipping: number; take: number; rest: number } {
  const { total, shipping } = billOf(o);
  const card = Math.round(m.card);
  // уже сплачене карткою вдруге не беремо
  const want = Math.min(total - shipping, Math.max(0, total - card));
  const take = Math.min(want, left);
  return { want, total, card, shipping, take, rest: Math.max(0, total - take - card) };
}

/** Чи треба сказати реєстрові нову суму після збереження. Звичайне
 *  замовлення його не цікавить. */
export function priceMoved(was: GiftOrder, now: GiftOrder, gifts: GiftMap | null | undefined): boolean {
  if (isGiftBuy(now) || !usesGift(now, gifts)) return false;
  const a = billOf(was), b = billOf(now);
  return a.total !== b.total || a.shipping !== b.shipping;
}

/** Старий воркер нової дії не знає й каже про це по-своєму. */
const workerSaid = (error: string) =>
  error === 'Невідома дія'
    ? 'Воркер старий — викладіть його командою npx wrangler deploy із теки worker.'
    : error;

/** Що сказати про доплату. Порожньо — нічого: реєстр змін не
 *  потребував. byHand — натиснули «Оновити доплату». */
export function priceText(
  r: { ok: boolean; changed: boolean; error: string; lost: boolean; spend?: Pick<GiftSpend, 'amount' | 'returned' | 'due'> },
  o: GiftOrder,
  byHand: boolean
): string {
  if (!r.ok) {
    const why = r.lost
      ? 'Відповідь не дійшла.'
      : workerSaid(r.error);
    return (
      (byHand ? 'Доплату не оновлено.' : 'Замовлення збережено, а доплата в реєстрі лишилась старою.') +
      ' ' + why + (/[.!?]$/.test(why) ? '' : '.') + ' Повторити — кнопкою «Оновити доплату» в картці'
    );
  }
  if (!r.changed) {
    return byHand ? 'Реєстр доплати не змінив: карткою за замовленням уже платили або сума та сама' : '';
  }
  const { total, shipping } = billOf(o);
  const net = r.spend ? Math.max(0, r.spend.amount - r.spend.returned) : 0;
  const due = r.spend ? r.spend.due : total;
  const over = Math.max(0, net - (total - shipping));
  return (
    (due ? 'Доплата тепер ' + uah(due) : 'Доплачувати нічого') +
    (over
      ? '. Із сертифіката списано на ' + uah(over) + ' більше, ніж коштує товар, — у картці натисніть ' +
        '«Повернути на сертифікат»'
      : '')
  );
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

/* ============================================================
   Кабінет отримувача
   ------------------------------------------------------------
   Подарунок видно в кабінеті лише тоді, коли він уже в людини:
   раніше кабінет виказав би сюрприз. Реєстр цієї миті не знає —
   її знають статус і перевізник, тож каже адмінка.
   ============================================================ */

/** Купівлі, про які реєстрові час сказати «вже в отримувача». */
export function givenNums(
  orders: (GiftOrder & { ttn?: string })[],
  gifts: GiftMap | null | undefined,
  parcels: ReadonlyMap<string, { code?: string | null }>
): string[] {
  const out = new Set<string>();
  for (const o of orders) {
    const num = String(o.num || '');
    const cert = gifts?.certs[num];
    // старий воркер given не має: йому й казати нема чого
    if (!cert || cert.given !== 0 || cert.state === 'waiting') continue;
    // під номером два документи — котрий справді вручили, невідомо
    if (!isGiftBuy(o) || o.status === 'cancelled' || gifts?.shared?.has(num)) continue;
    const ttn = cert.kind === 'print' ? String(o.ttn || '').replace(/\D/g, '') : '';
    if (o.status === 'done' || (ttn && parcelState(parcels.get(ttn)?.code) === 'received')) out.add(num);
  }
  return [...out];
}

type Cabinet = Pick<GiftMapCert, 'kind' | 'state' | 'mail' | 'given' | 'kept'>;

const inCabinets = (n: number) => 'в ' + n + (n % 10 === 1 && n % 100 !== 11 ? ' кабінеті' : ' кабінетах');

/** Рядок «Кабінет». null — воркер старий і про кабінети не знає. */
export function cabinetLine(c: Cabinet & { who?: 'self' | 'other' }): { mail: string; say: string; kept: string } | null {
  if (c.mail === undefined) return null;
  return {
    mail: c.mail,
    say: !c.mail
      ? 'не привʼязано: ' + (c.who === 'self' ? 'покупець' : 'отримувач') + ' додасть кодом'
      : c.state === 'waiting'
        ? 'зʼявиться після оплати'
        : c.state === 'blocked'
          ? 'заблокований, заплатити ним не можна'
          : c.given
            ? 'видно'
            : c.kind === 'print'
              ? 'зʼявиться, щойно отримають'
              : 'зʼявиться, щойно надішлете',
    kept: c.kept ? 'код додали ' + inCabinets(c.kept) : ''
  };
}

/** «Змінити пошту»: що послати й про що спитати. Пошта в кабінеті —
 *  це доступ до грошей, тому наслідки називаємо до, а не після. */
export function mailPlan(
  raw: string,
  c: Cabinet & { code: string }
): { error: string } | { mail: string; title: string; text: string; okText: string; done: string } {
  const mail = raw.trim().toLowerCase();
  const was = (c.mail ?? '').trim().toLowerCase();
  if (mail && !EMAIL_RE.test(mail)) return { error: 'Перевірте пошту: «' + raw.trim() + '» не схоже на адресу' };
  if (mail === was) return { error: mail ? 'Сертифікат уже привʼязано до цієї пошти' : 'Сертифікат і так ні до чого не привʼязано' };

  const seen = !!was && !!c.given;
  const kept = c.kept ? '\n\nКод уже додали руками ' + inCabinets(c.kept) + ' — там він лишиться.' : '';
  if (!mail) {
    return {
      mail,
      title: 'Відвʼязати сертифікат від пошти?',
      text:
        (seen ? 'Сертифікат зникне з кабінету ' + was + '.' : 'У кабінеті ' + was + ' сертифікат не зʼявиться.') +
        ' Людина зможе додати його сама — кодом. Гроші на ньому лишаються.' + kept,
      okText: 'Відвʼязати',
      done: 'Сертифікат відвʼязано від пошти ✓'
    };
  }
  return {
    mail,
    title: 'Привʼязати сертифікат до іншої пошти?',
    text:
      (seen
        ? 'Сертифікат зникне з кабінету ' + was + ' і зʼявиться в кабінеті ' + mail + '.'
        : 'Сертифікат зʼявиться в кабінеті ' + mail + (c.given ? '.' : ' одразу, навіть якщо подарунок ще не вручили.')) +
      '\n\nХто має цю пошту, той бачить код і може ним заплатити.' + kept,
    okText: 'Привʼязати',
    done: 'Сертифікат привʼязано до ' + mail + ' ✓'
  };
}

export function mailRefusal(r: { error: string; reason: string; lost: boolean }): string {
  if (r.lost) return 'Відповідь не дійшла. Подивіться, яка пошта в рядку «Кабінет», перш ніж повторювати';
  return 'Пошту не змінено. ' + (r.reason === 'mail' ? 'Перевірте пошту: реєстр її не прийняв' : workerSaid(r.error));
}

/* ---------- Видалити неоплачену купівлю ---------- */

/** Що робити з реєстром, коли видаляють замовлення.
 *    forget — купівлю не оплачено: спершу прибираємо її з реєстру;
 *    wait   — невідомо, чи оплачено: не видаляємо нічого;
 *    ''     — реєстру це не стосується, або гроші в ньому вже є.
 *  fresh — щойна відповідь реєстру (null — мовчить), known — те, що було на
 *  екрані: оплачене неоплаченим уже не стане. doubt — замовлення під
 *  питанням: справжня купівля з цим номером може бути чужа. */
export function forgetPlan(
  o: GiftOrder,
  fresh: GiftMap | null | undefined,
  known: GiftMap | null | undefined,
  doubt: boolean
): '' | 'forget' | 'wait' {
  if (!isGiftBuy(o)) return '';
  const num = String(o.num || '');
  if (!fresh) return ['active', 'blocked'].includes(known?.certs[num]?.state ?? '') ? '' : 'wait';
  return fresh.certs[num]?.state === 'waiting' && !doubt ? 'forget' : '';
}

export function forgetRefusal(r: { error: string; reason: string; lost: boolean }): string {
  if (r.lost) return 'Відповідь не дійшла. Спробуйте ще раз — повторити безпечно';
  return workerSaid(r.error);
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
  const n = giftMoney(raw);
  return Number.isInteger(n) && n > 0 && n <= max ? n : 0;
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

/** Продаж сертифіката: гроші за нього в магазині. */
export interface CertSale {
  /** Коли оплачено. */
  at: string;
  nominal: number;
  fee: number;
}

/** Продані — тим самим правилом, що й «продано» у підсумках реєстру:
 *  оплачені, гроші за які не повернули. Заблокований руками —
 *  проданий, закритий поверненням — ні. */
export function certSales(certs: GiftCert[]): CertSale[] {
  return certs
    .filter((c) =>
      c.state === 'active' ||
      (c.state === 'blocked' && (c.got === undefined ? !/кошти .*повернуто/i.test(c.note) : c.got >= c.nominal))
    )
    .map((c) => ({ at: c.paid || c.made, nominal: c.nominal, fee: c.fee }));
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

/** Оплачені купівлі, за якими замовлення вже мало б бути в базі.
 *  Витрачений чи відкладений код — отже, він дійшов до людини. */
export function buysToCheck(list: GiftCert[], now: Date): string[] {
  return list
    .filter((c) => c.state === 'active' && !c.handed && !c.spends.length && now.getTime() - Date.parse(c.paid) >= LOST_AFTER)
    .map((c) => c.orderNum);
}

/** Неоплачені купівлі, за якими замовлення вже мало б бути в базі: без
 *  нього прибрати їх можна лише звідси. */
export function idleToCheck(list: GiftCert[], now: Date): string[] {
  return list
    .filter((c) => c.state === 'waiting' && now.getTime() - Date.parse(c.made) >= LOST_AFTER)
    .map((c) => c.orderNum);
}

/** Чи назвала відкладене вже сама примітка реєстру — із номером. */
export const noteTellsHeld = (note: string): boolean => /грн\s(із нього\s)?відкладено під/.test(note);

/** Оплачено, замовлення немає, і про «Уже надіслано» ніхто не сказав. */
export function unsentBuys(list: GiftCert[], missing: ReadonlySet<string>): GiftCert[] {
  return list.filter((c) => c.state === 'active' && !c.handed && !c.spends.length && missing.has(c.orderNum));
}

/** Хто платив сертифікатом і хто його купував: часто різні люди. */
export function lostPhones(cert: GiftCert, spend: GiftSpend): string {
  const { phone } = cert.info.buyer;
  if (spend.tail && phone.replace(/\D/g, '').endsWith(spend.tail)) return 'купував і платив ' + phone;
  return [
    spend.tail ? 'платили з номера …' + spend.tail : '',
    phone ? 'сертифікат купували з ' + phone : ''
  ].filter(Boolean).join(' · ');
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
