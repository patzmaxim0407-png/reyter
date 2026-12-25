'use client';

import { useEffect, useId, useRef, useState, type RefObject } from 'react';
import { useLang } from './LangProvider';
import type { Promo } from '@/lib/promo';
import { uah } from '@/lib/catalog';

/* Поле промокоду й сертифіката — одне на двох: людина тримає в
   руках «код» і не мусить знати, котрий він.

   Власного стану про застосоване тут немає навмисно: його тримає
   сторінка оформлення. Інакше при зміні кошика рядок знижки
   зникав би, а зелений бейдж «код застосовано» лишався — покупець
   бачив би два різні твердження одночасно. */

function Badge({
  at,
  code,
  whole,
  note,
  more,
  sum,
  remove,
  onDrop
}: {
  /** Сюди стає фокус, коли код щойно застосували. */
  at: RefObject<HTMLDivElement | null>;
  code: string;
  /** Код сертифіката не ламаємо; промокод буває довший за телефон. */
  whole?: boolean;
  note: string;
  more?: string;
  /** Готовий рядок суми. */
  sum: string;
  remove: string;
  /** byKeys — натиснули з клавіатури. */
  onDrop(byKeys: boolean): void;
}) {
  return (
    <div className="promo promo--on" ref={at} tabIndex={-1} role="group" aria-label={[code, note, more, '−' + sum].filter(Boolean).join(', ')}>
      <div className="promo__badge">
        <b className={whole ? 'is-whole' : undefined}>{code}</b>
        <span>{note}</span>
        {more ? <span>{more}</span> : null}
      </div>
      <span className="promo__sum">−{sum}</span>
      <button className="promo__remove" type="button" aria-label={remove} onClick={(e) => onDrop(e.detail === 0)}>
        ✕
      </button>
    </div>
  );
}

export default function PromoField({
  promo,
  discount,
  partial,
  gift,
  taken,
  code,
  message,
  busy,
  onCode,
  onApply,
  onDropPromo,
  onDropGift
}: {
  promo: Promo | null;
  discount: number;
  partial: boolean;
  /** off — скільки з нього спишеться за цей кошик. */
  gift: { code: string; left: number; off: number; present: string } | null;
  /** Скільки разів сертифікат узяли з рядка пропозиції: він щоразу зникає
   *  разом із фокусом. */
  taken: number;
  /** Вписане в поле. Його тримає сторінка: про код, забутий без
   *  «Застосувати», вона мусить знати перед оплатою. */
  code: string;
  /** quiet — те саме вже сказано біля кнопки: вдруге не озвучуємо. */
  message: { ok: boolean; text: string; quiet?: boolean } | null;
  busy: boolean;
  onCode(raw: string): void;
  /** Чому код не підійшов; '' — діє. */
  onApply(): Promise<string | null>;
  onDropPromo(): void;
  onDropGift(): void;
}) {
  const { t, lang } = useLang();
  const input = useRef<HTMLInputElement>(null);
  const hint = useId();
  const label = t(promo ? 'giftpay.field' : gift ? 'promo.placeholder' : 'giftpay.placeholder');

  /* Хрестик зник разом із бейджем — разом із ним зник би й фокус.
     Лише для клавіатури: після дотику поле відкрило б свою. */
  const back = useRef(false);
  useEffect(() => {
    if (!back.current || (promo && gift)) return;
    back.current = false;
    input.current?.focus();
  }, [promo, gift]);
  const dropped = (drop: () => void) => (byKeys: boolean) => {
    back.current = byKeys;
    drop();
  };

  /* Після успіху фокус — на рядок застосованого коду. */
  const promoAt = useRef<HTMLDivElement>(null);
  const giftAt = useRef<HTMLDivElement>(null);
  const [landed, setLanded] = useState({ n: 0, had: false });
  useEffect(() => {
    if (landed.n) ((!landed.had && giftAt.current) || promoAt.current || giftAt.current)?.focus({ preventScroll: true });
  }, [landed]);
  useEffect(() => {
    if (taken) giftAt.current?.focus({ preventScroll: true });
  }, [taken]);

  async function apply() {
    if (busy || !code.trim()) return;
    const had = !!gift;
    const why = await onApply();
    /* Після відмови код правлять, після успіху дивляться на суму:
       клавіатура телефона її закривала б. */
    if (why !== '') return input.current?.focus();
    input.current?.blur();
    setLanded((v) => ({ n: v.n + 1, had }));
  }

  return (
    <>
      {promo ? (
        <Badge
          at={promoAt}
          code={promo.code ?? ''}
          note={t('promo.applied')}
          sum={uah(discount, lang)}
          remove={t('promo.remove')}
          onDrop={dropped(onDropPromo)}
        />
      ) : null}
      {promo && partial ? <p className="promo__hint is-ok">{t('promo.partial')}</p> : null}

      {gift ? (
        <Badge
          at={giftAt}
          code={gift.code}
          whole
          more={gift.present}
          note={t('giftpay.applied').replace('{sum}', uah(gift.left, lang))}
          sum={uah(gift.off, lang)}
          remove={t('giftpay.remove')}
          onDrop={dropped(onDropGift)}
        />
      ) : null}

      {promo && gift ? null : (
        <div className="promo">
          <input
            ref={input}
            value={code}
            placeholder={label}
            aria-label={label}
            aria-invalid={message && !message.ok ? true : undefined}
            aria-describedby={message ? hint : undefined}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => onCode(e.target.value)}
            onKeyDown={(e) => {
              // інакше Enter у цьому полі відправляв би всю форму
              if (e.key !== 'Enter') return;
              e.preventDefault();
              void apply();
            }}
          />
          <button
            className="btn btn--ghost btn--sm"
            type="button"
            disabled={busy || !code.trim()}
            onClick={() => void apply()}
          >
            {busy ? t('promo.checking') : t('promo.apply')}
          </button>
        </div>
      )}
      {message ? (
        <p id={hint} role={message.quiet ? undefined : 'status'} className={'promo__hint' + (message.ok ? ' is-ok' : ' is-err')}>
          {message.text}
        </p>
      ) : null}
    </>
  );
}
