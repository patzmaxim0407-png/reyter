'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { GiftSumText } from './GiftArt';
import { fmt, uah } from '@/lib/catalog';
import type { CodeWhy } from '@/lib/gift-checkout';
import { t, type UIKey } from '@/lib/i18n';
import type { Lang } from '@/lib/types';
import type { WalletAdded } from '@/lib/wallet';

/* Спільне для сертифікатів у кабінеті, в оформленні й на /gift:
   папір, сума, іконки, слова. Стилі — styles/wallet.css.
   У текстах {…} — місце для даних, […] — слова, що стають посиланням. */

/** Тире не починає рядка, «Кому:» не відривається від імені, а взірець
 *  коду не рветься на дефісі. */
export const neat = (text: string) => text.replace(/ —/g, '\u00a0—').replace(/: /g, ':\u00a0').replace(/-(?=X)/g, '-\u2060');

export const say = (key: UIKey, lang: Lang, by: Readonly<Record<string, string | number>> = {}) =>
  neat(t(key, lang).replace(/\{(\w+)\}/g, (_, name: string) => String(by[name] ?? '')));

/** Сума всередині речення: «грн» не відривається від числа. */
export const money = (n: number, lang: Lang) => uah(n, lang).replace(/ /g, '\u00a0');

export const calm = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Догорнути рівно настільки, щоб елемент було видно цілим. */
export const reveal = (el: HTMLElement, block: ScrollLogicalPosition = 'nearest') =>
  el.scrollIntoView({ block, behavior: calm() ? 'instant' : 'smooth' });

/** Речення, у якому [частина] — посилання або кнопка. */
export function linked(text: string, link: (words: string) => ReactNode): ReactNode {
  const [before, words, after] = text.split(/[[\]]/);
  return words ? <>{before}{link(words)}{after}</> : text;
}

/* Рядок для зчитувача екрана. Місце стоїть завжди, інакше оголошення
   не прозвучить, а сам текст за дві секунди зникає: те саме написано на
   папірці, і хто гортає сторінку, чув би його двічі. */
export function Say({ text }: { text: string }) {
  const [said, setSaid] = useState(false);
  useEffect(() => {
    setSaid(false);
    const timer = setTimeout(() => setSaid(true), 2000);
    return () => clearTimeout(timer);
  }, [text]);
  return <p className="wallet__sr" role="status">{said ? '' : text}</p>;
}

/** Сума тими самими тонкими цифрами, що в полі на сертифікаті. */
export function Sum({ n, lang }: { n: number; lang: Lang }) {
  return (
    <span className="wallet-sum">
      <GiftSumText text={uah(0, lang).replace('0', '{sum}')} sum={fmt(n)} />
    </span>
  );
}

const ICONS = {
  down: 'm6 9.5 6 6 6-6',
  plus: 'M12 5v14M5 12h14',
  copy: 'M9 9h10v11H9zM15 5H5v11'
} as const;

export function Icon({ name }: { name: keyof typeof ICONS }) {
  return (
    <svg className="wallet-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={ICONS[name]} />
    </svg>
  );
}

/** Напис кнопки, що чекає відповіді. Обидва слова лежать в одній
    клітинці, тож від дотику кнопка не міняє ширини. */
export function Label({ idle, wait, busy }: { idle: string; wait: string; busy: boolean }) {
  return (
    <span className={'wallet-label' + (busy ? ' is-busy' : '')}>
      <span>{idle}</span>
      <span>{wait}</span>
    </span>
  );
}

/* ---------- Відповіді на код ---------- */

export type Why = CodeWhy | Exclude<WalletAdded, ''>;

/** Причина → ключ тексту. */
export const WHY: Readonly<Record<Why, UIKey>> = {
  need: 'gift.codeNeed',
  chars: 'gift.codeChars',
  promo: 'gift.codePromo',
  shape: 'giftpay.shape',
  missing: 'gift.codeMissing',
  blocked: 'gift.codeBlocked',
  empty: 'gift.codeEmpty',
  often: 'gift.failOften',
  off: 'gift.codeFail'
};
