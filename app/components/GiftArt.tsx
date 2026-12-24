import type { ReactNode } from 'react';

/* Сам сертифікат: малюнок власника, а сума й імʼя — живий текст
   поверх нього. Місця на малюнку сталі, тож у стилях вони задані
   частками, а розміри тексту — від ширини картки (cqw).
   Один і той самий на банері й у перегляді на /gift. */
export default function GiftArt({
  alt,
  sizes,
  lazy = false,
  children
}: {
  alt: string;
  sizes: string;
  lazy?: boolean;
  children?: ReactNode;
}) {
  return (
    <span className="gift-art">
      <img
        className="gift-art__img"
        src="/img/gift/card-1200.webp"
        srcSet="/img/gift/card-800.webp 800w, /img/gift/card-1200.webp 1200w, /img/gift/card-1600.webp 1600w"
        sizes={sizes}
        width={1600}
        height={914}
        alt={alt}
        loading={lazy ? 'lazy' : undefined}
      />
      {children}
    </span>
  );
}

/** «Від 550 грн»: число виділене, решта — звичайним шрифтом. */
export function GiftSumText({ text, sum }: { text: string; sum: string }) {
  const [before, after = ''] = text.split('{sum}');
  return (
    <>
      {before}
      <b>{sum}</b>
      {after}
    </>
  );
}
