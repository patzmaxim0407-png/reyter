/* ============================================================
   REYTER — сповіщення про замовлення
   ------------------------------------------------------------
   Замовлення йде в Cloudflare Worker, а вже він розсилає:
   Telegram власнику й лист-підтвердження покупцю. Ключ Resend
   і токен бота лежать у воркері, тож із коду сайту їх не видно.

   Старий сайт мав ще два резервні шляхи — FormSubmit для листа
   й прямий Bot API для Telegram. Вони працювали, поки токен
   лишався в базі. Токен звідти прибрано, тож резерв не спрацював
   би все одно, і сюди він не перенесений.

   Помилка тут нічого не ламає: замовлення вже в базі, і власник
   побачить його в адмінці навіть без повідомлення.
   ============================================================ */

import { addressLine } from './address';
import { uah } from './catalog';
import { dueOf, giftBuyOf, giftMoney, giftPayOf, giftSendLine, isGiftBuy } from './gift';
import { shipLaterLine } from './gift-checkout';
import { confirmLine, giftShipNote, type Order } from './order';
import { t as ui } from './i18n';
import type { Lang } from './types';

export interface NotifySettings {
  workerUrl?: string;
}

/** Адресу могли зберегти без https:// — інакше браузер вважав би
 *  її відносним шляхом на самому сайті. */
export function normalizeUrl(u?: string | null): string {
  const s = String(u || '')
    .trim()
    .replace(/\/+$/, '');
  if (!s) return '';
  return /^https?:\/\//i.test(s) ? s : 'https://' + s;
}

export interface NotifyResult {
  email: { ok: boolean; error: string };
  telegram: { ok: boolean; sent: number; total: number; error: string };
}

/* Поля сертифіката. Для звичайного замовлення — нічого: тіло
   запиту лишається таким, яким його знає й старий воркер. */
function giftBody(order: Order, lang: Lang, left?: number) {
  const bought = isGiftBuy(order) ? giftBuyOf(order) : null;
  if (bought) {
    return {
      giftBuy: {
        nominal: uah(bought.nominal, lang),
        kind: bought.kind,
        toName: bought.toName,
        who: bought.who,
        // to читає магазин, toBuyer — покупець у листі
        to: giftSendLine(bought, addressLine(order.customer), (k) => ui(k, 'uk')),
        toBuyer: giftSendLine(bought, addressLine(order.customer), (k) => ui(k, lang)),
        shipNote: giftShipNote(order, bought)
      }
    };
  }
  const gift = giftPayOf(order);
  if (!gift) return {};
  return {
    gift: {
      code: gift.code,
      off: uah(gift.off, lang),
      due: uah(dueOf(order), lang),
      left: left === undefined ? '' : uah(left, lang)
    }
  };
}

/** Доставка, яку платять при отриманні: «≈94 грн», а ціни не знали —
 *  словами. Коли рядок потрібен, вирішує те саме правило, що й на
 *  подяці. */
function shipLater(order: Order, lang: Lang) {
  if (!shipLaterLine(order, lang)) return {};
  const sum = giftMoney(order.customer.shipLater);
  return { shipLater: sum ? '≈' + uah(sum, lang) : ui('gift.shipTariff', lang) };
}

export function workerBody(order: Order, lang: Lang, t: (k: string) => string, giftLeft?: number, replaces: string[] = []) {
  const c = order.customer;
  return {
    type: 'order',
    silent: false,
    to: c.email || '',
    name: c.name || '',
    phone: c.phone || '',
    orderNum: order.num,
    items: order.items.map((i) => ({
      name: i.name,
      category: i.category || '',
      size: i.size || '',
      qty: i.qty,
      sum: uah(i.price * i.qty, lang),
      // склад комплекту з розмірами: покупець має бачити, що саме
      // він замовив, а магазин — що складати
      parts: (i.parts || []).map(
        (x) => (x.category ? x.category + ' · ' : '') + (x.name || x.id) + (x.size ? ' · ' + x.size : '')
      )
    })),
    /* Разом беремо як є. Доставка вже всередині суми — так її
       рахує buildOrder з 14.08.2026.

       Доти доставку тут додавали ще раз, бо в замовленні вона
       лежала окремо. Коли суму полагодили, це додавання лишилось
       — і лист із повідомленням у Telegram казали «1 960 грн»
       там, де в адмінці стояло 1 420. Найгірший різновид
       помилки: покупець бачить одне число, магазин інше, і хтось
       із них помиляється на очах у другого. */
    total: uah(order.total, lang),
    subtotal: uah(order.subtotal, lang),
    discount: order.discount ? uah(order.discount, lang) : '',
    shipping: order.shipping ? uah(order.shipping, lang) : '',
    promoCode: order.promoCode || '',
    delivery: addressLine(c),
    comment: c.comment || '',
    note: order.note || '',
    confirm: confirmLine(c, t),
    source: 'Сайт',
    lang: lang,
    ...giftBody(order, lang, giftLeft),
    ...shipLater(order, lang),
    ...(replaces.length ? { replaces } : {})
  };
}

export async function orderPlaced(
  settings: NotifySettings | null,
  order: Order,
  lang: Lang,
  t: (k: string) => string,
  /** Залишок на сертифікаті (PayInvoice.gift.left). У замовленні
   *  його немає: він застаріває з наступною ж покупкою. */
  giftLeft?: number,
  /** Покинуті номери, які ще можуть дійти до бази самі. Воркер
   *  звіряє їх із реєстром. */
  replaces?: string[]
): Promise<NotifyResult> {
  const out: NotifyResult = {
    email: { ok: false, error: order.customer.email ? '' : 'Покупець не вказав email' },
    telegram: { ok: false, sent: 0, total: 0, error: '' }
  };

  const url = normalizeUrl(settings?.workerUrl);
  if (!url) {
    out.telegram.error = 'не вказано адресу Worker у налаштуваннях';
    return out;
  }

  let data: Record<string, unknown> = {};
  try {
    const body = JSON.stringify(workerBody(order, lang, t, giftLeft, replaces));
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      /* Покупець іде звідси просто в банк, і запит має дійти й без
         сторінки. Понад 64 КБ із keepalive браузер не шле зовсім. */
      keepalive: new TextEncoder().encode(body).length < 60_000,
      body
    });
    data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok && !data.error) data.error = 'воркер відповів кодом ' + res.status;
  } catch {
    out.telegram.error = 'не вдалося звʼязатися з воркером';
    return out;
  }

  const email = (data.email ?? {}) as { ok?: boolean; error?: string };
  const tg = (data.telegram ?? {}) as { ok?: boolean; sent?: number; total?: number; error?: string };

  out.email = { ok: !!email.ok, error: email.error || String(data.error || '') };
  out.telegram = {
    ok: !!tg.ok,
    sent: tg.sent || 0,
    total: tg.total || 0,
    error: tg.error || String(data.error || '')
  };
  return out;
}

/* ---------- Номер накладної покупцю ----------
   Досі номер лишався в адмінці: менеджер його вписував, а
   покупець про це не дізнавався. Тепер лист іде тим самим
   воркером, що й підтвердження замовлення. */

export interface TtnLetter {
  to: string;
  name: string;
  orderNum: string;
  ttn: string;
  /** Куди їде посилка — одним рядком, як у листі про замовлення. */
  delivery?: string;
  lang?: Lang;
}

export async function sendTtn(
  settings: NotifySettings | null,
  /** Ключ адміністратора: без нього воркер листа не шле. */
  key: string,
  letter: TtnLetter
): Promise<{ ok: boolean; error: string }> {
  const url = normalizeUrl(settings?.workerUrl);
  if (!url) return { ok: false, error: 'не вказано адресу Worker у налаштуваннях' };
  if (!letter.to) return { ok: false, error: 'у покупця немає пошти' };
  if (!letter.ttn.trim()) return { ok: false, error: 'немає номера накладної' };

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'ttn',
        key,
        to: letter.to,
        name: letter.name || '',
        orderNum: letter.orderNum || '',
        ttn: letter.ttn.trim(),
        delivery: letter.delivery || '',
        lang: letter.lang || 'uk'
      })
    });
    const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
    if (data.ok) return { ok: true, error: '' };
    const err = data.error || 'воркер відповів кодом ' + res.status;
    /* Стара версія воркера не знає листа з накладною й провалює
       запит у гілку замовлення — звідти «Порожнє замовлення». */
    return {
      ok: false,
      error: /порожнє замовлення/i.test(err)
        ? 'воркер сповіщень ще не оновлено — викладіть його командою npx wrangler deploy із теки worker'
        : err
    };
  } catch {
    return { ok: false, error: 'не вдалося звʼязатися з воркером' };
  }
}

/* ---------- Лист із персональним промокодом ----------
   Персональний код видають конкретній людині, і надіслати його
   має магазин, а не сам покупець. Лист іде тим самим воркером,
   що й підтвердження замовлення. */

export interface PromoLetter {
  to: string;
  code: string;
  /** «300 грн» або «10%» — уже готовий рядок. */
  value: string;
  /** Умови людською мовою. */
  terms: string;
}

export async function sendPromoLetter(
  settings: NotifySettings | null,
  /** Ключ адміністратора: без нього воркер листа не шле. */
  key: string,
  letter: PromoLetter,
  lang: Lang = 'uk'
): Promise<{ ok: boolean; error: string }> {
  if (!letter.to) return { ok: false, error: 'У коду немає пошти отримувача' };

  const url = normalizeUrl(settings?.workerUrl);
  if (!url) return { ok: false, error: 'не вказано адресу Worker у налаштуваннях' };

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'promo', key, ...letter, lang })
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (data.ok) return { ok: true, error: '' };
    return {
      ok: false,
      error: String(data.error ?? '') || 'воркер відповів кодом ' + res.status
    };
  } catch {
    return { ok: false, error: 'не вдалося звʼязатися з воркером' };
  }
}

/* ---------- Лист «товар знову в наявності» ----------
   Покупець підписався на розмір, якого не було, і чекає. Лист
   іде тим самим воркером; помилку тут ковтаємо — прихід через
   неї скасовувати безглуздо. */

export interface BackInStockMail {
  to: string;
  product: string;
  size: string;
  image: string;
  url: string;
  lang: string;
}

export async function sendBackInStock(
  settings: NotifySettings | null,
  mail: BackInStockMail
): Promise<boolean> {
  const url = normalizeUrl(settings?.workerUrl);
  if (!url || !mail.to) return false;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      /* Саме 'stock': воркер розрізняє листи за цим полем
         (worker/worker.js), і 'back-in-stock' він не знає —
         запит провалювався в гілку замовлення, лист не йшов, а
         підписка так і лишалась неопрацьованою. */
      body: JSON.stringify({ type: 'stock', ...mail })
    });
    const data = (await res.json().catch(() => ({}))) as { ok?: boolean };
    return !!data.ok;
  } catch {
    return false;
  }
}
