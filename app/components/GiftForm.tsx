'use client';

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import type { User } from 'firebase/auth';
import AddressFields, { focusAddressField } from './AddressFields';
import GiftPreview from './GiftPreview';
import { useLang } from './LangProvider';
import { useToast } from './Toasts';
import * as cart from '@/lib/cart';
import * as fb from '@/lib/firebase';
import { fromForm, toForm, type AddressForm } from '@/lib/address';
import { fmt, uah } from '@/lib/catalog';
import { quote } from '@/lib/delivery';
import { GIFT_DECLARED, GIFT_FEE, GIFT_MAX, GIFT_MIN, type GiftKind, type GiftVia, type GiftWho } from '@/lib/gift';
import { giftAgain, giftCreate, type GiftCreateReason } from '@/lib/gift-api';
import { lastBuy, readDraft, saveDraft, saveLast, type GiftLast } from '@/lib/gift-draft';
import {
  EMPTY_GIFT,
  GIFT_NAME_MAX,
  giftAddress,
  giftAmountDelete,
  giftAmountLeft,
  giftAmountTyped,
  giftAt,
  giftCaretAt,
  giftCaretMark,
  giftForget,
  giftGate,
  giftOrder,
  giftProblems,
  giftRefusedAt,
  giftRequest,
  giftSame,
  giftShipNow,
  giftStamp,
  giftSum,
  type GiftField,
  type GiftForm as Form,
  type GiftTariff
} from '@/lib/gift-form';
import { t as ui } from '@/lib/i18n';
import { metaBrowserContext } from '@/lib/meta';
import { orderPlaced } from '@/lib/notify';
import { MESSENGERS, orderNumber, type Order } from '@/lib/order';
import { orderPaid, payStatus, rememberInvoice } from '@/lib/pay';
import { trackCreate, trackKey } from '@/lib/track';

/* ============================================================
   Купівля сертифіката
   ------------------------------------------------------------
   Правила — у lib/gift-form.ts, тут розмітка й порядок дій:
   перевірити → рахунок у воркера → замовлення в базу → лист і
   Telegram → сторінка банку. Кошика й промокоду не торкаємось.
   ============================================================ */

/** Рахунок банку живе пів години — далі адреса нікуди не веде. */
const BILL_LIFE = 25 * 60_000;
/** Воркер не відповів. Довше кнопка мовчала б без пояснень. */
const BILL_WAIT = 40_000;

/** Що людина встигла вписати, поки скрипт іще вантажився: форму видно
 *  раніше, ніж вона оживає. Після «назад» і оновлення поля повертає
 *  сам браузер, часом уже оплачені, — там віримо чернетці. */
function early(): Partial<Form> {
  const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
  if (nav?.type !== 'navigate') return {};
  const out: Partial<Form> = {};
  const typed: [keyof Form & ('amount' | 'toName' | 'name' | 'phone' | 'email' | 'comment'), string][] = [
    ['amount', 'giftAmount'], ['toName', 'giftToName'], ['name', 'giftName'],
    ['phone', 'giftPhone'], ['email', 'giftEmail'], ['comment', 'giftComment']
  ];
  for (const [key, id] of typed) {
    const v = (document.getElementById(id) as HTMLInputElement | null)?.value;
    if (v) out[key] = key === 'amount' ? giftAmountTyped('', v) : v;
  }
  // перемикачі — у тому порядку, в якому їх намальовано
  const second = (name: string) => (document.getElementsByName(name)[1] as HTMLInputElement | undefined)?.checked;
  if (second('gift-kind')) out.kind = 'online';
  if (second('gift-who')) out.who = 'other';
  if (second('gift-ship')) out.payShip = 'now';
  return out;
}

/** Не чекати довше, ніж варто: далі людину чекає банк. */
function within<T>(ms: number, work: Promise<T>, other: T): Promise<T> {
  return Promise.race([work.catch(() => other), new Promise<T>((r) => setTimeout(() => r(other), ms))]);
}

const newNumber = () => orderNumber(new Date(), undefined, { prefix: 'G-', digits: 5 });
/** Повідомлення читає власник — воно завжди українською. */
const uk = (k: string) => ui(k, 'uk');

const FIELD_AT: Readonly<Record<GiftField, string>> = {
  amount: 'giftAmount',
  toName: 'giftToName',
  name: 'giftName',
  phone: 'giftPhone',
  email: 'giftEmail',
  receiverName: 'giftReceiverName',
  receiverPhone: 'giftReceiverPhone',
  city: 'giftCity',
  branch: 'giftBranch',
  atEmail: 'giftAtEmail',
  atPhone: 'giftAtPhone'
};

const REASON: Readonly<Record<GiftCreateReason, string>> = {
  '': 'gift.fail',
  num: 'gift.fail',
  nominal: 'gift.failField',
  name: 'gift.failField',
  contact: 'gift.failContact',
  shipping: 'gift.fail',
  often: 'gift.failOften',
  bank: 'gift.failBank',
  off: 'gift.failOff'
};

/* Підпис, поле, підказка й помилка — завжди в тому самому порядку
   і привʼязані одне до одного для читалок екрана. live —
   людина ще тільки заповнює: фокус уже в наступному полі, і про «від
   550 грн» їй скаже лише оголошення. Після «Оплатити» фокус сам іде в
   перше хибне поле, помилка читається разом із ним, а шість оголошень
   поспіль перебили б і її. */
function Field({
  id,
  label,
  hint,
  error,
  live,
  children
}: {
  id: string;
  label: string;
  hint?: string;
  error?: string;
  live?: boolean;
  children(a11y: { id: string; className?: string; 'aria-invalid': boolean; 'aria-describedby'?: string }): ReactNode;
}) {
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {children({
        id,
        className: error ? 'is-invalid' : undefined,
        'aria-invalid': !!error,
        'aria-describedby': error ? id + 'Err' : hint ? id + 'Hint' : undefined
      })}
      {error ? (
        // key: інакше React перепише підказку, а не вставить оголошення
        <p key="err" className="gift-err" id={id + 'Err'} role={live ? 'alert' : undefined}>{error}</p>
      ) : hint ? (
        <p key="hint" className="field__hint" id={id + 'Hint'}>{hint}</p>
      ) : null}
    </div>
  );
}

function Pick<T extends string>({
  name,
  label,
  value,
  options,
  onPick
}: {
  name: string;
  label: string;
  value: T;
  options: { id: T; title: string; note: string; price?: string }[];
  onPick(id: T): void;
}) {
  return (
    <div className="gift-picks" role="radiogroup" aria-label={label}>
      {options.map((o) => (
        <label className="gift-pick" key={o.id}>
          <input type="radio" name={name} checked={value === o.id} onChange={() => onPick(o.id)} />
          <span className="gift-pick__title">{o.title}</span>
          {o.price ? <span className="gift-pick__price">{o.price}</span> : null}
          <span className="gift-pick__note">{o.note}</span>
        </label>
      ))}
    </div>
  );
}

export default function GiftForm() {
  const { t, lang } = useLang();
  const toast = useToast();
  const router = useRouter();
  const [f, setForm] = useState<Form>(EMPTY_GIFT);
  const [ready, setReady] = useState(false);
  const [user, setUser] = useState<User | null>(null);
  /* Помилка зʼявляється, коли з поля пішли або спробували
     оплатити, — а не на першій набраній цифрі. */
  const [left, setLeft] = useState<Partial<Record<GiftField, true>>>({});
  const [tried, setTried] = useState(false);
  const [refused, setRefused] = useState<{ field: GiftField | ''; text: string } | null>(null);
  const [tariff, setTariff] = useState<GiftTariff>({ state: 'none' });
  const [again, setAgain] = useState(0);
  const [sending, setSending] = useState(false);
  const lock = useRef(false);
  /* Номер спроби, яка ще не вдалась: відповідь могла загубитись у
     дорозі, і повтор із тим самим номером не заведе другої купівлі. */
  const num = useRef('');

  const set = (patch: Partial<Form>) => {
    setRefused(null);
    setForm((v) => ({ ...v, ...patch }));
  };
  const leave = (field: GiftField) => setLeft((v) => (v[field] ? v : { ...v, [field]: true }));

  /** Останню купівлю могли оплатити в іншому вікні чи в застосунку
   *  банку, і /thanks у цій вкладці не відкривалась. */
  async function forgetPaid(was: Form) {
    const last = lastBuy();
    if (!last) return;
    const settings = (await fb.loadNotifySettings()) as { workerUrl?: string } | null;
    const r = await orderPaid(String(settings?.workerUrl || ''), last.num);
    // саме оформлюють — про сплачене скаже сам воркер
    if (!r.ok || !r.paid || lock.current || lastBuy()?.num !== last.num) return;
    saveLast(null);
    setForm((v) => giftForget(v, last.form ?? was));
    setTried(false);
    setLeft({});
    toast(t('gift.fresh'));
  }

  /* Профіль і чернетка — після монтування: сервер сховища не
     бачить, і перший кадр мусить збігтися з його розміткою. */
  useEffect(() => {
    const p = cart.getProfile();
    const mine = toForm(p);
    const was = readDraft({
      ...EMPTY_GIFT,
      name: String(p.name || ''),
      phone: String(p.phone || ''),
      email: String(p.email || ''),
      mine: mine.carrier === 'np' ? mine : EMPTY_GIFT.mine
    });
    setForm({ ...was, ...early() });
    setReady(true);
    void forgetPaid(was);
    // лише на вході: далі форма живе своїм життям
  }, []);

  useEffect(() => {
    if (ready) saveDraft(f);
  }, [ready, f]);

  /* Пошта залогіненого — лише акаунтна: чужу правила бази
     відхиляють разом з усім замовленням. */
  useEffect(
    () =>
      fb.watchAuth((u) => {
        setUser(u);
        if (!u) return;
        setForm((v) => ({ ...v, name: v.name || u.displayName || '', email: u.email || v.email }));
      }),
    []
  );

  /* «Назад» із банку повертає сторінку з памʼяті такою, якою її
     лишили, — із заблокованою кнопкою. */
  useEffect(() => {
    const back = (e: PageTransitionEvent) => {
      if (!e.persisted) return;
      lock.current = false;
      setSending(false);
      // могли повернутись аж від подяки, а вона вже все стерла
      const was = readDraft();
      setForm((v) => readDraft(v));
      void forgetPaid(was);
    };
    window.addEventListener('pageshow', back);
    return () => window.removeEventListener('pageshow', back);
  }, []);

  /* ---------- Доставка ---------- */

  const addr = giftAddress(f);
  const cityRef = f.kind === 'print' ? addr.cityRef : '';
  const postomat = /поштомат|postomat/i.test(addr.branch);

  useEffect(() => {
    if (!cityRef) {
      setTariff({ state: 'none' });
      return;
    }
    let alive = true;
    setTariff({ state: 'wait' });
    /* free: false — сертифікат безкоштовно не возимо, хоч би яка
       сума на ньому стояла. */
    void within(
      10_000,
      quote({ carrier: 'np', cityRef, postomat, declared: GIFT_DECLARED, free: false }),
      null
    ).then((q) => {
      if (!alive) return;
      setTariff(q && !q.unknown && q.cost > 0 ? { state: 'ok', cost: q.cost, estimate: q.estimate } : { state: 'failed' });
    });
    return () => {
      alive = false;
    };
  }, [cityRef, postomat, again]);

  const sum = giftSum(f, tariff);
  const gate = giftGate(f, tariff);
  const shipNow = giftShipNow(f);
  const problems = giftProblems(f);

  const say = (key: string) => t(key).replace('{min}', fmt(GIFT_MIN)).replace('{max}', fmt(GIFT_MAX));
  const err = (field: GiftField): string => {
    if (refused?.field === field) return refused.text;
    const p = tried || left[field] ? problems.find((x) => x.field === field) : undefined;
    return p ? say(p.key) : '';
  };

  function focus(field: GiftField) {
    // поле могло щойно зʼявитись — чекаємо, доки його намалюють
    requestAnimationFrame(() => {
      if (field === 'city' || field === 'branch') return focusAddressField('gift', field);
      const el = document.getElementById(FIELD_AT[field]);
      el?.focus({ preventScroll: true });
      const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      el?.scrollIntoView({ behavior: calm ? 'auto' : 'smooth', block: 'center' });
    });
  }

  function refuse(bill: { reason: GiftCreateReason; error: string }) {
    const field = giftRefusedAt(f, bill.reason);
    /* Там, де справа в самій формі, воркер пояснює точніше за нас,
       але українською; англійській сторінці кажемо своїми словами. */
    const his = lang === 'uk' && bill.error && (field || bill.reason === 'contact');
    setRefused({ field, text: his ? bill.error : t(field ? 'gift.failField' : REASON[bill.reason]) });
    if (field) focus(field);
  }

  /** Та сама форма, за яку вже водили в банк: нової купівлі не
   *  заводимо, а питаємо рахунок за тим самим номером. */
  async function payLast(url: string, last: GiftLast): Promise<'gone' | 'paid' | 'new' | 'fail'> {
    const bill = await within(BILL_WAIT, giftAgain(url, { orderNum: last.num, invoiceId: last.invoiceId, lang }), null);
    if (bill?.paidAlready) return 'paid';
    if (bill?.ok) {
      if (bill.invoiceId) rememberInvoice(last.num, bill.invoiceId);
      saveLast({ ...last, invoiceId: bill.invoiceId, pageUrl: bill.pageUrl, at: Date.now() });
      window.location.assign(bill.pageUrl);
      return 'gone';
    }
    /* Воркер мовчить або сам не дізнався, що з рахунком ('off') —
       старого ніхто не гасив, і заплатити за ним можна. Для решти
       причин він уже не живий. */
    const why = bill?.reason ?? '';
    if ((!why || why === 'off') && last.pageUrl && Date.now() - last.at < BILL_LIFE) {
      window.location.assign(last.pageUrl);
      return 'gone';
    }
    // за цим номером рахунку вже не дістати ніколи — лише нова купівля
    if (why === 'num') return 'new';
    refuse({ reason: why, error: '' });
    return 'fail';
  }

  /** За купівлю вже заплатили або саме платять. Другого рахунку не
   *  треба: /thanks сама дочекається грошей — і лише тоді зітре
   *  чернетку, бо оплата ще може й не пройти. */
  function paid(orderNum: string, stamp: string) {
    num.current = '';
    const last = lastBuy();
    if (last?.num !== orderNum) saveLast({ stamp, num: orderNum, invoiceId: '', pageUrl: '', at: Date.now(), form: f });
    toast(t('gift.already'));
    router.push((lang === 'en' ? '/en' : '') + '/thanks?num=' + encodeURIComponent(orderNum));
  }

  /** Усе, що після рахунку. Тут ніщо не має права спинити людину:
   *  воркер уже знає про купівлю. Але й кинути запити напризволяще
   *  не можна: перехід у банк обриває все, що ще в дорозі. */
  async function record(url: string, order: Order) {
    const key = await trackKey(order.num, order.customer.phone).catch(() => '');
    /* Без звʼязку Firestore не відмовляє, а чекає вічно — тому з
       межею. undefined — не встигла: замовлення дійде, щойно
       зʼявиться звʼязок. null — відмовила. */
    const id = await within<string | null | undefined>(8000, fb.createOrder(order, { trackKey: key, lang }), undefined);

    const mine = cart.getOrders();
    mine.unshift({ ...order, _id: id ?? null, trackKey: key } as never);
    cart.saveOrders(mine.slice(0, 50));

    /* У профіль — лише про самого покупця. Адресу тільки свою й
       тільки в порожній: чужа поїхала б з наступним замовленням. */
    const was = cart.getProfile();
    const profile = {
      ...was,
      name: order.customer.name,
      phone: order.customer.phone,
      email: order.customer.email,
      ...(f.kind === 'print' && f.who === 'self' && !was.city && !was.intl ? fromForm(f.mine) : {})
    };
    cart.saveProfile(profile);

    /* База мовчить — відстеження стає в ту саму чергу, що й замовлення,
       але людину заради нього вже не тримаємо. */
    const track = id !== null && key ? trackCreate({ ...order, status: 'new', trackKey: key }) : null;
    await within(
      1500,
      Promise.allSettled([
        id ? track : null,
        orderPlaced({ workerUrl: url }, order, lang, uk),
        user ? fb.saveCloudProfile(user.uid, user.email ?? '', profile) : null
      ]).then(() => true),
      false
    );
  }

  async function submit() {
    if (lock.current) return;
    setTried(true);
    setRefused(null);
    if (!ready) return;
    if (problems.length) return focus(problems[0].field);
    if (gate !== 'pay') return;

    lock.current = true;
    setSending(true);
    let leaving = false;
    try {
      const settings = (await fb.loadNotifySettings()) as { workerUrl?: string } | null;
      const url = String(settings?.workerUrl || '');

      if (!num.current) num.current = newNumber();
      let ask = giftRequest(f, num.current, tariff, lang);
      const stamp = giftStamp(ask);

      const last = lastBuy();
      const same = !!last && (last.stamp === stamp || (!!last.form && giftSame(last.form, f)));
      if (last && (last.stamp === stamp || (last.told && same))) {
        const how = await payLast(url, last);
        if (how === 'gone') {
          leaving = true;
          return;
        }
        if (how === 'paid') return paid(last.num, stamp);
        if (how === 'fail') return;
      }

      /* Форму змінили після рахунку: попередній гасне, інакше живі
         обидва, і зі старої вкладки банку легко заплатити вдруге. */
      /* Купує собі, увійшовши, — сертифікат одразу ляже в кабінет. Не
         дали токена за дві секунди — продаємо без нього. */
      const idToken = user && f.who === 'self' ? await within(2000, user.getIdToken().catch(() => ''), '') : '';
      /* Сказали «уже платили», а платіж тим часом не пройшов — старий
         рахунок живий, і його треба погасити, як завжди. */
      const paying = last?.told ? await within(4000, payStatus(url, last.invoiceId), null) : null;
      const dead = !last?.told || (!!paying?.ok && ['failure', 'created'].includes(paying.state));
      const more = {
        meta: metaBrowserContext(),
        ...(idToken ? { idToken } : {}),
        ...(last?.invoiceId && dead ? { replaces: { orderNum: last.num, invoiceId: last.invoiceId } } : {})
      };
      const create = () => within(BILL_WAIT, giftCreate(url, { ...ask, ...more }), null);
      let bill = await create();
      for (let i = 1; i < 3 && bill?.reason === 'num'; i++) {
        num.current = newNumber();
        ask = { ...ask, orderNum: num.current };
        bill = await create();
      }
      if (!bill) return refuse({ reason: '', error: '' });
      if (bill.paidAlready) {
        if (!last || same || bill.orderNum !== last.num) return paid(bill.orderNum, stamp);
        /* Заплатили за попередню, а форма вже інша: на її подяці
           людина вирішила б, що правку враховано або куплено й другий.
           Вписаного не чіпаємо. last теж: повернуть форму, як була, —
           другого рахунку за той самий подарунок не буде. */
        saveLast({ ...last, told: true });
        setRefused({ field: '', text: t('gift.paidBefore').replace('{num}', last.num) });
        return;
      }
      if (!bill.ok) {
        if (bill.reason === 'num') num.current = '';
        refuse(bill);
        return;
      }

      const order = giftOrder({
        f,
        num: ask.orderNum,
        tariff,
        fee: bill.fee,
        invoiceId: bill.invoiceId,
        now: new Date(),
        lang,
        t: uk
      });
      num.current = '';
      if (bill.invoiceId) rememberInvoice(order.num, bill.invoiceId);
      saveLast({ stamp, num: order.num, invoiceId: bill.invoiceId, pageUrl: bill.pageUrl, at: Date.now(), form: f });
      await record(url, order).catch(() => {});

      leaving = true;
      window.location.assign(bill.pageUrl);
    } catch {
      setRefused({ field: '', text: t('gift.fail') });
    } finally {
      const free = () => {
        lock.current = false;
        setSending(false);
      };
      /* Ведемо в банк — кнопку тримаємо, щоб не блимнула живою.
         Перехід скасували — за кілька секунд оживе сама. */
      if (leaving) setTimeout(free, 8000);
      else free();
    }
  }

  /* Поки надсилали, кнопка була вимкнена, і браузер зняв із неї фокус:
     Enter нічого не робив, а Tab вів у підвал. Повертаємо, якщо фокус
     не пішов у хибне поле. */
  const payRef = useRef<HTMLButtonElement>(null);
  const sent = useRef(false);
  useEffect(() => {
    if (sending) {
      sent.current = true;
      return;
    }
    if (!sent.current) return;
    sent.current = false;
    const frame = requestAnimationFrame(() => {
      const at = document.activeElement;
      if (!at || at === document.body) payRef.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [sending]);

  /* ---------- Поле суми ----------
     Пробіли тисяч зсувають курсор, і React ставив би його в кінець:
     повертаємо за тою ж кількістю знаків ліворуч. Без залежностей
     навмисно: стерли сам пробіл — сума та сама, а курсор утік. */
  const amountRef = useRef<HTMLInputElement>(null);
  const caret = useRef<number | null>(null);
  useLayoutEffect(() => {
    const el = amountRef.current;
    const mark = caret.current;
    caret.current = null;
    if (!el || mark === null || document.activeElement !== el) return;
    const at = giftCaretAt(el.value, mark);
    el.setSelectionRange(at, at);
  });

  const setAddr = (patch: Partial<AddressForm>) => {
    setRefused(null);
    setForm((v) =>
      v.who === 'other' ? { ...v, theirs: { ...v.theirs, ...patch } } : { ...v, mine: { ...v.mine, ...patch } }
    );
  };

  const tariffText =
    tariff.state === 'ok' ? uah(tariff.cost, lang) : tariff.state === 'wait' ? t('gift.shipCounting') : '';
  const at = giftAt(f);
  const addrErr = err('city') || err('branch');
  const messenger = f.via !== 'email';

  return (
    <div className="gift-grid">
      <aside className="gift-side">
        <GiftPreview amount={f.amount} name={f.toName} />
      </aside>

      <form
        className="checkout-form gift-form"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <section className="cosec">
          <h2 className="cosec__head"><span className="cosec__num">1</span>{t('gift.step1')}</h2>
          <div className="cosec__body form-grid">
            <Pick<GiftKind>
              name="gift-kind"
              label={t('gift.kindLabel')}
              value={f.kind}
              onPick={(kind) => set({ kind })}
              options={[
                { id: 'print', title: t('gift.kindPrint'), note: t('gift.printNote'), price: '+' + uah(GIFT_FEE.print, lang) },
                { id: 'online', title: t('gift.kindOnline'), note: t('gift.onlineNote'), price: '+' + uah(GIFT_FEE.online, lang) }
              ]}
            />

            <Field id="giftAmount" label={t('gift.amount')} hint={say('gift.amountHint')} error={err('amount')} live={!tried}>
              {(a) => (
                <div className="gift-amount">
                  <input
                    {...a}
                    ref={amountRef}
                    inputMode="numeric"
                    autoComplete="off"
                    value={f.amount}
                    onChange={(e) => {
                      const el = e.target;
                      const at = el.selectionStart ?? 0;
                      const ahead = (e.nativeEvent as InputEvent).inputType === 'deleteContentForward';
                      const raw = ahead ? giftAmountDelete(f.amount, el.value, at) : el.value;
                      caret.current = giftCaretMark(raw, at);
                      set({ amount: giftAmountTyped(f.amount, raw) });
                    }}
                    onBlur={() => {
                      set({ amount: giftAmountLeft(f.amount) });
                      if (f.amount) leave('amount');
                    }}
                  />
                  <span aria-hidden="true">{t('gift.currency')}</span>
                </div>
              )}
            </Field>

            <Field
              id="giftToName"
              label={t('gift.toName')}
              hint={t(f.kind === 'print' ? 'gift.toNameHint' : 'gift.toNameHintOnline')}
              error={err('toName')}
              live={!tried}
            >
              {(a) => (
                <input
                  {...a}
                  autoComplete="off"
                  maxLength={GIFT_NAME_MAX}
                  placeholder={t('gift.toNamePh')}
                  value={f.toName}
                  onChange={(e) => set({ toName: e.target.value })}
                />
              )}
            </Field>
          </div>
        </section>

        <section className="cosec">
          <h2 className="cosec__head"><span className="cosec__num">2</span>{t('gift.step2')}</h2>
          <div className="cosec__body form-grid">
            <Field id="giftName" label={t('gift.buyerName')} error={err('name')} live={!tried}>
              {(a) => (
                <input {...a} autoComplete="name" value={f.name} onChange={(e) => set({ name: e.target.value })} />
              )}
            </Field>
            <Field id="giftPhone" label={t('cart.phone')} error={err('phone')} live={!tried}>
              {(a) => (
                <input
                  {...a}
                  type="tel"
                  autoComplete="tel"
                  placeholder="+380..."
                  value={f.phone}
                  onChange={(e) => set({ phone: e.target.value })}
                  onBlur={() => f.phone && leave('phone')}
                />
              )}
            </Field>
            <Field
              id="giftEmail"
              label={t('cart.email')}
              hint={user?.email ? t('cart.emailLocked') : undefined}
              error={err('email')}
              live={!tried}
            >
              {(a) => (
                <input
                  {...a}
                  type="email"
                  autoComplete="email"
                  placeholder="you@example.com"
                  readOnly={!!user?.email}
                  value={f.email}
                  onChange={(e) => set({ email: e.target.value })}
                  onBlur={() => f.email && leave('email')}
                />
              )}
            </Field>
          </div>
        </section>

        <section className="cosec">
          <h2 className="cosec__head"><span className="cosec__num">3</span>{t('gift.step3')}</h2>
          <div className="cosec__body form-grid">
            <Pick<GiftWho>
              name="gift-who"
              label={t('gift.whoLabel')}
              value={f.who}
              onPick={(who) => set({ who })}
              options={[
                { id: 'self', title: t('gift.self'), note: t('gift.selfNote') },
                { id: 'other', title: t('gift.other'), note: t('gift.otherNote') }
              ]}
            />

            {f.kind === 'print' ? (
              <>
                {f.who === 'other' ? (
                  <>
                    <Field id="giftReceiverName" label={t('gift.receiverName')} error={err('receiverName')} live={!tried}>
                      {(a) => (
                        <input
                          {...a}
                          autoComplete="section-receiver name"
                          value={f.receiverName}
                          onChange={(e) => set({ receiverName: e.target.value })}
                          onBlur={() => f.receiverName && leave('receiverName')}
                        />
                      )}
                    </Field>
                    <Field id="giftReceiverPhone" label={t('gift.receiverPhone')} error={err('receiverPhone')} live={!tried}>
                      {(a) => (
                        <input
                          {...a}
                          type="tel"
                          autoComplete="section-receiver tel"
                          placeholder="+380..."
                          value={f.receiverPhone}
                          onChange={(e) => set({ receiverPhone: e.target.value })}
                          onBlur={() => f.receiverPhone && leave('receiverPhone')}
                        />
                      )}
                    </Field>
                  </>
                ) : null}

                <div>
                  {/* key: свій вибір міста в кожного з двох отримувачів */}
                  <AddressFields
                    key={f.who}
                    prefix="gift"
                    only="np"
                    v={addr}
                    set={setAddr}
                    invalid={err('city') ? 'city' : err('branch') ? 'branch' : null}
                    errorId="giftAddrErr"
                  />
                  {addrErr ? <p className="gift-err" id="giftAddrErr">{addrErr}</p> : null}
                </div>

                {f.who === 'self' ? (
                  <fieldset className="ship-pay">
                    <legend>{t('cart.delivery')}{tariffText ? ' · ' + tariffText : ''}</legend>
                    <label>
                      <input type="radio" name="gift-ship" checked={f.payShip === 'later'} onChange={() => set({ payShip: 'later' })} />
                      {t('gift.shipLater')}
                    </label>
                    <label>
                      <input type="radio" name="gift-ship" checked={f.payShip === 'now'} onChange={() => set({ payShip: 'now' })} />
                      {t('gift.shipNow')}
                    </label>
                  </fieldset>
                ) : (
                  <p className="ship-pay__note gift-note">{t('gift.shipOther')}</p>
                )}
              </>
            ) : (
              <>
                <div className="field">
                  <span className="gift-label" id="giftVia">{t('gift.viaLabel')}</span>
                  <div className="ochips" role="radiogroup" aria-labelledby="giftVia">
                    {[{ id: 'email', title: t('gift.viaEmail') }, ...MESSENGERS].map((m) => (
                      <label className={'ochip ochip--' + m.id} key={m.id}>
                        <input
                          type="radio"
                          name="gift-via"
                          checked={f.via === m.id}
                          onChange={() => set({ via: m.id as GiftVia })}
                        />
                        <span>{m.title}</span>
                      </label>
                    ))}
                  </div>
                </div>

                {f.who === 'self' ? (
                  <p className="ship-pay__note gift-note">
                    {at ? t('gift.selfTo').replace('{at}', at) : t(messenger ? 'gift.selfPhone' : 'gift.selfEmail')}
                  </p>
                ) : messenger ? (
                  <Field
                    key="phone"
                    id="giftAtPhone"
                    label={t(f.via === 'telegram' ? 'gift.atTelegram' : 'gift.atPhone')}
                    error={err('atPhone')}
                    live={!tried}
                  >
                    {(a) => (
                      <input
                        {...a}
                        type={f.via === 'telegram' ? 'text' : 'tel'}
                        autoComplete="section-receiver tel"
                        autoCapitalize="none"
                        spellCheck={false}
                        placeholder={f.via === 'telegram' ? '+380... / @username' : '+380...'}
                        value={f.atPhone}
                        onChange={(e) => set({ atPhone: e.target.value })}
                        onBlur={() => f.atPhone && leave('atPhone')}
                      />
                    )}
                  </Field>
                ) : (
                  <Field key="email" id="giftAtEmail" label={t('gift.atEmail')} error={err('atEmail')} live={!tried}>
                    {(a) => (
                      <input
                        {...a}
                        type="email"
                        autoComplete="section-receiver email"
                        placeholder="name@example.com"
                        value={f.atEmail}
                        onChange={(e) => set({ atEmail: e.target.value })}
                        onBlur={() => f.atEmail && leave('atEmail')}
                      />
                    )}
                  </Field>
                )}
              </>
            )}
          </div>
        </section>

        <section className="cosec">
          <h2 className="cosec__head"><span className="cosec__num">4</span>{t('gift.step4')}</h2>
          <div className="cosec__body form-grid">
            <div className="checkout-summary">
              <div>
                <span>{t('gift.itemCard')}</span>
                <span>{sum.nominal ? uah(sum.nominal, lang) : '—'}</span>
              </div>
              <div>
                <span>{t(f.kind === 'print' ? 'gift.itemPrint' : 'gift.itemOnline')}</span>
                <span>{uah(sum.fee, lang)}</span>
              </div>
              {f.kind === 'print' ? (
                <div className="checkout-ship">
                  <span>
                    {t('cart.delivery')}
                    {tariff.state === 'ok' && tariff.estimate ? <em className="checkout-parts">{t('dlv.about')}</em> : null}
                    {!shipNow ? <em className="checkout-parts">{t('gift.shipAtPickup')}</em> : null}
                  </span>
                  <span className={!shipNow && tariff.state === 'ok' ? 'gift-later' : undefined}>
                    {tariffText || <em className="checkout-ship__hint">{tariff.state === 'failed' ? '—' : t('dlv.pick')}</em>}
                  </span>
                </div>
              ) : null}
              <div className="sum">
                <span>{t('cart.total')}</span>
                <span>{sum.known ? uah(sum.total, lang) : '—'}</span>
              </div>
            </div>

            <Field id="giftComment" label={t('gift.comment')}>
              {(a) => (
                <textarea
                  {...a}
                  maxLength={500}
                  value={f.comment}
                  onChange={(e) => set({ comment: e.target.value })}
                />
              )}
            </Field>
          </div>
        </section>

        {shipNow && tariff.state === 'failed' ? (
          <p className="gift-err gift-err--row" role="alert">
            {t('gift.shipFailed')}{' '}
            <button type="button" onClick={() => setAgain((n) => n + 1)}>{t('gift.retry')}</button>
          </p>
        ) : null}
        {refused && !refused.field ? <p className="gift-err" role="alert">{refused.text}</p> : null}

        <div className="checkout-go">
          <button
            ref={payRef}
            className="btn btn--primary btn--order"
            type="submit"
            disabled={!ready || sending || gate === 'wait' || gate === 'tariff'}
          >
            {sending
              ? t('cart.sending')
              : gate === 'wait'
                ? t('gift.payWait')
                : sum.known
                  ? t('gift.pay').replace('{sum}', uah(sum.total, lang))
                  : t('gift.payEmpty')}
          </button>
          <p className="pinfo__order-note">{t('gift.payNote')}</p>
        </div>
      </form>
    </div>
  );
}
