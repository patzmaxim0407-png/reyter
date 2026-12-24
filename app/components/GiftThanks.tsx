'use client';

import { useEffect } from 'react';
import { giftBought } from '@/lib/gift-draft';
import { t } from '@/lib/i18n';
import type { Lang } from '@/lib/types';

/** Купівлю сертифіката оплачено: що буде далі — і форма забуває
 *  цей подарунок. Код магазин дістає від банку й воркера, тож про
 *  купівлю він знає, навіть якщо в базу вона не записалась. */
export default function GiftThanks({ num, lang }: { num?: string; lang: Lang }) {
  useEffect(() => giftBought(num || ''), [num]);
  return <p>{t('gift.thanks', lang)}</p>;
}
