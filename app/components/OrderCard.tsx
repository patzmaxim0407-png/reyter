'use client';

import Tracker from './Tracker';
import { useLang } from './LangProvider';
import { cardLabel, onlineStatus, statusInfo, type OrderFate } from '@/lib/account';
import { uah } from '@/lib/catalog';
import type { GiftPay } from '@/lib/gift';
import type { OrderItem } from '@/lib/types';

/* Картка замовлення — одна на кабінет і на відстеження.
   Різниця лише в тому, скільки ми знаємо: у гостя, який шукає
   за номером, статус є, а кнопки «повторити» немає. */

export interface OrderView {
  num: string;
  date?: string;
  status?: string;
  total: number;
  ttn?: string;
  items?: OrderItem[];
  /** Готові рядки складу — так вони лежать у записі відстеження. */
  itemLines?: { name: string; size?: string; qty: number; parts?: string[] }[];
  where?: string;
  /** З чого склалась сума. Лише в кабінеті: у відстеженні, яке
   *  відкриває будь-хто з номером, цього немає й не має бути. */
  money?: {
    goods: number;
    /** Промокод і знижка рівня — окремо, як в оформленні. */
    promo: number;
    loyalty: number;
    promoCode: string;
    shipping: number;
    gift: GiftPay | null;
    due: number;
  };
  /** Доставка, яку платять у відділенні: у суму вона не входить. */
  later?: string;
  /** Електронний сертифікат. */
  online?: boolean;
  /** Те саме вже оформлено під іншим номером: цей ніхто не чекає. */
  moved?: boolean;
  /** Що з грошима; немає — ще не знаємо. */
  fate?: OrderFate;
  /** Відстеження: про гроші каже лише рядок під крокоміром. */
  alone?: boolean;
}

function human(date: string | undefined, lang: string) {
  if (!date) return '';
  const d = new Date(date);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString(lang === 'en' ? 'en-GB' : 'uk-UA', {
    day: 'numeric',
    month: 'long',
    year: 'numeric'
  });
}

export default function OrderCard({
  o,
  showStatus,
  onRepeat,
  onCopy,
  onCopyTtn,
  pay
}: {
  o: OrderView;
  /** Статус відомий лише для замовлень із бази: локальна копія
   *  в браузері про рух нічого не знає й показувала б «Нове»
   *  навіть на доставленому. */
  showStatus?: boolean;
  onRepeat?: () => void;
  onCopy?: () => void;
  onCopyTtn?: () => void;
  /** Кнопка оплати для замовлення, яке її ще чекає. */
  pay?: React.ReactNode;
}) {
  const { t, lang } = useLang();
  const st = o.online ? onlineStatus(o.status) : o.status || 'new';
  const date = human(o.date, lang);

  const lines =
    o.itemLines ??
    (o.items || []).map((i) => ({
      name: i.name,
      size: i.size ?? undefined,
      qty: i.qty,
      parts: (i.parts || []).map(
        (x) => (x.category ? x.category + ' · ' : '') + (x.name || x.id) + (x.size ? ' · ' + x.size : '')
      )
    }));

  /* Рядки — лише ті, що мають зміст: у замовленні без знижок і
     доставки «Сума товарів» повторила б «Разом». */
  const m = o.money;
  const card = m?.gift ? cardLabel({ due: m.due, status: o.status, moved: o.moved, fate: o.fate }) : '';
  const rows: [string, string][] = [];
  if (m && (m.promo || m.loyalty || m.shipping)) {
    rows.push([t('cart.subtotal'), uah(m.goods, lang)]);
    if (m.promo) {
      const name = [t('cart.discount'), m.promoCode].filter(Boolean).join(' · ');
      rows.push([name, '−' + uah(m.promo, lang)]);
    }
    if (m.loyalty) rows.push([t('cart.loyalty'), '−' + uah(m.loyalty, lang)]);
    if (m.shipping) rows.push([t('cart.delivery'), uah(m.shipping, lang)]);
  }

  return (
    <article className="order-card">
      <div className="order-card__head">
        <span className="order-card__num">
          <span>№{o.num}</span>
          {showStatus && !o.moved ? (
            <span
              className={
                'order-card__status' +
                (st === 'done' ? ' is-done' : '') +
                (st === 'cancelled' ? ' is-cancelled' : '')
              }
            >
              {statusInfo(st, t).title}
            </span>
          ) : null}
        </span>
        {date ? <span className="order-card__date">{date}</span> : null}
      </div>

      {o.moved ? (
        <div className="tracker tracker--moved">{t('acc.moved')}</div>
      ) : showStatus ? (
        <Tracker status={st} online={o.online} fate={o.fate} alone={o.alone} />
      ) : null}

      {showStatus && o.ttn ? (
        <div className="order-card__ttn">
          📦 {t('acc.ttn')}: <b>{o.ttn}</b>
          <button type="button" onClick={onCopyTtn}>
            {t('acc.copy')}
          </button>
        </div>
      ) : null}

      {lines.length ? (
        <div className="order-card__items">
          {lines.map((i, n) => (
            <div key={n}>
              {i.name}
              {i.size ? ' · ' + i.size : ''} × {i.qty}
              {i.parts?.length ? (
                <span className="order-card__parts">
                  {i.parts.map((x, k) => (
                    <span key={k}>
                      {k ? <br /> : null}
                      {x}
                    </span>
                  ))}
                </span>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}

      {o.where ? <div className="order-card__items">🚚 {o.where}</div> : null}

      {rows.length ? (
        <dl className="order-card__money">
          {rows.map(([name, sum]) => (
            <div key={name}>
              <dt>{name}</dt>
              <dd>{sum}</dd>
            </div>
          ))}
        </dl>
      ) : null}

      <div className="order-card__total">
        {t('cart.total')}: {uah(o.total, lang)}
      </div>

      {m?.gift ? (
        <>
          <dl className="order-card__money">
            <div>
              <dt>
                {t('giftpay.row')} · <span className="checkout-code">{m.gift.code}</span>
              </dt>
              <dd>−{uah(m.gift.off, lang)}</dd>
            </div>
          </dl>
          {card ? (
            <div className="order-card__total">
              {t(card)}: {uah(m.due, lang)}
            </div>
          ) : null}
        </>
      ) : null}

      {o.later && !o.moved ? <div className="order-card__items">{o.later}</div> : null}

      {onRepeat || onCopy || pay ? (
        <div className="order-card__actions">
          {/* Оплата — найперша дія: поки грошей немає, замовлення
              не рухається, і решта кнопок значення не мають. */}
          {pay}
          {onRepeat ? (
            <button className="btn btn--primary btn--sm" type="button" onClick={onRepeat}>
              {t('acc.repeat')}
            </button>
          ) : null}
          {onCopy ? (
            <button className="btn btn--ghost btn--sm" type="button" onClick={onCopy}>
              {t('acc.copy')}
            </button>
          ) : null}
        </div>
      ) : null}
    </article>
  );
}
