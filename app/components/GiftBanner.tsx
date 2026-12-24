import Link from 'next/link';
import GiftArt, { GiftSumText } from './GiftArt';
import { fmt } from '@/lib/catalog';
import { GIFT_MIN } from '@/lib/gift';
import { t } from '@/lib/i18n';
import type { Lang } from '@/lib/types';

/* Банер сертифіката на головній. Телефон — рівно макет власника:
   сам сертифікат, пігулка «Придбати» й «Від 550 грн» у полі.
   Ширше за 980px — смуга: сертифікат ліворуч, текст праворуч.

   Без запитів і без власного скрипту: головна малюється і під
   кожною відкритою карткою товару. Тому й prefetch вимкнено. */
export default function GiftBanner({ lang }: { lang: Lang }) {
  return (
    <section className="gift-banner-section">
      <div className="container">
        <Link className="gift-banner reveal" href={(lang === 'en' ? '/en' : '') + '/gift'} prefetch={false}>
          <GiftArt alt={t('gift.alt', lang)} sizes="(max-width: 980px) 92vw, 682px" lazy>
            <span className="gift-art__sum">
              <span><GiftSumText text={t('gift.from', lang)} sum={fmt(GIFT_MIN)} /></span>
            </span>
            <span className="gift-banner__pill">{t('gift.buy', lang)}</span>
          </GiftArt>
          <span className="gift-banner__side">
            <span className="gift-banner__title">{t('gift.bannerTitle', lang)}</span>
            <span className="gift-banner__text">{t('gift.lead', lang)}</span>
            <span className="btn btn--light">{t('gift.bannerCta', lang)}</span>
          </span>
        </Link>
      </div>
    </section>
  );
}
