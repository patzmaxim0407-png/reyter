'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import type { User } from 'firebase/auth';
import { watchAuth } from '@/lib/firebase';
import { giftCabinet } from '@/lib/gift-form';
import { giftBought } from '@/lib/gift-draft';
import { t } from '@/lib/i18n';
import type { Lang } from '@/lib/types';

/** Купівлю сертифіката оплачено: що буде далі — і форма забуває
 *  цей подарунок. Код магазин дістає від банку й воркера, тож про
 *  купівлю він знає, навіть якщо в базу вона не записалась. */
export default function GiftThanks({
  num,
  order,
  lang
}: {
  num?: string;
  /** Замовлення з памʼяті браузера; в іншому браузері його немає. */
  order: Record<string, unknown> | null;
  lang: Lang;
}) {
  useEffect(() => giftBought(num || ''), [num]);
  const [user, setUser] = useState<User | null | undefined>(undefined);
  useEffect(() => watchAuth(setUser), []);
  const at = user === undefined ? null : giftCabinet(order, user?.email ?? '');
  return (
    <>
      <p>{t('gift.thanks', lang)}</p>
      {at ? (
        <p className="gift-cabinet">
          {at.here ? t('gift.inCabinet', lang) : t('gift.toCabinet', lang).replace('{mail}', at.mail)}
          {'. '}
          <Link href={(lang === 'en' ? '/en' : '') + '/account?tab=promos'}>{t(at.here ? 'gift.openCabinet' : 'gift.signIn', lang)}</Link>
        </p>
      ) : null}
    </>
  );
}
