import type { Metadata } from 'next';
import GiftCheck from '@/components/GiftCheck';
import GiftForm from '@/components/GiftForm';
import PageTop from '@/components/PageTop';
import { fmt } from '@/lib/catalog';
import { GIFT_MIN } from '@/lib/gift';
import { t } from '@/lib/i18n';
import type { Lang } from '@/lib/types';

export function giftMetadata(lang: Lang): Metadata {
  const title = t('gift.title', lang);
  const description = t('gift.metaDesc', lang).replace('{min}', fmt(GIFT_MIN));
  const path = lang === 'en' ? '/en/gift' : '/gift';
  const image = '/img/gift/og.jpg';
  return {
    title,
    description,
    alternates: { canonical: path, languages: { uk: '/gift', en: '/en/gift' } },
    /* Повністю, а не лише назву: вкладений openGraph заміщає
       кореневий цілком, і без цього посилання в Telegram лишилось
       би без картинки. */
    openGraph: {
      type: 'website',
      siteName: 'REYTER',
      locale: lang === 'en' ? 'en_US' : 'uk_UA',
      title: `${title} — REYTER`,
      description,
      url: path,
      images: [{ url: image, width: 1200, height: 630, alt: t('gift.alt', lang) }]
    },
    twitter: { card: 'summary_large_image', title: `${title} — REYTER`, description, images: [image] }
  };
}

export default function GiftView({ lang }: { lang: Lang }) {
  return (
    <div className="container gift-page">
      <PageTop anchor />
      <header className="gift-head">
        <h1 className="section-title">{t('gift.title', lang)}</h1>
        <p className="section-sub">{t('gift.lead', lang)}</p>
        <a className="gift-head__have" href="#gift-check">{t('gift.haveOne', lang)}</a>
      </header>

      <GiftForm />

      <div className="gift-info">
        <section className="gift-box">
          <h2>{t('gift.howTitle', lang)}</h2>
          <ol className="gift-how">
            {['gift.how1', 'gift.how2', 'gift.how3'].map((k) => <li key={k}>{t(k, lang)}</li>)}
          </ol>
        </section>
        <section className="gift-box">
          <h2>{t('gift.termsTitle', lang)}</h2>
          <ul className="gift-terms">
            {['gift.term1', 'gift.term2', 'gift.term3', 'gift.term4', 'gift.term5', 'gift.term6'].map((k) => (
              <li key={k}>{t(k, lang)}</li>
            ))}
          </ul>
        </section>
        <GiftCheck />
      </div>
    </div>
  );
}
