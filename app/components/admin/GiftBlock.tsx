'use client';

import { addressLine } from '@/lib/address';
import { fmt } from '@/lib/catalog';
import { copyText } from '@/lib/copy';
import { cabinetLine, contactLink, type BuyView, type GiftOrder } from '@/lib/admin/gifts';
import { useToast } from '../Toasts';
import type { GiftVia } from '@/lib/gift';
import type { GiftMapCert } from '@/lib/pay';

/* ============================================================
   Куплений сертифікат у картці замовлення
   ------------------------------------------------------------
   Менеджер відкриває картку заради трьох речей: який код, на яке
   імʼя і куди надіслати. Вони й стоять першими — решту грошей
   нижче показує звичайна картка.

   Код видно лише тоді, коли сертифікат діє. До оплати його не
   існує, а заблокований роздавати не можна.
   ============================================================ */

export const VIA_TITLE: Record<GiftVia, string> = {
  email: 'Пошта',
  telegram: 'Telegram',
  whatsapp: 'WhatsApp',
  viber: 'Viber'
};

export const CERT_STATE: Record<BuyView['state'], { text: string; tone: 0 | 1 | 2 }> = {
  waiting: { text: 'Не оплачено', tone: 1 },
  active: { text: 'Діє', tone: 0 },
  blocked: { text: 'Заблоковано', tone: 2 },
  unknown: { text: 'Немає даних', tone: 1 }
};

/** Код, який копіюється дотиком. */
export function GiftCode({ code }: { code: string }) {
  const toast = useToast();
  return (
    <span className="gf-code">
      <b>{code}</b>
      <button
        className="btn btn--ghost btn--sm"
        type="button"
        aria-label={'Копіювати код ' + code}
        onClick={async () => {
          const done = await copyText(code);
          toast(done ? 'Код скопійовано ✓' : 'Не вдалося скопіювати', done ? 'success' : 'plain');
        }}
      >
        Копіювати
      </button>
    </span>
  );
}

/** Куди надіслати електронний: посилання, щойно його можна скласти. */
export function GiftContact({
  via,
  at,
  verified = true
}: {
  via?: GiftVia;
  at?: string;
  /** Контакт не з реєстру: показуємо, але «написати» не даємо. */
  verified?: boolean;
}) {
  const href = verified ? contactLink(via, at) : '';
  const how = via ? VIA_TITLE[via] : '';
  if (!at) return <span>{how || 'не вказано'}</span>;
  return (
    <span>
      {how ? how + ': ' : ''}
      {href ? (
        <a href={href} target={href.startsWith('https:') ? '_blank' : undefined} rel="noreferrer">
          {at}
        </a>
      ) : (
        <b>{at}</b>
      )}
    </span>
  );
}

/** У чиєму кабінеті сертифікат — рядок до .gf-facts. */
export function GiftCabinet({
  c,
  busy,
  onMail
}: {
  c: Parameters<typeof cabinetLine>[0];
  busy?: boolean;
  onMail?(): void;
}) {
  const line = cabinetLine(c);
  if (!line) return null;
  return (
    <>
      <dt>Кабінет</dt>
      <dd className="gf-cabinet">
        <span>
          {line.mail ? <b>{line.mail}</b> : null}
          {line.mail ? ' · ' : ''}
          {line.say}
          {line.kept ? ' · ' + line.kept : ''}
        </span>
        {/* До оплати коду ще немає, а заблокований показувати нікому. */}
        {onMail && c.state === 'active' ? (
          <button className="btn btn--ghost btn--sm" type="button" disabled={busy} onClick={onMail}>
            Змінити пошту
          </button>
        ) : null}
      </dd>
    </>
  );
}

export default function GiftBlock({
  o,
  buy,
  cert,
  offline,
  busy,
  onMail
}: {
  o: GiftOrder;
  buy: BuyView;
  /** Рядок реєстру: з нього «Кабінет». */
  cert?: GiftMapCert;
  /** Реєстр не відповів: про код не знаємо нічого. */
  offline: boolean;
  busy?: boolean;
  onMail?(): void;
}) {
  const state = CERT_STATE[buy.state];
  const online = buy.kind === 'online';
  const ship = Math.round(Number(o.shipping) || 0);
  const receiver = buy.receiver;

  return (
    <section className="gf-block" aria-label="Подарунковий сертифікат">
      <header className="gf-block__head">
        <b>
          {online ? 'Електронний' : 'Друкований'} сертифікат · {fmt(buy.nominal)} грн
        </b>
        <i className={'aq-badge pay pay-' + state.tone}>{state.text}</i>
      </header>

      {buy.code ? (
        <GiftCode code={buy.code} />
      ) : (
        <p className="gf-block__wait">
          {offline
            ? 'Дані сертифіката недоступні: реєстр не відповів. Код зʼявиться, щойно звʼязок відновиться.'
            : buy.gap && buy.state === 'active'
              ? 'Код сховано: адреса в замовленні не та, що в реєстрі. Зʼясуйте з покупцем, куди надсилати, ' +
                'і збережіть правильну через «Редагувати замовлення» — код зʼявиться.'
              : buy.state === 'waiting'
              ? 'Код зʼявиться після оплати'
              : buy.state === 'blocked'
                ? 'Сертифікат заблоковано' + (buy.note ? ': ' + buy.note : '') + ' — код не діє'
                : 'Реєстр не показує цієї купівлі — подивіться у «Промокоди → Сертифікати»'}
        </p>
      )}

      <dl className="gf-facts">
        <dt>На імʼя</dt>
        <dd>
          <b>{buy.toName || '—'}</b>
        </dd>
        <dt>{online ? 'Надіслати' : 'Куди'}</dt>
        <dd>
          {online ? (
            <GiftContact via={buy.via} at={buy.at} verified={buy.verified} />
          ) : (
            addressLine(o.customer as never) || '—'
          )}
        </dd>
        {!online ? (
          <>
            <dt>Отримувач</dt>
            <dd>
              {receiver ? (
                <>
                  {receiver.name}
                  {receiver.name && receiver.phone ? ' · ' : ''}
                  <a href={'tel:' + receiver.phone.replace(/[^\d+]/g, '')}>{receiver.phone}</a>
                </>
              ) : (
                'покупець'
              )}
            </dd>
            <dt>Доставка</dt>
            <dd>{ship ? 'сплачено онлайн, ' + fmt(ship) + ' грн' : 'платить отримувач'}</dd>
          </>
        ) : null}
        {cert ? <GiftCabinet c={{ ...cert, who: cert.owner?.who }} busy={busy} onMail={onMail} /> : null}
        {buy.used ? (
          <>
            <dt>Залишок</dt>
            <dd>
              {fmt(buy.left)} із {fmt(buy.nominal)} грн
            </dd>
          </>
        ) : null}
      </dl>

      {/* Адресу правив менеджер — це не підробка, а виправлення:
          показуємо обидві, без тривоги. */}
      {buy.gap ? (
        <p className={'ao-note' + (buy.gap.edited ? '' : ' ao-note--gap')}>
          {buy.gap.edited ? 'Адресу виправлено в адмінці. ' : 'Адреси розійшлись. '}
          У замовленні: {buy.gap.here || '—'}. У реєстрі: {buy.gap.there}.
        </p>
      ) : null}

      {!buy.verified ? (
        <p className="ao-note ao-note--gap">
          Не звірено з реєстром: імʼя, контакт і отримувач — із замовлення. Перш ніж надсилати код,
          звірте їх у «Промокоди → Сертифікати».
        </p>
      ) : null}
      {buy.state === 'active' && o.status === 'cancelled' ? (
        <p className="ao-note ao-note--gap">
          Замовлення скасоване, а сертифікат досі діє. Поверніть покупцеві гроші — і код
          заблокується сам.
        </p>
      ) : null}
    </section>
  );
}
