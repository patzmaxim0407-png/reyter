'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { OrderFate } from '@/lib/account';
import { auth, loadNotifySettings } from '@/lib/firebase';
import { getOrders } from '@/lib/cart';
import { invoiceOf, isPaid, orderPaid, payCreate, payStatus, rememberInvoice } from '@/lib/pay';
import { giftTake, type GiftTaken } from '@/lib/gift-api';
import { giftRefusal, giftTakeRefusal, giftTryPaid, payAgainInput, payAgainVerdict, type PayAgainOrder } from '@/lib/gift-checkout';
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
  onPaid,
  onGone,
  onFate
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
  /** Те саме вже оформлено під іншим номером. */
  onGone?: () => void;
  /** Що з грошима; без відповіді — напевно не знаємо. */
  onFate?: (fate?: OrderFate) => void;
}) {
  const { num, gift, buy } = order;
  /** Карткою платити нічого: лишилось списати з сертифіката. */
  const covered = !!gift && !order.due;
  const [state, setState] = useState<'check' | 'take' | 'mute' | 'pay' | 'paid' | 'back' | 'gone' | 'busy'>('check');
  /* Чи прийняв це замовлення сам цей браузер. Чуже чи покинуте могли
     вже оформити інакше: за нього без натискання не списуємо. */
  const [mine, setMine] = useState(true);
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
    onFate?.('paid');
    giftTryPaid(num);
    if (sum) onPaid?.(sum);
  };

  /** Людина вже оформила це під іншим номером. */
  const moved = () => {
    setState('gone');
    onGone?.();
  };

  /** Замовлення прийнято, а сертифікат відмовив: сказати чому й дати
   *  заплатити карткою. */
  const refused = (r: GiftTaken) => {
    if (r.gone) return moved();
    /* Сервіс мовчить: чи списалось, ніхто не знає. Спитаємо ще раз. */
    if (r.reason === 'off') {
      took.current = false;
      return setState('mute');
    }
    if (r.reason !== 'due') setError(t('giftpay.notTaken', lang) + ' ' + giftTakeRefusal(r, lang));
    if (r.reason === 'empty') setNoGift('also');
    if (r.reason === 'blocked' || r.reason === 'missing' || r.reason === 'back') setNoGift('only');
    setState('pay');
  };

  useEffect(() => {
    let alive = true;
    const own = getOrders().some((o) => o.num === num);
    setMine(own);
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
      if (byOrder.gone) {
        moved();
        return;
      }
      if (byOrder.ok && byOrder.paid) {
        setByGift(!!byOrder.gift && !byOrder.amount);
        // без gift у відповіді — усе заплатили карткою
        done(gift ? { off: byOrder.gift?.off ?? 0, due: byOrder.amount } : undefined);
        return;
      }
      if (byOrder.ok && byOrder.refunded) {
        setState('back');
        onFate?.('back');
        return;
      }

      let returned = false;
      /** Точно не сплачено: відповіли всі, і грошей у дорозі немає. */
      let owed = byOrder.ok;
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
        if (!r.ok || r.state === 'processing') owed = false;
      }
      // стан невідомий: ні списувати, ні казати «не списалось» не можна
      if (covered && !returned && !byOrder.ok) {
        setState('mute');
        return;
      }
      if (!returned && covered && own && !closed && !took.current) {
        took.current = true;
        setState('take');
        const r = await giftTake(url, { orderNum: num, code: gift.code });
        if (!alive) {
          if (r.reason === 'off') took.current = false;
          return;
        }
        if (r.ok) {
          setByGift(true);
          done({ off: r.off, due: 0 });
        } else refused(r);
        return;
      }
      setState(returned ? 'back' : 'pay');
      onFate?.(returned ? 'back' : owed ? 'owed' : undefined);
    })();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [num, invoiceId, tick]);

  /* Оплачено або повернуто — платити більше нема за що, але
     мовчати теж не можна: покупець приходить у кабінет саме щоб
     побачити, що з його грошима. */
  /* Поза кабінетом картки з номером поруч немає: плашка сама каже, про
     яке замовлення мова. */
  const about = <span className="paytag__num">{t('pay.num', lang).replace('{n}', num)}</span>;
  if (state === 'paid') {
    const paid = '✓ ' + t(byGift ? 'giftpay.paid' : 'pay.done', lang);
    if (small) return <span className="paytag paytag--ok">{paid}</span>;
    return (
      <span className="paytag paytag--ok paytag--num">
        <span>{paid}</span> {about}
      </span>
    );
  }
  if (state === 'back') {
    if (small) return <span className="paytag paytag--back">{t('pay.back', lang)}</span>;
    const [before, after] = t('pay.backNum', lang).split('{num}');
    return (
      <span className="paytag paytag--back paytag--num">
        <span>{before}{about}{after}</span>
      </span>
    );
  }

  // скасоване: гроші показали вище, кнопки тут бути не може
  if (closed) return null;

  const box = (line: ReactNode) => 
    small ? (
      <div className="payagain-row">{line}</div>
    ) : (
      <div className="payagain">
        <b>{t('pay.num', lang).replace('{n}', num)}</b>
        {line}
      </div>
    );
  if (state === 'gone') return box(<p className="payagain__note">{t('giftpay.gone', lang)}</p>);
  if (covered && (state === 'check' || state === 'take')) {
    const line = <span className="paytag">{t(state === 'take' ? 'giftpay.taking' : 'giftpay.checkPay', lang)}</span>;
    return small ? line : box(line);
  }
  if (state === 'mute') {
    return box(
      <>
        <p className="payagain__note" role="status">{t('giftpay.mute', lang)}</p>
        <button
          className={'btn btn--ghost' + (small ? ' btn--sm' : '')}
          type="button"
          onClick={() => {
            setState('check');
            setTick((n) => n + 1);
          }}
        >
          {t('giftpay.takeAgain', lang)}
        </button>
      </>
    );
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
    if (verdict === 'gone') {
      moved();
      return;
    }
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
              : covered && error
                ? t('giftpay.takeAgain', lang)
                : covered
                  ? t('giftpay.payBy', lang).replace('{sum}', uah(gift.off, lang))
                  : gift && !mine
                    ? t('giftpay.pay', lang).replace('{sum}', uah(order.due, lang))
                    : t('pay.again', lang)}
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

  const trouble = error ? (
    <p className="payagain__error" role="alert">
      {error}
    </p>
  ) : null;

  /* Поки все гаразд, кнопка стоїть у ряду з іншими. З поясненням
     вона забирає рядок собі: інакше текст опинявся під «Повторити»
     й читався як відповідь на неї. */
  const doubt = gift && !mine ? <p className="payagain__note">{t('giftpay.unfinished', lang)}</p> : null;
  if (small) return trouble || doubt ? <div className="payagain-row">{button}{trouble}{doubt}</div> : button;

  return (
    <div className="payagain">
      <b>{t('pay.pendingTitle', lang).replace('{n}', num)}</b>
      {doubt ?? (covered && error ? null : <span>{t(buy ? 'giftpay.buyPending' : 'pay.pendingText', lang)}</span>)}
      {covered ? trouble : null}
      {button}
      {covered ? null : trouble}
    </div>
  );
}
