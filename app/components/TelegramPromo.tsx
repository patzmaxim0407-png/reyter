import { t } from '@/lib/i18n';
import { SITE_CONFIG } from '@/lib/site-config';
import type { Lang } from '@/lib/types';

/* Запрошення в новинний Telegram-канал.

   Два місця, дві форми:
   • card — у картці товару, під описом. Нижче кнопки «Купити»,
     щоб на телефоні не відсувати її за край екрана;
   • band — смуга в каталозі між першою й другою категорією.
     Окремим рядком, а не плиткою в сітці: плитка серед товарів
     ламала б ряди й виглядала б як ще один товар.

   Уся плашка — одне посилання: на телефоні цілитись у маленьку
   кнопку незручно, а «Підписатись» лише підказує, що буде. */
export default function TelegramPromo({
  lang,
  variant = 'card'
}: {
  lang: Lang;
  variant?: 'card' | 'band';
}) {
  const href = SITE_CONFIG.socials.telegram;
  const handle = '@' + href.replace(/^https?:\/\/t\.me\//, '');

  return (
    <a
      className={'tg-promo tg-promo--' + variant}
      href={href}
      target="_blank"
      rel="noopener"
      title={t('tg.label', lang)}
    >
      <span className="tg-promo__icon" aria-hidden="true">
        <i className="fab fa-telegram" />
      </span>
      <span className="tg-promo__body">
        <span className="tg-promo__title">{t('tg.title', lang)}</span>
        <span className="tg-promo__text">
          {t('tg.text', lang)}
          {variant === 'band' ? <span className="tg-promo__handle"> {handle}</span> : null}
        </span>
      </span>
      <span className="tg-promo__cta">
        {t('tg.cta', lang)}
        <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M5 12h14M13 6l6 6-6 6" />
        </svg>
      </span>
    </a>
  );
}
