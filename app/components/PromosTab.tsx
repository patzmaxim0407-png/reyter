'use client';

import { useLang } from './LangProvider';
import type { User } from 'firebase/auth';
import { useRouter } from 'next/navigation';
import AuthPanel from './AuthPanel';
import { Wallet } from './Wallet';
import type { useWallet } from './useWallet';
import { useToast } from './Toasts';
import { copyText } from '@/lib/copy';
import { resendVerification } from '@/lib/firebase';
import * as cart from '@/lib/cart';
import { giftSaveCode, promoSaveCode, type Promo } from '@/lib/promo';
import { promoCard } from '@/lib/account';
import { catTitle, type Catalogue } from '@/lib/catalog';

/* Кнопку «Надіслати лист ще раз» поставить новий вигляд Wallet:
   обробник для неї вже тут. */
const mail = { onResend: resendVerification };

/* Персональні знижки покупця: сертифікати й промокоди. Одне одного
   не чекає, і відмова одного другого не ховає.

   Список щоразу перечитується з бази: після замовлення лічильник
   змінився, і код міг стати вичерпаним. Показати вчорашній стан
   означало б пообіцяти знижку, якої вже немає. */

export default function PromosTab({
  c,
  user,
  list,
  wallet
}: {
  c: Catalogue;
  user: User | null;
  /* Коди вантажить сторінка кабінету — їх кількість видно ще
     й у шапці, тож джерело має бути одне. null — ще вантажимо. */
  list: Promo[] | null;
  /* Сертифікати — з тієї ж причини. */
  wallet: ReturnType<typeof useWallet>;
}) {
  const { t, lang } = useLang();
  const toast = useToast();
  const router = useRouter();

  const copy = (code: string) =>
    void copyText(code).then((done) =>
      toast(t(done ? 'acc.promoCopied' : 'cart.copyFail'), done ? 'success' : 'plain')
    );

  const deps = {
    t,
    categoryTitle: (id: string) => catTitle(c, id),
    productName: (id: string) => c.products.find((p) => p.id === id)?.name ?? ''
  };

  if (!user) {
    return (
      <>
        <p className="account-note">{t('acc.promosGuest')}</p>
        <AuthPanel note={false} />
      </>
    );
  }

  const cards = (list ?? []).map((p) => promoCard(p, deps));

  let promos: React.ReactNode;
  if (list === null) promos = <p className="account-note">{t('acc.loading')}</p>;
  else if (!list.length) {
    promos = (
      <div className="empty-state">
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M20 12a2 2 0 0 1 0-4V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v2a2 2 0 0 1 0 4 2 2 0 0 1 0 4v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2a2 2 0 0 1 0-4Z" />
          <path d="M12 7v10" />
        </svg>
        <strong>{t('acc.noPromos')}</strong>
        {t('acc.noPromosNote')}
      </div>
    );
  } else {
    promos = (
    <>
      <p className="account-note">{t('acc.promosNote')}</p>
      {cards.map((card) => {
        return (
          <article className={'mypromo' + (card.ok ? '' : ' is-off')} key={card.code}>
            <div className="mypromo__top">
              <b className="mypromo__code">{card.code}</b>
              <span className="mypromo__value">{card.value}</span>
              <span className={'mypromo__state' + (card.ok ? ' is-live' : '')}>{card.label}</span>
            </div>
            <p className="mypromo__terms">{card.terms}</p>
            {/* У неактивного коду кнопок немає взагалі — ані
                застосувати, ані скопіювати */}
            {card.ok ? (
              <div className="mypromo__actions">
                <button
                  className="btn btn--primary btn--sm"
                  type="button"
                  onClick={() => {
                    /* Код лягає у сховище, а не в кошик: умови
                       все одно перечитає сторінка оформлення */
                    promoSaveCode(card.code);
                    toast(t('acc.promoReady'), 'success');
                  }}
                >
                  {t('acc.applyPromo')}
                </button>
                <button
                  className="btn btn--ghost btn--sm"
                  type="button"
                  onClick={() => copy(card.code)}
                >
                  {t('acc.copyPromo')}
                </button>
              </div>
            ) : null}
          </article>
        );
      })}
    </>
    );
  }

  return (
    <Wallet
      {...mail}
      certs={wallet.certs}
      fail={wallet.fail}
      hint={wallet.hint}
      verified={wallet.verified}
      lang={lang}
      promos={promos}
      promoCount={cards.filter((x) => x.ok).length}
      onUse={(code) => {
        giftSaveCode(code, user?.uid);
        toast(t('gift.used'), 'success');
        router.push((lang === 'en' ? '/en' : '') + (cart.count(c) ? '/checkout' : '/#catalog'));
      }}
      onCopy={copy}
      onAdd={wallet.add}
      onRetry={() => void wallet.retry()}
    />
  );
}
