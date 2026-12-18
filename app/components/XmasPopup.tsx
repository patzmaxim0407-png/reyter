'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { usePathname } from 'next/navigation';
import { useLang } from '@/components/LangProvider';
import { lockScroll, unlockScroll } from '@/lib/scroll-lock';
import {
  nextXmasVisit,
  xmasPopupLive,
  xmasPopupPath,
  XMAS_POPUP_SECONDS,
  XMAS_SESSION_KEY,
  XMAS_VISITS_KEY
} from '@/lib/xmas-popup';
import '@/styles/xmas-popup.css';

/* Різдвяне вікно з промокодом XMAS10. Сезонне, до кінця 26 грудня
   2026 за Києвом; правила й перелік того, що прибрати, — у
   lib/xmas-popup.ts.

   Зʼявляється на першій «спокійній» сторінці візиту (не оформлення
   й не подяка), висить 5 секунд і зникає саме; раніше — хрестиком,
   Esc або дотиком повз картинку. Поки картинка не завантажилась,
   нічого не показуємо, тож у верстці нічого не зсувається. */

const SRC = '/assets/images/Xmas2026/xmas10-popup.webp';
const FADE_MS = 240;

const LABEL = {
  uk: 'Різдвяна знижка: промокод XMAS10, 25–26 грудня',
  en: 'Christmas discount: promo code XMAS10, 25–26 December'
} as const;

type Phase = 'off' | 'open' | 'closing';

export default function XmasPopup() {
  const pathname = usePathname() || '/';
  const { lang, t } = useLang();
  const [phase, setPhase] = useState<Phase>('off');
  const [wanted, setWanted] = useState(false);
  const decided = useRef(false);
  const closeRef = useRef<HTMLButtonElement>(null);

  /* Рішення — раз на завантаження сторінки. Якщо людина зайшла
     одразу на оформлення або з відкритою карткою товару, візит не
     рахуємо, а чекаємо першої сторінки, де вікно не заважатиме. */
  useEffect(() => {
    if (decided.current) return;
    if (!xmasPopupLive(Date.now())) {
      decided.current = true;
      return;
    }
    if (!xmasPopupPath(pathname) || document.querySelector('.pmodal')) return;
    decided.current = true;

    let show = false;
    try {
      if (sessionStorage.getItem(XMAS_SESSION_KEY)) return;
      sessionStorage.setItem(XMAS_SESSION_KEY, '1');
      const visit = nextXmasVisit(localStorage.getItem(XMAS_VISITS_KEY));
      localStorage.setItem(XMAS_VISITS_KEY, String(visit.visits));
      show = visit.show;
    } catch {
      /* Сховище недоступне (приватний режим тощо) — не рахуємо
         візитів, отже й не показуємо: краще пропустити, ніж
         вискакувати на кожній сторінці. */
      return;
    }
    if (show) setWanted(true);
  }, [pathname]);

  useEffect(() => {
    if (!wanted) return;
    let alive = true;
    const img = new Image();
    img.onload = () => {
      if (alive && !document.querySelector('.pmodal')) setPhase('open');
    };
    img.src = SRC;
    return () => {
      alive = false;
    };
  }, [wanted]);

  const close = useCallback(() => {
    setPhase((p) => (p === 'open' ? 'closing' : p));
  }, []);

  const shown = phase !== 'off';

  /* Прокрутка під вікном стоїть — тим самим лічильником, що й
     картка товару, тож вони одна одній не заважають. */
  useEffect(() => {
    if (!shown) return;
    lockScroll();
    return unlockScroll;
  }, [shown]);

  useEffect(() => {
    if (phase !== 'open') return;
    const before = document.activeElement as HTMLElement | null;
    closeRef.current?.focus({ preventScroll: true });
    const timer = setTimeout(close, XMAS_POPUP_SECONDS * 1000);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
      /* Єдиний елемент, на якому можна стояти, — хрестик. */
      if (event.key === 'Tab') {
        event.preventDefault();
        closeRef.current?.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('keydown', onKey);
      before?.focus?.({ preventScroll: true });
    };
  }, [phase, close]);

  useEffect(() => {
    if (phase !== 'closing') return;
    const quick = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const timer = setTimeout(() => setPhase('off'), quick ? 0 : FADE_MS);
    return () => clearTimeout(timer);
  }, [phase]);

  /* Пішли назад кнопкою браузера — вікно не тягнемо за собою. */
  useEffect(() => close, [pathname, close]);

  if (!shown) return null;
  const label = LABEL[lang] ?? LABEL.uk;
  return (
    <div
      className={'xmas-pop' + (phase === 'open' ? ' is-open' : '')}
      role="dialog"
      aria-modal="true"
      aria-label={label}
      style={{ '--xmas-t': `${XMAS_POPUP_SECONDS}s` } as React.CSSProperties}
    >
      <button className="xmas-pop__backdrop" type="button" tabIndex={-1} aria-hidden="true" onClick={close} />
      <figure className="xmas-pop__card">
        <img className="xmas-pop__img" src={SRC} alt={label} width={720} height={1440} decoding="async" />
        <span className="xmas-pop__timer" aria-hidden="true" />
        <button ref={closeRef} className="xmas-pop__close" type="button" aria-label={t('p.close')} onClick={close}>
          <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
            <path d="M6 6l12 12M18 6L6 18" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
          </svg>
        </button>
      </figure>
    </div>
  );
}
