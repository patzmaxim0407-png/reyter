'use client';

import { useEffect, useId, useState } from 'react';
import { createPortal } from 'react-dom';
import { usePathname } from 'next/navigation';
import '@/styles/holiday.css';

/* Новорічне оформлення вітрини: синьо-біла гірлянда під шапкою і
   кілька кульок на стрічках у героя головної.

   Сезонне. Живе з 1 грудня до 14 січня включно за київським часом,
   поза цим вікном не малює нічого. Дату рахує браузер, тож сторінки
   лишаються статичними й кешуються, як і раніше.

   Прибрати: рядок <Holiday /> у app/(shop)/layout.tsx, цей файл і
   styles/holiday.css.

   Нічого не займає місця у верстці: гірлянда й кульки висять
   поверх, абсолютно, і не ловлять натискань. */

function inSeason(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Kyiv',
    month: 'numeric',
    day: 'numeric'
  }).formatToParts(now);
  const month = Number(parts.find((p) => p.type === 'month')?.value);
  const day = Number(parts.find((p) => p.type === 'day')?.value);
  return month === 12 || (month === 1 && day <= 14);
}

/* Вогників із запасом на найширший екран: зайві обрізає край. */
const SEGMENTS = 26;
const BULBS = Array.from({ length: SEGMENTS * 3 }, (_, k) => k);

function Garland() {
  return (
    <div className="hol-garland" aria-hidden="true">
      {BULBS.map((k) => {
        const seg = Math.floor(k / 3);
        const j = k % 3;
        return (
          <span
            key={k}
            className={'hol-bulb ' + (k % 2 ? 'hol-bulb--blue' : 'hol-bulb--warm') + (j === 1 ? ' hol-bulb--low' : '')}
            style={{
              '--p': seg + (j + 1) / 4,
              '--d': `${-((k * 1.37) % 6).toFixed(2)}s`,
              '--t': `${4.8 + (k % 4) * 0.55}s`
            } as React.CSSProperties}
          />
        );
      })}
    </div>
  );
}

/* Кулька за зразком: матова, срібний ковпачок із хвилястим краєм,
   дротяна петелька. Стрічку малює CSS — її довжина залежить від
   того, де на сторінці стоїть фото. */
function Bauble({ tone }: { tone: 'navy' | 'silver' }) {
  const id = useId().replace(/:/g, '');
  const navy = tone === 'navy';
  return (
    <svg className="hol-bauble__svg" viewBox="0 0 60 84" aria-hidden="true">
      <defs>
        <radialGradient id={`${id}b`} cx="45%" cy="40%" r="62%">
          <stop offset="0" stopColor={navy ? '#25365e' : '#eef1f5'} />
          <stop offset=".7" stopColor={navy ? '#1e2a4a' : '#d5dbe3'} />
          <stop offset="1" stopColor={navy ? '#172038' : '#b4bdc9'} />
        </radialGradient>
        <radialGradient id={`${id}h`}>
          <stop offset="0" stopColor={navy ? '#34548a' : '#ffffff'} stopOpacity=".95" />
          <stop offset="1" stopColor={navy ? '#34548a' : '#ffffff'} stopOpacity="0" />
        </radialGradient>
        <radialGradient id={`${id}s`}>
          <stop offset="0" stopColor={navy ? '#141c30' : '#a9b2bf'} stopOpacity=".7" />
          <stop offset="1" stopColor={navy ? '#141c30' : '#a9b2bf'} stopOpacity="0" />
        </radialGradient>
        <linearGradient id={`${id}c`} x1="0" x2="1">
          <stop offset="0" stopColor="#a7aeb7" />
          <stop offset=".35" stopColor="#f5f6f8" />
          <stop offset=".6" stopColor="#d3d7dd" />
          <stop offset="1" stopColor="#959ca6" />
        </linearGradient>
      </defs>
      <path d="M27.4 13.2c-2.6-1.6-3.1-4.6-1.3-6.6 2-2.2 5.8-2.2 7.8 0 1.8 2 1.3 5-1.3 6.6" fill="none" stroke="#b9bec6" strokeWidth="1.1" strokeLinecap="round" />
      <circle cx="30" cy="50" r="28" fill={`url(#${id}b)`} />
      <ellipse cx="31" cy="39" rx="12" ry="10" fill={`url(#${id}h)`} />
      <ellipse cx="13.5" cy="51" rx="8" ry="11" fill={`url(#${id}h)`} />
      <ellipse cx="33" cy="58" rx="14" ry="9" fill={`url(#${id}s)`} />
      <path d="M22.5 13.5h15c.6 0 1 .4 1 1v8.6l-1.3-1-1.5 1.1-1.6-1.1-1.6 1.1-1.5-1.1-1.5 1.1-1.6-1.1-1.6 1.1-1.5-1.1-1.3 1v-8.6c0-.6.4-1 1-1Z" fill={`url(#${id}c)`} />
    </svg>
  );
}

type Hanger = { x: string; y: number; size: number; tone: 'navy' | 'silver'; mobile?: boolean };

/* x — від лівого краю фото, y — наскільки кулька нижче верху фото.
   Висять у небі над плечима, обличчя й товар лишаються відкритими. */
const HANGERS: Hanger[] = [
  { x: '-9%', y: 46, size: 40, tone: 'silver' },
  { x: '7%', y: 92, size: 56, tone: 'navy', mobile: true },
  { x: '83%', y: 18, size: 70, tone: 'navy', mobile: true }
];

function Baubles({ media }: { media: HTMLElement }) {
  const [lift, setLift] = useState(0);

  /* Стрічка тягнеться від верхнього краю героя до кульки, тож має
     знати, скільки до нього від фото. offsetTop не бачить
     трансформацій, тож поява блоку з анімацією вимір не збиває. */
  useEffect(() => {
    const hero = media.closest('.hero') as HTMLElement | null;
    if (!hero) return;
    const measure = () => {
      let top = 0;
      let node: HTMLElement | null = media;
      while (node && node !== hero && node !== document.body) {
        top += node.offsetTop;
        node = node.offsetParent as HTMLElement | null;
      }
      if (node !== hero) top -= hero.offsetTop;
      setLift(Math.max(0, Math.round(top)));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(hero);
    return () => ro.disconnect();
  }, [media]);

  return (
    <div className="hol-hangers" aria-hidden="true" style={{ '--lift': `${lift}px` } as React.CSSProperties}>
      {HANGERS.map((h, i) => (
        <span
          key={i}
          className={'hol-hanger' + (h.mobile ? '' : ' hol-hanger--wide')}
          style={{ '--x': h.x, '--y': `${h.y}px`, '--s': `${h.size}px`, '--i': i } as React.CSSProperties}
        >
          <span className="hol-ribbon" />
          <Bauble tone={h.tone} />
        </span>
      ))}
    </div>
  );
}

export default function Holiday() {
  const pathname = usePathname();
  const [on, setOn] = useState(false);
  const [header, setHeader] = useState<HTMLElement | null>(null);
  const [media, setMedia] = useState<HTMLElement | null>(null);

  useEffect(() => {
    setOn(inSeason());
  }, []);

  /* Шапка в оболонці одна на всі сторінки, а фото героя є лише на
     головній — шукаємо його після кожного переходу. */
  useEffect(() => {
    if (!on) return;
    setHeader(document.getElementById('siteHeader'));
    const frame = requestAnimationFrame(() => {
      setMedia(document.querySelector<HTMLElement>('.hero .hero__media'));
    });
    return () => cancelAnimationFrame(frame);
  }, [on, pathname]);

  if (!on) return null;
  return (
    <>
      {header ? createPortal(<Garland />, header) : null}
      {media && media.isConnected ? createPortal(<Baubles media={media} />, media) : null}
    </>
  );
}
