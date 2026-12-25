'use client';

import { useState } from 'react';
import { addressLine } from '@/lib/address';
import { fmt, type Catalogue } from '@/lib/catalog';
import GiftBlock from './GiftBlock';
import {
  STATUSES,
  confirmText,
  freeShipOf,
  giftLogText,
  itemCat,
  nextStepOf,
  orderDate,
  orderMismatch,
  orderUnits,
  statusInfo,
  statusLock
} from '@/lib/admin/orders';
import { label, parcelState, alarm, whenText, type Parcel, type ParcelStep, type SavedParcel } from '@/lib/admin/np';
import { isPaid, payLabel, payTone, type PaySum, type PayStatus } from '@/lib/pay';
import {
  buyHint,
  buyStuck,
  buyView,
  giftAlarms,
  giftBadge,
  goneLock,
  giftNote,
  laterShip,
  noParcel,
  strayText,
  orderMoney,
  trustedOrder
} from '@/lib/admin/gifts';
import { isGiftBuy } from '@/lib/gift';
import type { GiftMap } from '@/lib/pay';
import type { OrderItem } from '@/lib/types';

/* ============================================================
   Картка замовлення в адмінці
   ------------------------------------------------------------
   Розмітка й класи ті самі, що в старій панелі, тож admin.css
   підходить без правок.

   Картка нічого не робить сама: усі дії йдуть назовні колбеками.
   Так її можна показати й у списку, і в друкованій формі, і в
   тесті — без бази поруч.
   ============================================================ */

export interface AdminOrder {
  _id: string;
  num: string;
  date?: string;
  status?: string;
  total: number;
  /** Вартість товарів до знижки. Без неї orderMismatch мовчить:
   *  звіряти вказану суму нема з чим. */
  subtotal?: number;
  discount?: number;
  shipping?: number;
  promoCode?: string;
  ttn?: string;
  /** Коли номер накладної пішов покупцеві листом. */
  ttnSentAt?: string;
  /** Оголошена вартість у накладній. */
  ttnCost?: number;
  /** Хто платить перевізникові. */
  ttnPayer?: 'Sender' | 'Recipient';
  /** Ідентифікатор накладної в кабінеті перевізника. */
  ttnRef?: string;
  /** Покупець забирає сам — накладної не буде й не треба. */
  pickup?: boolean;
  /** Рахунок Monobank. Стан оплати питають у банку, не в нас. */
  payInvoiceId?: string;
  /** Рахунки, які виставлялися раніше. Новий гасить попередній,
   *  але вже оплачений лишається оплаченим — і його треба бачити. */
  payAll?: string[];
  lang?: string;
  note?: string;
  email?: string;
  message?: string;
  stockApplied?: boolean;
  items?: OrderItem[];
  customer?: Record<string, unknown>;
  statusLog?: { status?: string; at?: string; by?: string }[];
  writeoff?: { title?: string; note?: string; by?: string };
  trackKey?: string;
  /** Останнє, що перевізник казав про посилку, — на випадок, коли
   *  він накладну вже забуде. */
  np?: SavedParcel;
  /** Як мінявся стан посилки. */
  npLog?: ParcelStep[];
  /** Дії менеджерів із сертифікатом. */
  giftLog?: { op?: string; amount?: number; at?: string; by?: string }[];
}

export default function OrderCard({
  o,
  c: catalog,
  picked,
  onPick,
  onStatus,
  onEdit,
  onField,
  parcel,
  pay,
  onPayLink,
  onPayBack,
  onReceipt,
  onSendReceipt,
  payTwice,
  onRefundDouble,
  payMoney,
  onRefundExtra,
  onFindPay,
  gifts,
  twins,
  moneyBusy,
  onGiftBack,
  onGiftApply,
  onGiftTake,
  onGiftFree,
  onGiftDrop,
  onGiftWrite,
  onGiftPrice,
  onGiftMail,
  embedded,
  onSendTtn,
  onMakeTtn,
  onDropTtn,
  onCopy,
  onPrint,
  onDelete
}: {
  o: AdminOrder;
  /** Каталог потрібен, щоб підставити категорію в старе
   *  замовлення, де її в позиції ще не зберігали. */
  c: Catalogue;
  picked?: boolean;
  onPick?(on: boolean): void;
  onStatus(next: string): void;
  onEdit?(): void;
  onField?(field: 'ttn' | 'note', value: string): void;
  onSendTtn?(): void;
  /** Створити накладну просто звідси, у кабінеті перевізника. */
  onMakeTtn?(): void;
  /** Скасувати створену накладну, щоб виправити замовлення. */
  onDropTtn?(): void;
  /** Що каже про посилку сам перевізник. */
  parcel?: Parcel;
  /** Що каже банк про оплату — питається щоразу наново. */
  pay?: PayStatus;
  /** Виставити рахунок і надіслати покупцеві листом. */
  onPayLink?(): void;
  /** Повернути кошти. Питає підтвердження в самій адмінці. */
  onPayBack?(): void;
  /** Показати чек за оплатою. */
  onReceipt?(): void;
  /** Надіслати той самий чек покупцеві листом. */
  onSendReceipt?(): void;
  /** Скільки разів за це замовлення заплатили. Два — біда. */
  payTwice?: number;
  onRefundDouble?(): void;
  /** Гроші за замовленням очима банку: скільки взяли й скільки
   *  вже повернули. Без цього часткове повернення ніде не видно. */
  payMoney?: PaySum;
  /** Повернути різницю, коли замовлення здешевшало після оплати. */
  onRefundExtra?(): void;
  /** Пошукати оплату в банку за номером замовлення. */
  onFindPay?(): void;
  /** Що каже про сертифікати реєстр. null — не відповів. */
  gifts?: GiftMap | null;
  /** Номери, під якими в базі більше ніж одне замовлення. */
  twins?: ReadonlySet<string>;
  /** Гроші в дорозі: усі кнопки, що їх рухають, чекають. */
  moneyBusy?: boolean;
  /** Повернути на сертифікат. Без суми — усе списане. */
  onGiftBack?(amount?: number): void;
  /** Списати із сертифіката за кодом. */
  onGiftApply?(): void;
  /** Списати відкладене, коли доплати не треба. */
  onGiftTake?(): void;
  /** Звільнити відкладене під неоплачене замовлення. */
  onGiftFree?(): void;
  /** Прибрати код, за яким нічого не списано. */
  onGiftDrop?(): void;
  /** Дописати в замовлення списання, яке знає лише реєстр. */
  onGiftWrite?(): void;
  /** Сказати реєстрові нову суму замовлення. */
  onGiftPrice?(): void;
  /** Привʼязати куплений сертифікат до іншої пошти. */
  onGiftMail?(): void;
  /** Картка стоїть під рядком черги, який уже сказав номер,
   *  імʼя, адресу й суму. Повторювати це вдруге — не «докладно»,
   *  а шум; та й розкривати вдруге те, що вже розкрито, нікому
   *  не хочеться. Тому в цьому режимі картка починається одразу
   *  з подробиць. */
  embedded?: boolean;
  onCopy?(): void;
  onPrint?(): void;
  onDelete?(): void;
}) {
  const [open, setOpen] = useState(!!embedded);
  const st = o.status || 'new';
  // у купівлі сертифіката людина й телефон — з реєстру
  const c = trustedOrder(o, gifts).customer ?? {};
  const next = nextStepOf(o as never);
  /* Купівля сертифіката — теж замовлення, але пакувати в ньому
     нічого, а в електронного немає й посилки. */
  const isGift = isGiftBuy(o);
  const online = noParcel(o);
  const later = laterShip(o);
  const buy = buyView(o, gifts);
  const alarms = giftAlarms(o, gifts, twins);
  /* Гроші — за реєстром. Вписане в замовлення потрібне лише щоб
     помітити, коли вони розійшлись. */
  const cash = orderMoney(o, gifts, payMoney);
  const giftOff = Math.max(0, Math.round(Number(o.total) || 0) - cash.due);
  const giftMark = giftBadge(cash);
  const giftSays = giftNote(cash);
  const stray = strayText(o, gifts);
  const hasTtn = !!String(o.ttn || '').trim();
  /* Відправлено без накладної — найдорожча забудькуватість у
     цьому вікні: покупець уже чекає, а сказати йому нічого.

     А от виконаному замовленню номер уже ні до чого: посилку
     забрали, і червоний значок на ній — просто шум, який
     привчає не звертати уваги на червоні значки взагалі. */
  const needsTtn = st === 'shipped' && !hasTtn && !o.pickup && !online;
  const tone = parcel ? alarm(parcel) : 0;
  /* Для закордону накладної Нової Пошти не буде: там інша
     система й інші номери. Пропонувати кнопку, яка напевно
     відмовить, — гірше, ніж не пропонувати нічого. */
  const isIntl = String(c.carrierId ?? '') === 'intl';
  /* Перевізник каже «отримано», а в нас усе ще «Відправлено» —
     значить, замовлення можна закривати, і сказати про це має
     сама картка, а не пам'ять менеджера. */
  const canClose = st === 'shipped' && parcel && parcelState(parcel.code) === 'received';

  /* Перевізник не веде журналу подій — його API віддає лише те,
     що з посилкою ЗАРАЗ, і кілька дат. Тому стрічку збираємо самі
     з того, що є: створено — обіцяли — забрали. Крок, до якого
     дійшло, підсвічений; майбутні стоять сірими.

     Дати живуть у самій стрічці й більше ніде. Раніше під нею
     стояв ще й перелік тих самих дат окремими рядками — те саме
     двічі поспіль, і око щоразу перечитувало його вдруге, щоб
     переконатись, що це справді те саме. */
  const steps = parcel ? wayOf(parcel) : [];

  const delivery = addressLine(c as never);
  const units = orderUnits(o as never);
  const goods = (o.items ?? []).reduce((n, i) => n + (Number(i.price) || 0) * (Number(i.qty) || 0), 0);
  const disc = Number(o.discount) || 0;
  const ship = Number(o.shipping) || 0;
  const free = freeShipOf(o as never, catalog as never);

  /* Картка малює «До сплати» з доданків, а не зі збереженого
     total — і саме тому мовчки ховає випадок, коли ці два числа
     розійшлись. А розійтися вони можуть лише двома способами:
     ціну змінили між кошиком і оплатою або хтось підправив запит.
     Обидва — привід подивитися вручну, і обидва досі не було
     видно нізвідки. */
  const gap = orderMismatch(o as never);

  /* Той самий orderDate, що й у сортуванні списку: у найперших
     замовленнях часу в date немає, він лежить у created — і без
     цієї гілки картка показувала б порожню дату. */
  const d = orderDate(o as never);
  const dateFull = d.getTime()
    ? d.toLocaleString('uk-UA', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' })
    : '';

  /* Дії із сертифікатом стоять у тій самій стрічці, що й статуси:
     «скасовано» й «повернуто на сертифікат» читають разом. */
  const moves = (o.statusLog ?? []).map((h) => ({ title: statusInfo(h.status).title, at: h.at, by: h.by }));
  const acts = (o.giftLog ?? []).map((h) => ({ title: giftLogText(h), at: h.at, by: h.by }));
  const history = (
    acts.length
      ? [...moves, ...acts].sort((a, b) => String(a.at || '').localeCompare(String(b.at || '')))
      : moves
  ).reverse();

  const email = String(c.email ?? o.email ?? '');
  const phone = String(c.phone ?? '');
  const confirm = confirmText(c as never);

  return (
    <article className={'ao-card st-' + st + (open ? ' is-open' : '') + (embedded ? ' ao-card--in' : '')}>
      {embedded ? null : (
      <div className="ao-card__top">
        {onPick ? (
          <label className="ao-pick">
            <input type="checkbox" checked={!!picked} onChange={(e) => onPick(e.target.checked)} />
          </label>
        ) : null}

        <b className="ao-card__num">№{o.num}</b>

        <select
          className={'ao-status-select st-' + st}
          value={st}
          onChange={(e) => onStatus(e.target.value)}
        >
          {STATUSES.map((x) => {
            const lock = x.id === st ? null : goneLock(o, gifts, x.id) || statusLock(o as never, parcel, x.id as never);
            return (
              <option value={x.id} key={x.id} disabled={!!lock} title={lock || undefined}>
                {x.title}
                {lock ? ' — недоступно' : ''}
              </option>
            );
          })}
        </select>

        {/* Що каже сам перевізник. Це не прикраса: «лежить
            пʼятий день» і «повертається» — саме ті дві новини,
            через які замовлення втрачають гроші. */}
        {parcel ? (
          <span
            className={'ao-tag ao-parcel' + (tone === 2 ? ' ao-tag--warn' : tone === 1 ? ' ao-parcel--wait' : '')}
            title={(parcel.status || '') + (parcel.place ? ' · ' + parcel.place : '')}
          >
            {label(parcel)}
          </span>
        ) : null}

        {/* Найпомітніша річ у картці — те, чого бракує. Червоний
            значок видно навіть у згорнутому списку, тож замовлення
            без накладної не загубиться серед решти. */}
        {needsTtn ? (
          <span className="ao-tag ao-tag--warn" title="Відправлено без номера накладної">
            без ТТН
          </span>
        ) : hasTtn ? (
          <span className="ao-tag ao-tag--ttn" title={'ТТН ' + o.ttn}>
            ТТН {o.ttnSentAt ? '✓' : '·'}
          </span>
        ) : null}

        {/* Позначка про списання: без неї не видно, чи залишки
            вже зрушені, і легко списати той самий товар двічі */}
        {o.stockApplied ? (
          <span className="ao-tag" title="Товар списано зі складу">
            склад ✓
          </span>
        ) : null}

        <span className="ao-card__date">{dateFull}</span>
        <span className="ao-card__sum">{fmt(o.total)} грн</span>
      </div>
      )}

      {/* Контакти покупця. Були приховані разом із шапкою — і
          виходило, що смуга «Підтвердити» каже «подзвони», а
          номера на екрані немає взагалі. Тепер у вбудованій
          картці вони стоять першими, без повтору імені: його вже
          сказав рядок. */}
      <div className="ao-card__mid">
        <div className="ao-card__customer">
          {embedded ? null : (
            <>
              <b>{String(c.name ?? '—')}</b>
              {' · '}
            </>
          )}
          <a href={'tel:' + phone.replace(/\s/g, '')}>{phone || '—'}</a>
          {email ? (
            <>
              {' · '}
              {/* Реєстр пошти сюди не віддає: у купівлі вона — зі слів
                  замовлення, і писати на неї дотиком не даємо. */}
              {buy ? <span className="ao-muted">{email} (із замовлення)</span> : <a href={'mailto:' + email}>{email}</a>}
            </>
          ) : null}

          {delivery && !buy ? (
            <>
              <br />
              <span className="ao-muted">
                🚚 {delivery}
                {ship ? ` · ${fmt(ship)} грн` : ''}
              </span>
            </>
          ) : null}

          {disc ? (
            <>
              <br />
              <span className="ao-muted">
                🏷 Знижка {fmt(disc)} грн{o.promoCode ? ` · ${o.promoCode}` : ''}
              </span>
            </>
          ) : null}

          {confirm ? (
            <>
              <br />
              <span className="ao-muted">☎️ {confirm}</span>
            </>
          ) : null}

          {c.comment ? (
            <>
              <br />
              <span className="ao-muted">💬 {String(c.comment)}</span>
            </>
          ) : null}
        </div>

        <button className="ao-toggle" type="button" hidden={embedded} onClick={() => setOpen((v) => !v)}>
          {open ? 'Згорнути' : 'Деталі'}
          {isGift ? ' · сертифікат' : ` · ${units} шт`}
        </button>
      </div>

      {open ? (
        <div className="ao-card__details">
          {alarms.map((a) => (
            <p className="ao-error gf-alarm" role="alert" key={a.mark}>
              {a.text}
              {a.gone ? (
                <>
                  {' '}
                  <a href={'/admin/orders?q=' + encodeURIComponent(a.gone)}>Відкрити №{a.gone}</a>
                </>
              ) : null}
            </p>
          ))}
          {buy ? (
            <GiftBlock
              o={trustedOrder(o, gifts)}
              buy={buy}
              cert={gifts?.certs[String(o.num || '')]}
              offline={!gifts}
              busy={moneyBusy}
              onMail={onGiftMail}
            />
          ) : null}

          <div className="ao-card__items">
            {(o.items ?? []).map((i, n) => (
              <div className="ao-line" key={n}>
                <span>
                  {i.name}
                  {itemCat(catalog, i) ? <em className="ao-line__cat">{itemCat(catalog, i)}</em> : null}
                  {i.size ? (
                    <>
                      {' · '}
                      <b>{i.size}</b>
                    </>
                  ) : null}

                  {/* Склад комплекту: саме за цими розмірами
                      збирати замовлення */}
                  {(i.parts ?? []).length ? (
                    <span className="ao-line__parts">
                      {(i.parts ?? []).map((x, k) => (
                        <span key={k}>
                          {k ? <br /> : null}· {itemCat(catalog, x) ? itemCat(catalog, x) + ' · ' : ''}
                          {x.name || x.id}
                          {x.size ? (
                            <>
                              {' · '}
                              <b>{x.size}</b>
                            </>
                          ) : null}
                        </span>
                      ))}
                    </span>
                  ) : null}
                </span>
                <span>
                  {i.qty} × {fmt(i.price)} = <b>{fmt(i.price * i.qty)} грн</b>
                </span>
              </div>
            ))}
          </div>

          {/* Товари, знижка й доставка окремими рядками — інакше
              з картки не видно, чому сума саме така */}
          <div className="ao-sums">
            <div className="ao-sumline">
              <span>{isGift ? 'Сертифікат і послуга' : 'Товари'}</span>
              <span>{fmt(goods)} грн</span>
            </div>
            {disc ? (
              <div className="ao-sumline is-off">
                <span>Знижка{o.promoCode ? <> · <b>{o.promoCode}</b></> : null}</span>
                <span>−{fmt(disc)} грн</span>
              </div>
            ) : null}
            {ship ? (
              <div className="ao-sumline">
                <span>Доставка</span>
                <span>{fmt(ship)} грн</span>
              </div>
            ) : null}
            {/* Безкоштовна доставка — це не «нуль у рядку», а
                рахунок від перевізника, який закриває магазин.
                Саме тут воно й губилось: shipping нуль, накладна
                за звичкою на отримувача, і людина платила за те,
                що їй пообіцяли безкоштовно. */}
            {!ship && free.reached && !isGift ? (
              <div className="ao-sumline is-free">
                <span>Доставка</span>
                <span>безкоштовна — платимо ми</span>
              </div>
            ) : null}
            {/* А коли порога не набрали — доставку платить
                отримувач у відділенні. Це теж мало бути видно:
                рядок «Доставка» просто зникав, і з картки не
                зрозуміло, чи ми про неї забули, чи так і треба.

                Поруч — скільки бракує до безкоштовної: менеджер
                говорить із людиною по телефону саме зараз, і це
                єдина мить, коли ця цифра ще може щось змінити. */}
            {!ship && (!free.reached || isGift) && !o.pickup && !isIntl && !online ? (
              <div className="ao-sumline is-onhim">
                <span>Доставка</span>
                <span>
                  {later || 'за тарифом перевізника — платить отримувач'}
                  {free.need > 0 && !isGift ? <em> · до безкоштовної бракує {fmt(free.need)} грн</em> : null}
                </span>
              </div>
            ) : null}
            {/* Рахунок має сходитись на екрані. Беремо суму з
                доданків, а не збережене число: у замовленнях,
                оформлених до 14.08.2026, доставка в total не
                входила, і картка показувала «2190 + 540 = 2190». */}
            {/* Мінус лише той, що підтвердив реєстр: вписане в
                замовлення міг дописати будь-хто з консолі. */}
            {giftOff ? (
              <>
                <div className="ao-sumline">
                  <span>Разом</span>
                  <span>{fmt(Math.max(0, goods - disc + ship))} грн</span>
                </div>
                <div className="ao-sumline is-off">
                  <span>
                    Сертифікат <b className="gf-inline">{cash.code}</b>
                    {cash.held ? ' · відкладено' : ''}
                  </span>
                  <span>−{fmt(giftOff)} грн</span>
                </div>
              </>
            ) : null}
            <div className="ao-sumline is-total">
              {/* За скасованим уже не платять; звичайного це не зачіпає */}
              <span>{!cash.closed || cash.state === 'none' ? 'До сплати' : giftOff ? 'Решта' : 'Сума'}</span>
              <span>{fmt(Math.max(0, goods - disc + ship - giftOff))} грн</span>
            </div>
            {giftSays ? (
              <p className={'ao-note' + (giftSays.bad ? ' ao-note--gap' : '')}>{giftSays.text}</p>
            ) : null}
            {stray ? <p className="ao-note ao-note--gap">{stray}</p> : null}
            {/* Тривога стоїть саме тут, під числами, яких вона
                стосується: інакше менеджер прочитає її й піде
                шукати, про що вона. */}
            {gap ? <p className="ao-note ao-note--gap">Перевірити вручну: {gap}</p> : null}
          </div>

          {/* Оплата. Стан беремо в банку щоразу наново — у нас він
              не зберігається, тож і розійтися з дійсністю не може.
              Кнопки поруч, бо саме тут менеджер про це й думає. */}
          <div
            className={'ao-pay ao-pay--' + (giftMark ? giftMark.tone : pay ? payTone(pay.state) : 3)}
          >
            <span className="ao-pay__head">
              <b>{giftMark ? giftMark.text : pay ? payLabel(pay.state) : 'Оплату не починали'}</b>
              {payMoney && payMoney.paid ? (
                <i>
                  {fmt(payMoney.paid)} грн
                  {payMoney.refunded ? ' · повернуто ' + fmt(payMoney.refunded) : ''}
                </i>
              ) : pay && pay.amount ? (
                <i>{fmt(pay.amount)} грн</i>
              ) : cash.covered ? (
                <i>{fmt(cash.confirmed)} грн</i>
              ) : null}
            </span>

            {/* Замовлення здешевшало після оплати: знижка, прибраний
                товар, виправлена ціна. Різниця — борг магазину, і
                висіти мовчки він не має права. */}
            {onRefundExtra && cash.extra > 0 ? (
              <span className="ao-pay__twice">
                <b>Оплачено на {fmt(cash.extra)} грн більше, ніж до сплати</b>
                <button className="btn btn--primary btn--sm" type="button" disabled={moneyBusy} onClick={onRefundExtra}>
                  Повернути різницю
                </button>
              </span>
            ) : null}
            {/* Те саме, але борг — сертифікату. У скасованому
                замовленні висить уся списана сума: інакше вона
                загубилась би, щойно повернути не вдалося. */}
            {onGiftBack && (st === 'cancelled' ? cash.confirmed : cash.over) > 0 ? (
              <span className="ao-pay__twice">
                <b>
                  {st === 'cancelled'
                    ? `Замовлення скасоване, а ${fmt(cash.confirmed)} грн досі списано із сертифіката`
                    : `Із сертифіката списано на ${fmt(cash.over)} грн більше, ніж коштує товар`}
                </b>
                <button
                  className="btn btn--primary btn--sm"
                  type="button"
                  disabled={moneyBusy}
                  onClick={() => onGiftBack(st === 'cancelled' ? undefined : cash.over)}
                >
                  Повернути на сертифікат
                </button>
              </span>
            ) : null}
            {/* Склад змінили, а реєстр цього не почув: кабінет узяв би з
                покупця стару доплату. Рядок стоїть, поки не зійдеться. */}
            {onGiftPrice && cash.wrongDue !== null ? (
              <span className="ao-pay__twice">
                <b>
                  Доплата {fmt(cash.due)} грн, а реєстр сертифікатів досі чекає {fmt(cash.wrongDue)} грн
                </b>
                <button className="btn btn--primary btn--sm" type="button" disabled={moneyBusy} onClick={onGiftPrice}>
                  Оновити доплату
                </button>
              </span>
            ) : null}
            {pay && pay.why ? <span className="ao-pay__why">{pay.why}</span> : null}
            {/* Найгірше, що може статися з оплатою: з людини взяли
                двічі. Тому це не значок збоку, а окремий рядок із
                дією — і стоїть він перед усім іншим. */}
            {payTwice && payTwice > 1 ? (
              <span className="ao-pay__twice">
                <b>Оплачено {payTwice} рази — з покупця взяли зайве</b>
                {onRefundDouble ? (
                  <button className="btn btn--primary btn--sm" type="button" disabled={moneyBusy} onClick={onRefundDouble}>
                    Повернути зайве
                  </button>
                ) : null}
              </span>
            ) : null}

            <span className="ao-pay__acts">
              {onGiftTake && cash.state === 'pending' && st !== 'cancelled' ? (
                <button className="btn btn--primary btn--sm" type="button" disabled={moneyBusy} onClick={onGiftTake}>
                  Списати {fmt(cash.held)} грн
                </button>
              ) : null}
              {onPayLink && !cash.gone && buy?.state !== 'blocked' && !(pay && isPaid(pay.state)) && !cash.covered && cash.state !== 'pending' ? (
                <button className="btn btn--ghost btn--sm" type="button" disabled={moneyBusy} onClick={onPayLink}>
                  Надіслати посилання на оплату
                </button>
              ) : null}
              {onReceipt && pay && isPaid(pay.state) ? (
                <button className="btn btn--ghost btn--sm" type="button" onClick={onReceipt}>
                  Чек
                </button>
              ) : null}
              {onSendReceipt && pay && isPaid(pay.state) ? (
                <button className="btn btn--ghost btn--sm" type="button" onClick={onSendReceipt}>
                  Надіслати чек
                </button>
              ) : null}
              {/* Гроші могли пройти повз нас: покупець платив за
                  посиланням, якого в замовленні вже немає. Банк
                  памʼятає їх за номером замовлення. */}
              {onFindPay && !(pay && isPaid(pay.state)) && !cash.covered ? (
                <button className="btn btn--ghost btn--sm" type="button" onClick={onFindPay}>
                  Знайти оплату в банку
                </button>
              ) : null}
              {onPayBack && pay && isPaid(pay.state) ? (
                <button className="btn btn--ghost btn--sm ao-danger" type="button" disabled={moneyBusy} onClick={onPayBack}>
                  Повернути кошти
                </button>
              ) : null}
              {onGiftApply &&
              !isGift &&
              st !== 'done' &&
              st !== 'cancelled' &&
              ['none', 'missing', 'back'].includes(cash.state) ? (
                <button className="btn btn--ghost btn--sm" type="button" disabled={moneyBusy} onClick={onGiftApply}>
                  Списати з сертифіката
                </button>
              ) : null}
              {onGiftFree && cash.held > 0 ? (
                <button className="btn btn--ghost btn--sm" type="button" disabled={moneyBusy} onClick={onGiftFree}>
                  Звільнити відкладене
                </button>
              ) : null}
              {onGiftWrite && cash.unwritten ? (
                <button className="btn btn--primary btn--sm" type="button" disabled={moneyBusy} onClick={onGiftWrite}>
                  Дописати сертифікат
                </button>
              ) : null}
              {onGiftDrop && !cash.gone && st !== 'done' && st !== 'cancelled' && !cash.unwritten && ['missing', 'back', 'held', 'pending'].includes(cash.state) ? (
                <button className="btn btn--ghost btn--sm" type="button" disabled={moneyBusy} onClick={onGiftDrop}>
                  Прибрати сертифікат із замовлення
                </button>
              ) : null}
              {onGiftBack && cash.confirmed > 0 && st !== 'cancelled' ? (
                <button
                  className="btn btn--ghost btn--sm ao-danger"
                  type="button"
                  disabled={moneyBusy}
                  onClick={() => onGiftBack()}
                >
                  Повернути на сертифікат
                </button>
              ) : null}
            </span>
          </div>

          {st !== 'done' && st !== 'cancelled' && onEdit ? (
            <button className="btn btn--ghost btn--sm ao-editorder" type="button" onClick={onEdit}>
              ✎ Редагувати замовлення
            </button>
          ) : null}

          {/* Дорога посилки словами перевізника. Менеджер
              найчастіше відкриває картку саме заради цього: де
              вона, коли обіцяють, чи вже забрали. */}
          {parcel ? (
            <div className={'ao-way u-' + tone}>
              <div className="ao-way__now">
                <b>{label(parcel)}</b>
                {parcel.status && parcel.status !== label(parcel) ? (
                  <span>{parcel.status}</span>
                ) : null}
              </div>
              {/* Перевізник накладну вже забув — кажемо це прямо,
                  щоб «Отримано» не читалось як свіжа новина. */}
              {parcel.remembered ? (
                <p className="ao-way__memo">
                  Нова Пошта вже не показує цю накладну — тут її останні дані, записані{' '}
                  {isoText(parcel.remembered)}
                </p>
              ) : null}
              {/* Куди — один раз і зверху: це не подія дороги, а
                  її кінець, і питають про нього ще до дат. */}
              {parcel.city || parcel.place ? (
                <p className="ao-way__to">{[parcel.city, parcel.place].filter(Boolean).join(' · ')}</p>
              ) : null}

              {/* Що саме пішло в накладну. У кабінеті перевізника
                  ці числа є, але поруч із замовленням їх не було —
                  і «скільки ми оголосили?» через тиждень ставало
                  питанням без відповіді. */}
              {o.ttnCost || o.ttnPayer ? (
                <p className="ao-way__terms">
                  {o.ttnCost ? <>оголошена вартість <b>{fmt(o.ttnCost)} грн</b></> : null}
                  {o.ttnCost && o.ttnPayer ? ' · ' : ''}
                  {o.ttnPayer ? (
                    <>
                      доставку платить{' '}
                      <b className={o.ttnPayer === 'Sender' ? 'is-us' : undefined}>
                        {o.ttnPayer === 'Sender' ? 'магазин' : 'отримувач'}
                      </b>
                    </>
                  ) : null}
                </p>
              ) : null}

              <ol className="ao-way__steps">
                {steps.map((party) => (
                  <li key={party.title} className={party.done ? 'is-done' : party.now ? 'is-now' : ''}>
                    <b>{party.title}</b>
                    {party.when ? <span>{party.when}</span> : null}
                  </li>
                ))}
              </ol>

              {/* Історія — кожна зміна стану, яку ми застали. Один
                  крок нічого не додає до стрічки вище, тож з'являється
                  вона від двох. Історія від іншої накладної — не про
                  цю посилку: номер могли замінити. */}
              {o.npLog &&
              o.npLog.length > 1 &&
              o.np?.ttn === String(o.ttn || '').replace(/\D/g, '') ? (
                <details className="ao-way__log">
                  <summary>Історія трекера · {o.npLog.length}</summary>
                  <ol>
                    {o.npLog.map((s, i) => (
                      <li key={i}>
                        <b>{s.status || 'код ' + s.code}</b>
                        <span>{s.when ? whenText(s.when) : isoText(s.at)}</span>
                      </li>
                    ))}
                  </ol>
                </details>
              ) : null}

              {parcel.backMoney ? (
                <p className="ao-way__cod">
                  Післяплата: <b>{fmt(parcel.backMoney)} грн</b>
                </p>
              ) : null}
              <a
                className="ao-way__link"
                /* Номер просто в адресі, а не запитом: саме таке
                   посилання відкриває перевізник сьогодні, і саме
                   його бачить покупець у своєму листі. */
                href={'https://novaposhta.ua/tracking/' + encodeURIComponent(String(o.ttn || ''))}
                target="_blank"
                rel="noreferrer"
              >
                Відкрити в Новій Пошті →
              </a>
            </div>
          ) : null}

          {/* Вбудована картка шапки не має, а разом із нею
              зникав і перемикач статусу: лишались «наступний
              крок» та «Скасувати». Але життя не завжди йде
              вперед — замовлення повертають, відкочують, ставлять
              наново. Тому всі стани тут, і поточний видно. */}
          {embedded ? (
            <div className="ao-setst">
              <span className="ao-field__label">Статус</span>
              <div className="ao-setst__row">
                {STATUSES.map((x) => {
                  /* Кнопка, яка нічого не зробить, — гірша за
                     відсутню: її натискають, потім читають тост,
                     потім натискають ще раз. Тому замкнені стани
                     гаснуть одразу, а причина стоїть у підказці
                     під курсором. */
                  const lock = x.id === st ? null : goneLock(o, gifts, x.id) || statusLock(o as never, parcel, x.id as never);
                  return (
                    <button
                      key={x.id}
                      type="button"
                      title={lock || undefined}
                      disabled={!!lock}
                      className={
                        'aq-badge st-' + x.id +
                        (x.id === st ? ' is-on' : '') +
                        (lock ? ' is-locked' : '')
                      }
                      onClick={() => !lock && x.id !== st && onStatus(x.id)}
                    >
                      {x.title}
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}

          <div className="ao-card__grid">
            {online ? null : (
            <label className={'ao-field ao-field--ttn' + (needsTtn ? ' is-need' : '')}>
              <span>
                Номер накладної (ТТН)
                {o.ttnSentAt ? (
                  <em className="ao-ttn__sent" title={'Надіслано ' + o.ttnSentAt}>надіслано ✓</em>
                ) : null}
              </span>
              <input
                /* key змушує поле перечитати значення, коли номер
                   змінився ззовні: інакше досить клацнути в нього
                   й вийти, щоб порожній рядок затер номер, який
                   щойно вписав інший менеджер або створення
                   накладної. */
                key={o.ttn ?? ''}
                defaultValue={o.ttn ?? ''}
                placeholder="номер накладної"
                /* У виконаному замовленні номер уже нічого не
                   змінює, зате він єдиний слід того, як посилка
                   доїхала. Стерти його випадково — означає
                   втратити цей слід назавжди, тож поле замкнене. */
                /* Замикаємо саме ІСНУЮЧИЙ номер. Порожнє поле у
                   виконаному замовленні — навпаки, привід його
                   заповнити: посилку відправляли, номер просто не
                   записали. */
                readOnly={st === 'done' && hasTtn}
                title={
                  st === 'done' && hasTtn
                    ? 'Замовлення виконане — номер накладної лишається як свідчення доставки'
                    : undefined
                }
                /* Пишемо по виходу з поля, а не на кожну літеру:
                   інакше кожен символ їхав би в базу окремим
                   записом, а список — перемальовувався б */
                onBlur={(e) => {
                  if (st === 'done' && hasTtn) return;
                  if (e.target.value !== (o.ttn ?? '')) onField?.('ttn', e.target.value);
                }}
              />
            </label>
            )}
            <label className="ao-field">
              <span>Нотатка менеджера</span>
              <input
                key={o.note ?? ''}
                defaultValue={o.note ?? ''}
                placeholder="напр.: передзвонити після 18:00"
                onBlur={(e) => {
                  if (e.target.value !== (o.note ?? '')) onField?.('note', e.target.value);
                }}
              />
            </label>
          </div>

          {/* Дії з накладною — окремим рядом під полями. Доти
              вони лежали всередині підпису «ТТН», через що ліва
              клітинка сітки ставала вдвічі вищою за праву, і під
              нотаткою зяяла діра. */}
          {online ? null : (
          <div className="ao-ttn__acts">
            {/* Створити накладну можна доти, доки її немає, —
                і в архіві теж. Виконане замовлення часом
                доводиться відправити ще раз: обмін, дослання
                забутої речі, повторна спроба після повернення. */}

            {/* За кордон накладну створює не наш кабінет: це інша
                система Нової Пошти, з іншим договором і власним
                входом. Кнопки тут не буде — але мовчазна порожнеча
                читалась як поломка, тож кажемо прямо, що робити. */}
            {isIntl && !hasTtn && st !== 'cancelled' ? (
              <p className="ao-note ao-note--intl">
                Міжнародну накладну створюють у кабінеті{' '}
                <a href="https://novapost.com" target="_blank" rel="noreferrer">
                  Nova Post
                </a>{' '}
                — наш договір із Новою Поштою на неї не діє. Номер звідти впишіть у поле вище:
                далі все працює як завжди — і лист покупцеві, і відстеження.
              </p>
            ) : null}

            {!hasTtn && !o.pickup && !isIntl && onMakeTtn && !cash.gone && st !== 'cancelled' ? (
              <button
                /* код не діє — відправляти нічого, і головною вона не є */
                className={'btn btn--sm ao-ttn__make ' + (buyHint(o, gifts) ? 'btn--ghost' : 'btn--primary')}
                type="button"
                onClick={onMakeTtn}
              >
                Створити накладну
              </button>
            ) : null}
            {/* Скасувати можна лише те, що ще не доїхало:
                перевізник видаляє накладну, доки посилку не
                прийняли, а виконане замовлення це вже минуле. */}
            {hasTtn && onDropTtn && st !== 'done' && st !== 'cancelled' ? (
              <button
                className="btn btn--ghost btn--sm ao-danger ao-ttn__drop"
                type="button"
                onClick={onDropTtn}
                title="Видалити накладну в кабінеті — щоб виправити замовлення"
              >
                Скасувати накладну
              </button>
            ) : null}
            {hasTtn && onSendTtn ? (
              <button
                className="btn btn--ghost btn--sm ao-ttn__send"
                type="button"
                onClick={onSendTtn}
              >
                {o.ttnSentAt ? 'Надіслати ще раз' : 'Надіслати покупцеві'}
              </button>
            ) : null}
          </div>
          )}

          {needsTtn ? (
            <p className="ao-ttn__warn">
              Посилка відправлена, а номера немає — покупець не знає, де вона.
            </p>
          ) : null}
          {o.pickup && !online ? <p className="ao-ttn__pickup">Самовиніс — накладної не буде</p> : null}

          {/* Товар не повернули на склад — причина має бути видна
              прямо в картці, інакше через тиждень її вже не знайти */}
          {o.writeoff ? (
            <p className="ao-lost">
              Товар не повернувся на склад · <b>{o.writeoff.title}</b>
              {o.writeoff.note ? ' · ' + o.writeoff.note : ''}
            </p>
          ) : null}

          {/* Найновіше згори: читають саме останнє, а не перше */}
          {history.length ? (
            <div className="ao-history">
              {history.map((h, n) => (
                  <div key={n}>
                    <b>{h.title}</b>
                    <span>
                      {h.at
                        ? new Date(h.at).toLocaleString('uk-UA', {
                            day: 'numeric',
                            month: 'short',
                            hour: '2-digit',
                            minute: '2-digit'
                          })
                        : ''}
                      {h.by ? ' · ' + h.by : ''}
                    </span>
                  </div>
                ))}
            </div>
          ) : (
            <p className="ao-note">Історія порожня — статус ще не змінювався.</p>
          )}
        </div>
      ) : null}

      {canClose && !embedded ? (
        <div className="ao-card__hint">
          <span>Перевізник каже: посилку отримано{parcel?.gotAt ? ' · ' + parcel.gotAt : ''}</span>
          <button className="btn btn--primary btn--sm" type="button" onClick={() => onStatus('done')}>
            Закрити замовлення
          </button>
        </div>
      ) : null}

      <div className="ao-card__actions">
        {/* Статус міняється значками вище — тут його дублювати не
            треба. Одна дія, запропонована чотири рази, змушує
            щоразу вибирати, якими з однакових дверей увійти. */}
        {next && !embedded && !cash.gone && !buyStuck(o, gifts) ? (
          <button className="btn btn--primary btn--sm" type="button" onClick={() => onStatus(next.id)}>
            {next.label}
          </button>
        ) : null}
        {!embedded && st !== 'cancelled' && st !== 'done' ? (
          <button className="btn btn--ghost btn--sm" type="button" onClick={() => onStatus('cancelled')}>
            Скасувати
          </button>
        ) : null}
        {onCopy ? (
          <button className="btn btn--ghost btn--sm" type="button" onClick={onCopy}>
            Скопіювати
          </button>
        ) : null}
        {onPrint ? (
          <button className="btn btn--ghost btn--sm" type="button" onClick={onPrint}>
            Друк
          </button>
        ) : null}
        {onDelete ? (
          <button className="btn btn--ghost btn--sm ao-danger" type="button" onClick={onDelete}>
            Видалити
          </button>
        ) : null}
      </div>
    </article>
  );
}

/* Наш власний час (коли записали) — у тому ж вигляді, що й дати
   перевізника поруч: «15.11.2026, 14:05». */
function isoText(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const p = (n: number) => String(n).padStart(2, '0');
  return (
    p(d.getDate()) + '.' + p(d.getMonth() + 1) + '.' + d.getFullYear() + ', ' + p(d.getHours()) + ':' + p(d.getMinutes())
  );
}

/* Дорога посилки трьома кроками. Перевізник журналу не веде, тож
   стрічку складаємо з того, що він таки каже: коли створили
   накладну, коли обіцяють доставити, коли забрали.

   Останній крок називається по-різному не для краси: посилка, яка
   повертається до нас, не «отримана», і писати так — брехати
   менеджерові, який саме через це й відкрив картку. */
function wayOf(parcel: Parcel): { title: string; when: string; done: boolean; now: boolean }[] {
  const state = parcelState(parcel.code);
  const back = state === 'refused' || state === 'returned';

  const middle =
    state === 'waiting'
      ? {
          title: 'У відділенні',
          when: parcel.waiting > 0 ? parcel.waiting + ' дн.' : whenText(parcel.scheduled)
        }
      : {
          title: back ? 'Повертається' : 'У дорозі',
          when: parcel.scheduled && !back ? 'обіцяють ' + whenText(parcel.scheduled) : ''
        };

  return [
    {
      title: 'Накладну створено',
      when: whenText(parcel.createdAt),
      done: !!parcel.createdAt,
      now: state === 'created'
    },
    {
      ...middle,
      done: ['waiting', 'received', 'returned'].includes(state),
      now: ['moving', 'waiting', 'refused'].includes(state)
    },
    {
      title: state === 'returned' ? 'Повернулась до нас' : back ? 'Отримання скасовано' : 'Отримано',
      when: whenText(parcel.gotAt),
      done: state === 'received' || state === 'returned',
      now: state === 'received' || state === 'returned'
    }
  ];
}
