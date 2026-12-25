'use client';

import { useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useLang } from './LangProvider';
import { useToast } from './Toasts';
import { keepQuietly } from './useWallet';
import { say, WHY, type Why } from './WalletPaper';
import * as fb from '@/lib/firebase';
import { uah } from '@/lib/catalog';
import { giftCheck, type GiftChecked } from '@/lib/gift-api';
import { findCode, whyNot } from '@/lib/gift-checkout';
import { giftSaveCode } from '@/lib/promo';

/* «Уже маєте сертифікат?» — код, залишок і одна кнопка, щоб піти
   за покупками. Самі гроші спише оформлення. */
export default function GiftCheck() {
  const { t, lang } = useLang();
  const toast = useToast();
  const router = useRouter();
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [found, setFound] = useState<GiftChecked | null>(null);
  const [bad, setBad] = useState<Why | ''>('');
  const input = useRef<HTMLInputElement>(null);
  // відповідь на попередній код не має зʼявитись під новим
  const seq = useRef(0);

  function fail(why: Why) {
    setBad(why);
    input.current?.focus();
  }

  async function check() {
    if (busy) return;
    // вставляють і з підписом, і без «RG-» — як в оформленні
    const clean = findCode(code);
    setFound(null);
    setBad('');
    // недописаний код видно й без воркера
    if (!clean) return fail(whyNot(code));
    const my = ++seq.current;
    setBusy(true);
    const settings = (await fb.loadNotifySettings()) as { workerUrl?: string } | null;
    const res = await giftCheck(String(settings?.workerUrl || ''), clean);
    setBusy(false);
    if (my !== seq.current) return;
    if (!res.valid) return fail(res.reason || 'off');
    if (!res.left) return fail('empty');
    setCode(clean);
    setFound(res);
  }

  function use() {
    if (!found) return;
    giftSaveCode(found.code);
    void keepQuietly(found.code);
    toast(t('gift.used'), 'success');
    router.push((lang === 'en' ? '/en' : '') + '/#catalog');
  }

  return (
    <section className="gift-box gift-check" id="gift-check" aria-labelledby="giftCheckTitle">
      <h2 id="giftCheckTitle">{t('gift.checkTitle')}</h2>
      <p className="gift-check__note" id="giftCodeNote">{t('gift.checkNote')}</p>
      <form
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          void check();
        }}
      >
        <div className="field">
          <label htmlFor="giftCode">{t('gift.code')}</label>
          <div className="gift-check__row">
            <input
              id="giftCode"
              ref={input}
              className={bad ? 'is-invalid' : undefined}
              aria-invalid={!!bad}
              aria-describedby={bad ? 'giftCodeErr' : 'giftCodeNote'}
              value={code}
              placeholder="RG-XXXXX-XXXXX"
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              onChange={(e) => {
                seq.current++;
                setCode(e.target.value);
                setFound(null);
                setBad('');
              }}
            />
            <button className="btn btn--ghost" type="submit" disabled={busy}>
              {busy ? t('promo.checking') : t('gift.check')}
            </button>
          </div>
          {bad ? (
            <p className="gift-err" id="giftCodeErr" role="alert">{say(WHY[bad], lang)}</p>
          ) : null}
        </div>
      </form>
      <div role="status">
        {found ? (
          <div className="gift-check__found">
            <p>
              {t('gift.left')
                .replace('{left}', uah(found.left, lang))
                .replace('{sum}', lang === 'en' ? uah(found.nominal, lang) : uah(found.nominal, lang).replace(/\s*грн$/, ''))}
            </p>
            <button className="btn btn--primary" type="button" onClick={use}>{t('gift.use')}</button>
          </div>
        ) : null}
      </div>
    </section>
  );
}
