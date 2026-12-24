'use client';

import { useEffect, useRef, useState } from 'react';
import { auth, loadNotifySettings } from '@/lib/firebase';
import { invoiceOf, isPaid, orderPaid, payCreate, payStatus, rememberInvoice } from '@/lib/pay';
import { giftTake, type GiftTaken } from '@/lib/gift-api';
import { giftRefusal, giftTakeRefusal, payAgainInput, payAgainVerdict, type PayAgainOrder } from '@/lib/gift-checkout';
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
  closed,
  onPaid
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
  /** Замовлення із сертифікатом оплачено. Числа — з реєстру: у
   *  документі лишились ті, що були при оформленні. */
  onPaid?: (sum: { off: number; due: number }) => void;
}) {
  const { num, gift, buy } = order;
  /** Карткою платити нічого: лишилось списати з сертифіката. */
  const covered = !!gift && !order.due;
  const [state, setState] = useState<'check' | 'pay' | 'paid' | 'back' | 'busy'>('check');
  const [error, setError] = useState('');
  /* Сплачене самим сертифікатом «оплатою отримано» не назвеш:
     грошей на картку ніхто не слав. */
  const [byGift, setByGift] = useState(false);
  /* Сертифікат відмовив — повну суму пропонуємо окремою кнопкою, на
     якій вона написана. 'also' — відмова тимчасова: спробувати із
     сертифікатом ще раз теж можна. */
  const [noGift, setNoGift] = useState<'' | 'also' | 'only'>('');
  /* Рахунок на іншу суму, ніж у картці: чекає на згоду. full —
     виставлений без сертифіката. */
  const [asked, setAsked] = useState<{ invoiceId: string; amount: number; full: boolean } | null>(null);
  /* Сам списувати пробуємо раз: далі людина вже вирішує, чим
     платити, і списання навздогін узяло б гроші двічі. */
  const took = useRef(false);
  /** Скільки з сертифіката людина погодилась віддати, якщо не те, що
   *  в замовленні. */
  const agreed = useRef<number | null>(null);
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

  /** Скільки з чого взято — власникові картки. */
  const done = (sum?: { off: number; due: number }) => {
    setState('paid');
    if (sum) onPaid?.(sum);
  };

  /** Замовлення прийнято, а сертифікат відмовив: сказати чому й дати
   *  заплатити карткою. */
  const refused = (r: GiftTaken) => {
    if (r.reason !== 'due') setError(t('giftpay.notTaken', lang) + ' ' + giftTakeRefusal(r, lang));
    if (r.reason === 'empty') setNoGift('also');
    if (r.reason === 'blocked' || r.reason === 'missing' || r.reason === 'back') setNoGift('only');
    setState('pay');
  };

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
        // без gift у відповіді — усе заплатили карткою
        done(gift ? { off: byOrder.gift?.off ?? 0, due: byOrder.amount } : undefined);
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
          done();
          return;
        }
        // повернення памʼятаємо, але шукаємо далі: за замовлення
        // могли платити двічі, і друга оплата може бути живою
        if (r.ok && r.state === 'reversed') returned = true;
      }
      if (!returned && covered && !closed && !took.current) {
        took.current = true;
        const r = await giftTake(url, { orderNum: num, code: gift.code });
        // не відповів — спробуємо й наступної хвилини
        if (r.reason === 'off') took.current = false;
        if (!alive) return;
        if (r.ok) {
          setByGift(true);
          done({ off: r.off, due: 0 });
        } else refused(r);
        return;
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

  const open = (id: string, url = 'https://pay.monobank.ua/' + id) => {
    rememberInvoice(num, id);
    window.location.assign(url);
  };

  const go = async (full = false) => {
    const mine = asked?.full === full ? asked : null;
    /* Сума, яку людина бачила перед натисканням. */
    const seen = mine ? mine.amount : full ? order.total : order.due;

    took.current = true;
    setState('busy');
    setError('');
    const settings = (await loadNotifySettings()) as { workerUrl?: string } | null;
    const where = String(settings?.workerUrl || '');

    /* Спершу пробуємо чинний рахунок: якщо він ще чекає на
       оплату, нового не треба — і другого живого посилання теж.
       Порядок важливий: спершу той, що магазин надіслав листом. */
    const list = [...new Set([invoiceId || '', invoiceOf(num)].filter(Boolean))];
    /* Без сертифіката старі рахунки не годяться: вони на доплату, а
       на кнопці повна сума. */
    for (const one of [mine?.invoiceId || '', ...(full ? [] : list)].filter(Boolean)) {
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
    const bill = await payCreate(where, payAgainInput(order, { lang, idToken, previous, skipGift: full }));

    const verdict = payAgainVerdict(bill, seen, !!gift && !full);
    if (verdict === 'go') {
      open(bill.invoiceId, bill.pageUrl);
      return;
    }

    /* Замовлення вже оплачене — банком чи сертифікатом. Це не
       помилка, а саме те, заради чого перевірка й стоїть.
       Прибираємо кнопку, щоб людина не тиснула її вдруге. */
    if (verdict === 'paid') {
      setByGift(bill.paid && !bill.paidAlready);
      done(bill.paid && bill.gift ? { off: bill.gift.off, due: 0 } : undefined);
      return;
    }

    if (verdict === 'take' && gift) {
      /* Ціна в каталозі могла змінитись: інше число, ніж у замовленні,
         списуємо лише після згоди. */
      const off = bill.gift?.off ?? 0;
      if (off !== (agreed.current ?? gift.off)) {
        agreed.current = off;
        setError(t('giftpay.changed', lang).replace('{off}', uah(off, lang)).replace('{due}', uah(0, lang)));
        setState('pay');
        return;
      }
      const r = await giftTake(where, { orderNum: num, code: gift.code });
      if (r.ok) {
        setNoGift('');
        setByGift(true);
        done({ off: r.off, due: 0 });
      } else refused(r);
      return;
    }

    if (bill.ok && bill.invoiceId) unused.current = [bill.invoiceId];
    setAsked(null);
    if (verdict === 'ask') {
      setAsked({ invoiceId: bill.invoiceId, amount: bill.amount, full });
      /* Списання, яке зробив менеджер, у замовленні не записане —
         пояснюємо, звідки взялась менша сума. */
      const card = bill.gift?.off && !gift ? `${t('giftpay.row', lang)} −${uah(bill.gift.off, lang)}. ` : '';
      setError(card + t('giftpay.newSum', lang).replace('{sum}', uah(bill.amount, lang)));
    } else if (verdict === 'nogift') {
      setNoGift(bill.reason === 'empty' ? 'also' : 'only');
      setError(giftRefusal(bill, lang));
    } else if (verdict === 'old') {
      setNoGift('also');
      setError(t('giftpay.notNow', lang));
    } else {
      /* Кнопка, яка мовчки повернулась на місце, виглядає як зламана */
      setError(bill.giftError ? giftRefusal(bill, lang) : t('pay.notOpened', lang));
    }
    setState('pay');
  };

  const wait = state === 'busy' || state === 'check';
  const size = small ? ' btn--sm' : '';
  const button = (
    <>
      {noGift === 'only' ? null : (
        <button className={'btn btn--primary' + size} type="button" disabled={wait} onClick={() => void go()}>
          {state === 'busy'
            ? t(covered && !asked ? 'giftpay.taking' : 'pay.opening', lang)
            : asked && !asked.full
              ? t('giftpay.pay', lang).replace('{sum}', uah(asked.amount, lang))
              : t(covered && error ? 'giftpay.takeAgain' : 'pay.again', lang)}
        </button>
      )}
      {noGift ? (
        <button
          className={'btn ' + (noGift === 'only' ? 'btn--primary' : 'btn--ghost') + size}
          type="button"
          disabled={wait}
          onClick={() => void go(true)}
        >
          {state === 'busy' && noGift === 'only'
            ? t('pay.opening', lang)
            : t('giftpay.without', lang).replace('{sum}', uah(asked?.full ? asked.amount : order.total, lang))}
        </button>
      ) : null}
    </>
  );

  // скасоване: гроші показали вище, кнопки тут бути не може
  if (closed) return null;

  if (state === 'check' && covered && !error) {
    return <span className="paytag">{t('giftpay.taking', lang)}</span>;
  }

  const trouble = error ? (
    <p className="payagain__error" role="alert">
      {error}
    </p>
  ) : null;

  /* Поки все гаразд, кнопка стоїть у ряду з іншими. З поясненням
     вона забирає рядок собі: інакше текст опинявся під «Повторити»
     й читався як відповідь на неї. */
  if (small) return trouble ? <div className="payagain-row">{button}{trouble}</div> : button;

  return (
    <div className="payagain">
      <b>{t('pay.pendingTitle', lang).replace('{n}', num)}</b>
      {covered && error ? null : <span>{t(buy ? 'giftpay.buyPending' : 'pay.pendingText', lang)}</span>}
      {covered ? trouble : null}
      {button}
      {covered ? null : trouble}
    </div>
  );
}
