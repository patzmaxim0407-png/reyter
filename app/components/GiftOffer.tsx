'use client';

import { uah } from '@/lib/catalog';
import { t } from '@/lib/i18n';
import type { Lang } from '@/lib/types';
import type { WalletCert } from '@/lib/wallet';

/* Рядок над полем коду: сертифікат, який людина вже має, або
   підказка, що він на неї чекає. Сам нічого не застосовує. */
export default function GiftOffer({
  certs,
  hint,
  busy,
  lang,
  onUse
}: {
  /** Лише свої, діючі, із залишком; більший — перший. */
  certs: WalletCert[];
  /** Скільки зараз коштують товари. */
  goods: number;
  hint: '' | 'phone' | 'mail';
  /** Код, який саме зараз застосовується. */
  busy: string;
  lang: Lang;
  onUse(code: string): void;
}) {
  if (!certs.length) {
    return hint ? <p className="promo__hint" role="status">{t(hint === 'mail' ? 'giftpay.hintMail' : 'giftpay.hintPhone', lang)}</p> : null;
  }
  const more = certs.length - 2;
  return (
    <div className="gift-offer">
      {certs.slice(0, 2).map((x) => (
        <div className="promo" key={x.code}>
          <span>{t('giftpay.yours', lang)} · {uah(x.left, lang)}</span>
          <button className="btn btn--ghost btn--sm" type="button" disabled={!!busy} onClick={() => onUse(x.code)}>
            {busy === x.code ? t('promo.checking', lang) : t('promo.apply', lang)}
          </button>
        </div>
      ))}
      {more > 0 ? <p className="promo__hint">{t('giftpay.moreInAccount', lang).replace('{n}', String(more))}</p> : null}
    </div>
  );
}
