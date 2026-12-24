'use client';

import { useId, useRef, useState } from 'react';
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
  code,
  note,
  sum,
  remove,
  onDrop
}: {
  code: string;
  note: string;
  /** Готовий рядок суми. */
  sum: string;
  remove: string;
  onDrop(): void;
}) {
  return (
    <div className="promo promo--on">
      <div className="promo__badge">
        <b>{code}</b>
        <span>{note}</span>
      </div>
      <span className="promo__sum">−{sum}</span>
      <button className="promo__remove" type="button" aria-label={remove} onClick={onDrop}>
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
  message,
  busy,
  onApply,
  onDropPromo,
  onDropGift
}: {
  promo: Promo | null;
  discount: number;
  partial: boolean;
  /** off — скільки з нього спишеться за цей кошик. */
  gift: { code: string; left: number; off: number } | null;
  message: { ok: boolean; text: string } | null;
  busy: boolean;
  /** false — код не прийнято: лишаємо його в полі, щоб виправити
   *  одну літеру, а не набирати все наново. */
  onApply(raw: string): Promise<boolean>;
  onDropPromo(): void;
  onDropGift(): void;
}) {
  const { t, lang } = useLang();
  const [code, setCode] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const hint = useId();
  const label = t(promo ? 'giftpay.field' : gift ? 'promo.placeholder' : 'giftpay.placeholder');

  async function apply() {
    if (busy || !code.trim()) return;
    if (await onApply(code)) setCode('');
    input.current?.focus();
  }

  return (
    <>
      {promo ? (
        <Badge
          code={promo.code ?? ''}
          note={t('promo.applied')}
          sum={uah(discount, lang)}
          remove={t('promo.remove')}
          onDrop={onDropPromo}
        />
      ) : null}
      {promo && partial ? <p className="promo__hint is-ok">{t('promo.partial')}</p> : null}

      {gift ? (
        <Badge
          code={gift.code}
          // нерозривний пробіл: інакше «грн» лишається саме в рядку
          note={t('giftpay.applied').replace('{sum}', uah(gift.left, lang).replace(/ /g, '\u00a0'))}
          sum={uah(gift.off, lang)}
          remove={t('giftpay.remove')}
          onDrop={onDropGift}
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
            onChange={(e) => setCode(e.target.value)}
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
        <p id={hint} role="status" className={'promo__hint' + (message.ok ? ' is-ok' : ' is-err')}>
          {message.text}
        </p>
      ) : null}
    </>
  );
}
