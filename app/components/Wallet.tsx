'use client';

import { useId, useRef, useState, type ReactNode } from 'react';
import { uah } from '@/lib/catalog';
import { t as text } from '@/lib/i18n';
import type { Lang } from '@/lib/types';
import { walletAlive, type WalletAdded, type WalletCert } from '@/lib/wallet';

/** Вкладка «Мої знижки» цілком: сертифікати й промокоди. */
export interface WalletProps {
  /** null — ще вантажимо або не завантажились (тоді fail). */
  certs: WalletCert[] | null;
  /** Реєстр мовчить: гроші цілі, показати нема що. */
  fail: boolean;
  hint: '' | 'phone' | 'mail';
  /** Чи підтверджена пошта входу. */
  verified: boolean;
  lang: Lang;
  /** Промокоди: нотатка, картки або «немає». */
  promos: ReactNode;
  /** Скільки діючих промокодів. */
  promoCount: number;
  onUse(code: string): void;
  onCopy(code: string): void;
  /** '' — додано; інакше причина. */
  onAdd(code: string): Promise<WalletAdded>;
  onRetry(): void;
}

const WHY: Readonly<Record<Exclude<WalletAdded, ''>, string>> = {
  shape: 'gift.codeShape',
  missing: 'gift.codeMissing',
  blocked: 'gift.codeBlocked',
  empty: 'gift.codeEmpty',
  often: 'wal.often',
  off: 'gift.codeFail'
};

/* Проста розмітка: дані й дії справжні, вигляд ще прийде від
   дизайну під ці самі props. */
export function Wallet({ certs, fail, hint, verified, lang, promos, onUse, onCopy, onAdd, onRetry }: WalletProps) {
  const t = (key: string) => text(key, lang);
  const list = certs ?? [];
  const spent = list.filter((c) => c.state === 'active' && !c.left);
  const add = <AddCert lang={lang} onAdd={onAdd} />;

  const notes = (
    <>
      {fail ? (
        <p className="account-note account-note--warn" role="status">
          {t('wal.fail')}{' '}
          <button className="btn btn--ghost btn--sm" type="button" onClick={onRetry}>
            {t('wal.retry')}
          </button>
        </p>
      ) : null}
      {!verified ? <p className="account-note">{t('wal.verify')}</p> : null}
      {hint ? <p className="account-note">{t(hint === 'phone' ? 'wal.hintPhone' : 'wal.hintMail')}</p> : null}
    </>
  );

  if (!list.length) {
    return (
      <>
        {notes}
        {promos}
        {add}
      </>
    );
  }

  return (
    <>
      <section aria-labelledby="walletTitle">
        <h2 id="walletTitle">{t('wal.title')}</h2>
        {notes}
        {list.filter((c) => !spent.includes(c)).map((c) => (
          <Card key={c.code} c={c} lang={lang} onUse={onUse} onCopy={onCopy} />
        ))}
        {spent.length ? (
          <details>
            <summary>{t('wal.spent').replace('{n}', String(spent.length))}</summary>
            {spent.map((c) => (
              <Card key={c.code} c={c} lang={lang} onUse={onUse} onCopy={onCopy} />
            ))}
          </details>
        ) : null}
        {add}
      </section>
      <section aria-labelledby="promosTitle">
        <h2 id="promosTitle">{t('wal.promos')}</h2>
        {promos}
      </section>
    </>
  );
}

function Card({ c, lang, onUse, onCopy }: { c: WalletCert; lang: Lang } & Pick<WalletProps, 'onUse' | 'onCopy'>) {
  const t = (key: string) => text(key, lang);
  const alive = walletAlive(c);
  const use = (
    <button key="use" className={'btn btn--sm ' + (c.mine ? 'btn--primary' : 'btn--ghost')} type="button" onClick={() => onUse(c.code)}>
      {t('acc.applyPromo')}
    </button>
  );
  const copy = (
    <button key="copy" className={'btn btn--sm ' + (c.mine ? 'btn--ghost' : 'btn--primary')} type="button" onClick={() => onCopy(c.code)}>
      {t('acc.copyPromo')}
    </button>
  );
  const about = [
    c.toName ? t(c.mine ? 'wal.for' : 'wal.gift').replace('{name}', c.toName) : c.mine ? '' : t('wal.giftNoName'),
    c.left && c.left < c.nominal ? t('wal.used').replace('{sum}', uah(c.nominal - c.left, lang)).replace('{of}', uah(c.nominal, lang)) : '',
    alive ? t('wal.forever') : ''
  ];
  return (
    <article className={'mypromo wallet-cert' + (alive ? '' : ' is-off')} data-code={c.code}>
      <div className="mypromo__top">
        <b className="mypromo__value">{uah(c.left, lang)}</b>
        <span className="mypromo__code">{c.code}</span>
      </div>
      <p className="mypromo__terms">{about.filter(Boolean).join(' · ')}</p>
      {c.state === 'blocked' ? <p className="mypromo__terms">{t('gift.codeBlocked')}</p> : null}
      {alive ? <div className="mypromo__actions">{c.mine ? [use, copy] : [copy, use]}</div> : null}
    </article>
  );
}

function AddCert({ lang, onAdd }: Pick<WalletProps, 'lang' | 'onAdd'>) {
  const t = (key: string) => text(key, lang);
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<{ bad: boolean; key: string } | null>(null);

  async function submit() {
    if (busy) return;
    setBusy(true);
    setSaid(null);
    const why = await onAdd(code).catch((): WalletAdded => 'off');
    setBusy(false);
    if (why) {
      setSaid({ bad: true, key: WHY[why] });
      input.current?.focus();
      return;
    }
    setCode('');
    setSaid({ bad: false, key: 'wal.added' });
  }

  return (
    <form
      className="wallet-add"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <div className="field">
        <label htmlFor={id}>{t('wal.add')}</label>
        <div className="gift-check__row">
          <input
            id={id}
            ref={input}
            className={said?.bad ? 'is-invalid' : undefined}
            aria-invalid={!!said?.bad}
            aria-describedby={said ? id + 'said' : undefined}
            value={code}
            placeholder="RG-XXXXX-XXXXX"
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            maxLength={200}
            onChange={(e) => {
              setCode(e.target.value);
              setSaid(null);
            }}
          />
          <button className="btn btn--ghost" type="submit" disabled={busy || !code.trim()}>
            {t(busy ? 'promo.checking' : 'wal.addButton')}
          </button>
        </div>
        <p className={said?.bad ? 'gift-err' : undefined} id={id + 'said'} role="status">
          {said ? t(said.key) : ''}
        </p>
      </div>
    </form>
  );
}
