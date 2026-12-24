'use client';

import { useEffect, useState } from 'react';
import { loadNotifySettings } from '@/lib/firebase';
import { invoiceOf, orderPaid, payStatus, type PayState } from '@/lib/pay';
import { t } from '@/lib/i18n';
import type { Lang } from '@/lib/types';
import GiftThanks from './GiftThanks';
import { getOrders } from '@/lib/cart';
import { uah } from '@/lib/catalog';
import { dueOf, giftPayOf, isGiftBuy } from '@/lib/gift';
import { giftTake } from '@/lib/gift-api';
import { payAgainOrder, shipLaterLine, within } from '@/lib/gift-checkout';
import { metaCartParams, trackMetaOnce } from '@/lib/meta';
import PayAgain from './PayAgain';

/* ============================================================
   Чим скінчилась оплата
   ------------------------------------------------------------
   Покупець повертається з банку сюди, і перше, що він хоче
   знати, — пройшли гроші чи ні. Банк на цей момент може ще
   думати, тому питаємо кілька разів поспіль, а не один.

   Стан не зберігається в нас ніде: питаємо банк, показуємо
   відповідь. Підробити тут нічого — та й нема чого: сторінка
   лише розповідає, а рішення про відправку ухвалює менеджер,
   дивлячись на той самий стан у себе.
   ============================================================ */

/* Скільки разів перепитати, поки банк «обробляє». Сім спроб по
   дві секунди — це чотирнадцять секунд очікування; довше людину
   тримати на місці нечесно. */
const TRIES = 7;
const PAUSE = 2000;

export default function PayResult({ num, lang }: { num?: string; lang: Lang }) {
  const [state, setState] = useState<PayState | 'wait' | 'none' | 'again' | 'gone'>('wait');
  const [why, setWhy] = useState('');
  const [sum, setSum] = useState(0);
  /* left null — реєстр ще не відповів, скільки лишилось. */
  const [gift, setGift] = useState<{ off: number; left: number | null } | null>(null);
  /* Замовлення з памʼяті браузера: на сервері його немає, тож
     читаємо після монтування. */
  const [order, setOrder] = useState<Record<string, unknown> | null>(null);
  /* Реєстр відповів, що із сертифіката за цим замовленням не списано. */
  const [safe, setSafe] = useState(false);
  const [buy, setBuy] = useState(() => isGiftBuy({ num }));

  useEffect(() => {
    const invoice = num ? invoiceOf(num) : '';
    // без номера й без рахунку питати нема про що
    if (!num && !invoice) {
      setState('none');
      return;
    }

    let alive = true;
    let tries = 0;

    const mine = num ? getOrders().find((item) => item.num === num) : undefined;
    const card = giftPayOf(mine);
    /** Карткою платити нічого: лишилось списати з сертифіката. */
    const covered = !!card && dueOf(mine) === 0;
    setOrder(mine ?? null);

    /* Замовлення прийняте, а чи списалось — ще не знаємо: оформлення
       могло не дочекатись відповіді. Повтор двічі не спише. */
    const settle = async (url: string) => {
      const { trackStatus } = await import('@/lib/track');
      const at = await within(trackStatus(String(mine?.trackKey || '')), 4000);
      if (!alive) return;
      // за скасованим не списуємо, хай навіть сторінку відкрили знову
      if (at?.status === 'cancelled') return setState('none');
      const r = await giftTake(url, { orderNum: num!, code: card!.code });
      if (!alive) return;
      if (!r.ok) return setState('again');
      setGift({ off: r.off, left: r.left });
      setState('success');
    };

    /* Purchase відправляємо тільки після відповіді банку
       «success». Номер замовлення одночасно є ключем локальної
       дедуплікації та eventID для майбутнього підключення CAPI. */
    const purchase = (paidAmount: number, byGift = !!card) => {
      /* Карткою не сплачено нічого — покупки на нуль гривень для
         реклами не існує. Продаж уже порахований: тоді, коли
         купували сам сертифікат. */
      if (byGift && !paidAmount) return;
      const order = mine;
      const lines = (order?.items ?? []).map((item) => ({
        id: item.id,
        quantity: Number(item.qty) || 1,
        item_price: Number(item.price) || 0
      }));
      const value = Number(paidAmount) || Number(order?.total) || 0;
      const key = num || invoice;
      if (!key) return;
      trackMetaOnce(
        `purchase:${key}`,
        'Purchase',
        { ...metaCartParams(lines, value), order_id: num || key },
        `reyter_purchase_${key}`
      );
    };

    const check = async () => {
      const settings = (await loadNotifySettings()) as { workerUrl?: string } | null;
      const url = String(settings?.workerUrl || '');

      /* Спершу питаємо про ЗАМОВЛЕННЯ. Покупець міг заплатити за
         посиланням із листа — рахунок там інший, і той, що
         памʼятає браузер, покаже «не пройшла» над успішно
         оплаченим замовленням. Саме це власник і побачив. */
      if (num) {
        const byOrder = await orderPaid(url, num);
        if (!alive) return;
        if (byOrder.gone) {
          setState('gone');
          return;
        }
        if (byOrder.ok && byOrder.paid) {
          purchase(byOrder.amount, !!byOrder.gift || !!card);
          setSum(byOrder.amount);
          if (byOrder.gift) setGift(byOrder.gift);
          if (byOrder.buy) setBuy(true);
          setState('success');
          return;
        }
        if (byOrder.ok && byOrder.refunded) {
          setState('reversed');
          return;
        }
        setSafe(byOrder.ok && !!card && !byOrder.gift);
        // не відповіло — чи сплачено, невідомо: спитає PayAgain
        if (covered) return byOrder.ok ? settle(url) : setState('again');
      }

      /* Рахунку цей браузер може й не знати — тоді лишається лише
         питати про замовлення далі. Виписка банку відстає на
         кілька секунд, тож перепитуємо, а не оголошуємо невдачу:
         сказати «не пройшла» над оплаченим — найгірше з можливого.
      */
      if (!invoice) {
        if (++tries < TRIES) setTimeout(check, PAUSE);
        else setState('none');
        return;
      }

      const r = await payStatus(url, invoice);
      if (!alive) return;

      if (r.ok) {
        if (r.state === 'success') purchase(r.amount);
        setSum(r.amount);
        setWhy(r.why);
        setState(r.state);
        // банк ще думає — перепитаємо
        const pending = r.state === 'created' || r.state === 'processing';
        if (pending && ++tries < TRIES) setTimeout(check, PAUSE);
        return;
      }
      if (++tries < TRIES) setTimeout(check, PAUSE);
      else setState('none');
    };

    void check();
    return () => {
      alive = false;
    };
  }, [num]);

  const later = shipLaterLine(order, lang);

  return (
    <>
      {state === 'again' && order ? (
        <PayAgain order={payAgainOrder(order)} lang={lang} />
      ) : (
        <Box state={state} why={why} sum={sum} gift={gift} safe={safe} lang={lang} />
      )}
      {later && state !== 'reversed' && state !== 'none' && state !== 'gone' ? <p className="checkout-later">{later}</p> : null}
      {/* Купівля сертифіката: менеджер нічого не підтверджує,
          тож і обіцяємо інше — і різне до оплати й після. */}
      {buy && state !== 'reversed' ? (
        <p>{t(state === 'success' ? 'giftpay.buyPaid' : 'giftpay.buyWait', lang)}</p>
      ) : null}
      {buy && state === 'success' ? <GiftThanks num={num} order={order} lang={lang} /> : null}
    </>
  );
}

function Box({
  state,
  why,
  sum,
  gift,
  safe,
  lang
}: {
  state: PayState | 'wait' | 'none' | 'again' | 'gone';
  why: string;
  sum: number;
  gift: { off: number; left: number | null } | null;
  safe: boolean;
  lang: Lang;
}) {
  if (state === 'none' || state === 'again') return null;

  if (state === 'wait' || state === 'created' || state === 'processing') {
    return (
      <p className="paybox paybox--wait">
        <span className="paybox__dot" aria-hidden="true" />
        {t('pay.waiting', lang)}
      </p>
    );
  }

  if (state === 'success') {
    return (
      <p className="paybox paybox--ok">
        {gift && !sum ? (
          <>
            ✓ {t('giftpay.paid', lang)}
            <b> · {uah(gift.off, lang)}</b>
          </>
        ) : (
          <>
            ✓ {t('pay.done', lang)}
            {sum ? <b> · {uah(sum, lang)}</b> : null}
          </>
        )}
        {gift ? (
          <span className="paybox__gift">
            {sum ? t('giftpay.part', lang).replace('{sum}', uah(gift.off, lang)) + '. ' : ''}
            {gift.left === null
              ? ''
              : gift.left
                ? t('giftpay.left', lang).replace('{sum}', uah(gift.left, lang))
                : t('giftpay.used', lang)}
          </span>
        ) : null}
      </p>
    );
  }

  if (state === 'gone') {
    return <p className="paybox paybox--warn">{t('giftpay.gone', lang)}</p>;
  }

  if (state === 'reversed') {
    return <p className="paybox paybox--warn">{t('pay.back', lang)}</p>;
  }

  /* failure, expired і все інше — гроші не пройшли. Кажемо прямо
     й одразу пояснюємо, що робити далі: посилання на оплату
     надішле менеджер, замовлення нікуди не зникло. */
  return (
    <p className="paybox paybox--fail">
      <b>{t('pay.failed', lang)}</b>
      {why ? <span className="paybox__why">{why}</span> : null}
      <span>{t('pay.failedNext', lang)}{safe ? ' ' + t('giftpay.safe', lang) : ''}</span>
    </p>
  );
}
