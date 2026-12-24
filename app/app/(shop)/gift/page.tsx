import GiftView, { giftMetadata } from '@/views/GiftView';

export const metadata = giftMetadata('uk');

/* Без searchParams навмисно: сторінка статична, а чернетку форми
   браузер читає сам. Число — літералом, Next читає його статично. */
export const revalidate = 300;

export default function GiftPage() {
  return <GiftView lang="uk" />;
}
