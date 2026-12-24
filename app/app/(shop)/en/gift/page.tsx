import GiftView, { giftMetadata } from '@/views/GiftView';

export const metadata = giftMetadata('en');

/* Без searchParams навмисно: сторінка статична, а чернетку форми
   браузер читає сам. Число — літералом, Next читає його статично. */
export const revalidate = 300;

export default function GiftPageEn() {
  return <GiftView lang="en" />;
}
