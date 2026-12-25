'use client';

import { useEffect, useRef, useState } from 'react';
import { Icon, Label, linked, money, reveal, say, Say, Sum } from './WalletPaper';
import { t } from '@/lib/i18n';
import type { Lang } from '@/lib/types';
import type { WalletCert } from '@/lib/wallet';

/* Вхід уже є на цій самій сторінці, над кроком 1, і відкривається
   вікном. Перехід у кабінет стер би все, що людина вписала. */
function toSignIn() {
  const button = document.querySelector<HTMLElement>('.checkout-auth button');
  if (!button) return;
  button.focus({ preventScroll: true });
  reveal(button, 'center');
}

const OFFERED = 2;

/* Рядок над полем коду: сертифікат, який людина вже має, або
   підказка, що він на неї чекає. Сам нічого не застосовує. */
export default function GiftOffer({
  certs,
  goods,
  hint,
  busy,
  lang,
  member,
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
  /** Чи людина ввійшла: гостеві радимо вхід, їй — підтвердити пошту. */
  member: boolean;
  onUse(code: string): void;
}) {
  const [all, setAll] = useState(false);
  const list = useRef<HTMLUListElement>(null);
  const shown = all ? certs : certs.slice(0, OFFERED);
  const rest = certs.length - shown.length;

  // решта розгортається тут же: фокус — на перший із тих, що відкрились
  useEffect(() => {
    if (all) list.current?.children[OFFERED]?.querySelector('button')?.focus({ preventScroll: true });
  }, [all]);

  const hinted = !certs.length && hint;
  const title = say(hint === 'mail' ? 'giftpay.offerMail' : 'giftpay.offerPhone', lang);
  const text = say(hint !== 'mail' ? 'giftpay.offerText' : member ? 'giftpay.offerMember' : 'giftpay.offerGuest', lang);

  return (
    <>
      {/* Підказка зʼявляється, поки людина вписує телефон деінде. Щоб
          зчитувач її почув, місце для неї має стояти на сторінці завжди */}
      <Say text={hinted ? `${title}. ${text.replace(/[[\]]/g, '')}` : ''} />

      {hinted ? (
        <div className="gift-offer gift-offer--hint wallet-paper">
          <p>
            <b>{title}</b>
            {linked(text, (words) => <button type="button" className="wallet-link" onClick={toSignIn}>{words}</button>)}
          </p>
        </div>
      ) : null}

      {shown.length ? (
        <div className="gift-offer" role="group" aria-label={say('wallet.title', lang)}>
          <ul ref={list}>
            {shown.map((c) => {
              const mine = busy === c.code;
              return (
                <li key={c.code} className="gift-offer__cert wallet-paper">
                  <p className="gift-offer__name">{say(c.toName ? 'giftpay.offerTo' : 'giftpay.offerOne', lang)} <b>{c.toName}</b></p>
                  <Sum n={c.left} lang={lang} />
                  {goods > 0 ? (
                    <p className="gift-offer__effect">
                      {c.left > goods
                        ? say('giftpay.offerCoversLeft', lang, { rest: money(c.left - goods, lang) })
                        : say(c.left === goods ? 'giftpay.offerCovers' : 'giftpay.offerPart', lang, { left: money(c.left, lang) })}
                    </p>
                  ) : null}
                  <button
                    type="button"
                    className={'btn btn--light btn--sm' + (mine ? ' is-busy' : busy ? ' is-disabled' : '')}
                    aria-disabled={!!busy}
                    aria-label={mine ? undefined : say(c.toName ? 'giftpay.offerUseOf' : 'giftpay.offerUse', lang, { name: c.toName, left: money(c.left, lang) })}
                    onClick={() => {
                      // не disabled: фокус лишається тут, хоч би чим скінчилось
                      if (!busy) onUse(c.code);
                    }}
                  >
                    <Label idle={t('acc.applyPromo', lang)} wait={t('promo.checking', lang)} busy={mine} />
                  </button>
                </li>
              );
            })}
            {rest > 0 ? (
              <li className="gift-offer__more">
                <button type="button" className="wallet-edge wallet-edge--more wallet-paper" onClick={() => setAll(true)}>
                  {say('wallet.showMore', lang, { n: rest })}
                  <Icon name="down" />
                </button>
              </li>
            ) : null}
          </ul>
          {certs.length > 1 ? <p className="gift-offer__foot">{say('wallet.oneAtOnce', lang)}</p> : null}
        </div>
      ) : null}
    </>
  );
}
