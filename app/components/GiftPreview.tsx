'use client';

import { useEffect, useLayoutEffect, useRef, type ReactNode } from 'react';
import GiftArt, { GiftSumText } from './GiftArt';
import { useLang } from './LangProvider';
import { fmt } from '@/lib/catalog';
import { GIFT_MIN, giftNominal } from '@/lib/gift';

/* Напис, який завжди вміщується у своє поле. Імʼя буває і на
   шістдесят знаків, а сума — «900 000 грн»: зменшуємо шрифт, доки
   вміст не ляже в рамку. Розміри в cqw, тож підібране один раз
   лишається правильним на будь-якій ширині. */
const useEarly = typeof window === 'undefined' ? useEffect : useLayoutEffect;

function Fit({ className, text, children }: { className: string; text: string; children: ReactNode }) {
  const box = useRef<HTMLSpanElement>(null);

  useEarly(() => {
    const el = box.current;
    const inner = el?.firstElementChild as HTMLElement | null;
    if (!el || !inner) return;
    const fit = () => {
      const css = getComputedStyle(el);
      const w = el.clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight);
      for (let k = 1; k >= 0.3; k -= 0.05) {
        el.style.setProperty('--fit', k.toFixed(2));
        if (inner.scrollWidth <= w + 0.5 && inner.offsetHeight <= el.clientHeight) break;
      }
    };
    fit();
    // міряли запасним шрифтом — переміряти, коли приїде справжній
    let alive = true;
    void document.fonts?.ready.then(() => alive && fit());
    return () => {
      alive = false;
    };
  }, [text]);

  return (
    <span className={className} ref={box}>
      <span>{children}</span>
    </span>
  );
}

export default function GiftPreview({ amount, name }: { amount: string; name: string }) {
  const { t, lang } = useLang();
  const { value } = giftNominal(amount);
  const clean = name.trim();
  const cur = t('gift.currency');

  return (
    <figure className="gift-preview">
      <GiftArt alt={t('gift.alt')} sizes="(max-width: 980px) 92vw, 480px">
        <Fit className={'gift-art__name' + (clean ? '' : ' is-empty')} text={clean || cur}>
          {clean || t('gift.previewName')}
        </Fit>
        <Fit className={'gift-art__sum' + (value ? '' : ' is-empty')} text={value + cur}>
          {value ? (
            <GiftSumText text={lang === 'en' ? cur + ' {sum}' : '{sum} ' + cur} sum={fmt(value)} />
          ) : (
            <GiftSumText text={t('gift.from')} sum={fmt(GIFT_MIN)} />
          )}
        </Fit>
      </GiftArt>
      <figcaption>{t('gift.preview')}</figcaption>
    </figure>
  );
}
