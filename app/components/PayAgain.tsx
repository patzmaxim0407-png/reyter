'use client';

import { useEffect, useRef, useState } from 'react';
import { auth, loadNotifySettings } from '@/lib/firebase';
import { invoiceOf, isPaid, orderPaid, payCreate, payStatus, rememberInvoice } from '@/lib/pay';
import { giftReasonKey, payAgainInput, payAgainVerdict, type PayAgainOrder } from '@/lib/gift-checkout';
import { uah } from '@/lib/catalog';
import { t } from '@/lib/i18n';
import type { Lang } from '@/lib/types';

/* ============================================================
   Оплатити ще раз
   ------------------------------------------------------------
   Оплата зривається частіше, ніж здається: не пройшла картка,
   закінчився строк рахунку, людина просто передумала й повернулась
   назад. Досі це був глухий кут — кошик уже порожній, а замовлення
   висить неоплаченим, і зробити з ним нічого не можна.

   Тепер кнопка є скрізь, де покупець може про це згадати: на
   сторінці оформлення, куди він повертається кнопкою «назад», і
   в кабінеті, у списку своїх замовлень.

   Рахунок, який ще живий, відкриваємо той самий: у Monobank
   адреса сторінки оплати — це просто його номер. Виставляти
   новий, поки чинний старий, означало б залишити два живі
   посилання, а за ними можна заплатити двічі.
   ============================================================ */

export default function PayAgain({
  order,
  invoiceId,
  lang,
  small,
  closed
}: {
  /** Що саме оплачується. Цін тут немає — їх бере воркер. */
  order: PayAgainOrder;
  /** Рахунок, який магазин вважає чинним (з бази). Може
   *  відрізнятися від того, що памʼятає браузер: менеджер міг
   *  виставити новий і надіслати листом. */
  invoiceId?: string;
  lang: Lang;
  /** У списку замовлень кнопка менша й без пояснень. */
  small?: boolean;
  /** Скасоване замовлення: стан оплати показуємо, а платити за
   *  нього не пропонуємо — це було б запрошенням до помилки. */
  closed?: boolean;
}) {
  const { num, gift, buy } = order;
  const [state, setState] = useState<'check' | 'pay' | 'paid' | 'back' | 'busy'>('check');
  const [error, setError] = useState('');
  /* Сплачене самим сертифікатом «оплатою отримано» не назвеш:
     грошей на картку ніхто не слав. */
  const [byGift, setByGift] = useState(false);
  /* Сертифікат відмовив — платити пропонуємо повну суму, але
     тільки окремою кнопкою, на якій ця сума написана. */
  const [noGift, setNoGift] = useState(false);
  /* Рахунок на іншу суму, ніж у картці: чекає на згоду. */
  const [asked, setAsked] = useState<{ invoiceId: string; amount: number } | null>(null);
  /* Виставлені, але не показані рахунки: наступний їх погасить. */
  const unused = useRef<string[]>([]);

  /* Стан оплати міняється не в цій вкладці: покупець платить у
     банку в сусідньому вікні, менеджер повертає кошти зі своєї
     адмінки. Тому перепитуємо самі — щохвилини, поки вкладка на
     очах, і одразу щойно людина до неї повернулась. Доти напис
     стояв той, який застали при відкритті сторінки. */
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const again = () => {
      if (!document.hidden) setTick((n) => n + 1);
    };
    const t = setInterval(again, 60_000);
    document.addEventListener('visibilitychange', again);
    window.addEventListener('focus', again);
    return () => {
      clearInterval(t);
      document.removeEventListener('visibilitychange', again);
      window.removeEventListener('focus', again);
    };
  }, []);

  useEffect(() => {
    let alive = true;
    void (async () => {
      /* Дивимось обидва: той, що памʼятає браузер, і той, що
         магазин вважає чинним. Оплачений хоч один — платити
         більше нема за що. */
      const list = [...new Set([invoiceId || '', invoiceOf(num)].filter(Boolean))];
      /* Повністю закрите сертифікатом рахунку не має взагалі, а
         купівлю могли оплатити з іншого пристрою. */
      if (!list.length && !gift && !buy) {
        if (alive) setState('pay');
        return;
      }

      const settings = (await loadNotifySettings()) as { workerUrl?: string } | null;
      const url = String(settings?.workerUrl || '');

      /* Питаємо про замовлення, а не про рахунок: платити могли за
         посиланням, якого цей браузер ніколи не бачив. */
      const byOrder = await orderPaid(url, num);
      if (!alive) return;
      if (byOrder.ok && byOrder.paid) {
        setByGift(!!byOrder.gift && !byOrder.amount);
        setState('paid');
        return;
      }
      if (byOrder.ok && byOrder.refunded) {
        setState('back');
        return;
      }

      let returned = false;
      for (const one of list) {
        const r = await payStatus(url, one);
        if (!alive) return;
        if (r.ok && isPaid(r.state)) {
          setState('paid');
          return;
        }
        // повернення памʼятаємо, але шукаємо далі: за замовлення
        // могли платити двічі, і друга оплата може бути живою
        if (r.ok && r.state === 'reversed') returned = true;
      }
      setState(returned ? 'back' : 'pay');
    })();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [num, invoiceId, tick]);

  /* Оплачено або повернуто — платити більше нема за що, але
     мовчати теж не можна: покупець приходить у кабінет саме щоб
     побачити, що з його грошима. */
  if (state === 'paid') {
    return <span className="paytag paytag--ok">✓ {t(byGift ? 'giftpay.paid' : 'pay.done', lang)}</span>;
  }
  if (state === 'back') {
    return <span className="paytag paytag--back">{t('pay.back', lang)}</span>;
  }

  /* Сума на кнопці: після відмови сертифіката — повна, після
     розбіжності — та, яку назвав банк. */
  const sum = asked ? asked.amount : noGift ? order.total : order.due;

  const open = (id: string, url = 'https://pay.monobank.ua/' + id) => {
    rememberInvoice(num, id);
    window.location.assign(url);
  };

  const go = async () => {
    setState('busy');
    setError('');
    const settings = (await loadNotifySettings()) as { workerUrl?: string } | null;
    const where = String(settings?.workerUrl || '');

    /* Спершу пробуємо чинний рахунок: якщо він ще чекає на
       оплату, нового не треба — і другого живого посилання теж.
       Порядок важливий: спершу той, що магазин надіслав листом. */
    const list = [...new Set([asked?.invoiceId || '', invoiceId || '', invoiceOf(num)].filter(Boolean))];
    for (const one of list) {
      const was = await payStatus(where, one);
      if (was.ok && (was.state === 'created' || was.state === 'processing')) {
        open(one);
        return;
      }
    }

    /* Виставляємо новий — і разом із ним гасимо всі, які знаємо:
       посилання з листа інакше лишилося б робочим, і за замовлення
       можна було б заплатити двічі.

       Без токена воркер не бачить рівня покупця й рахує повну
       ціну: у кабінеті одна сума, у банку — більша. */
    const idToken = (await auth()?.currentUser?.getIdToken().catch(() => '')) || '';
    const previous = [...new Set([...list, ...unused.current])];
    const bill = await payCreate(where, payAgainInput(order, { lang, idToken, previous, skipGift: noGift }));

    const verdict = payAgainVerdict(bill, sum, !!gift && !noGift);
    if (verdict === 'go') {
      open(bill.invoiceId, bill.pageUrl);
      return;
    }

    /* Замовлення вже оплачене — банком чи сертифікатом. Це не
       помилка, а саме те, заради чого перевірка й стоїть.
       Прибираємо кнопку, щоб людина не тиснула її вдруге. */
    if (verdict === 'paid') {
      setByGift(bill.paid && !bill.paidAlready);
      setState('paid');
      return;
    }

    if (bill.ok && bill.invoiceId) unused.current = [bill.invoiceId];
    setAsked(null);
    if (verdict === 'ask') {
      setAsked({ invoiceId: bill.invoiceId, amount: bill.amount });
      setError(t('giftpay.newSum', lang).replace('{sum}', uah(bill.amount, lang)));
    } else if (verdict === 'nogift') {
      const why = giftReasonKey(bill.reason);
      setNoGift(true);
      // технічний збій — не вада сертифіката
      setError(t(why === 'giftpay.offline' ? 'giftpay.notNow' : why, lang));
    } else {
      /* Кнопка, яка мовчки повернулась на місце, виглядає як зламана */
      setError(t(verdict === 'old' ? 'giftpay.notNow' : 'pay.notOpened', lang));
      if (verdict === 'old') setNoGift(true);
    }
    setState('pay');
  };

  const label = noGift
    ? t('giftpay.without', lang).replace('{sum}', uah(sum, lang))
    : asked
      ? t('giftpay.pay', lang).replace('{sum}', uah(sum, lang))
      : t('pay.again', lang);

  const button = (
    <button
      className={'btn btn--primary' + (small ? ' btn--sm' : '')}
      type="button"
      disabled={state === 'busy' || state === 'check'}
      onClick={() => void go()}
    >
      {state === 'busy' ? t('pay.opening', lang) : label}
    </button>
  );

  // скасоване: гроші показали вище, кнопки тут бути не може
  if (closed) return null;

  const trouble = error ? (
    <p className="payagain__error" role="alert">
      {error}
    </p>
  ) : null;

  if (small) return <>{button}{trouble}</>;

  return (
    <div className="payagain">
      <b>{t('pay.pendingTitle', lang).replace('{n}', num)}</b>
      <span>{t(buy ? 'giftpay.buyPending' : 'pay.pendingText', lang)}</span>
      {button}
      {trouble}
    </div>
  );
}
