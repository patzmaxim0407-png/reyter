'use client';

import { trackerHint, trackerSteps, type OrderFate } from '@/lib/account';
import { useLang } from './LangProvider';

/* Крокомір доставки. Порожній список кроків означає скасоване
   замовлення: шлях обірвався, і замість нього — один рядок. */

export default function Tracker({
  status,
  online,
  fate,
  alone
}: {
  status?: string | null;
  /** Електронний сертифікат: без пакування й посилки. */
  online?: boolean;
  /** Що з грошима; немає — не знаємо. */
  fate?: OrderFate;
  /** Поруч про гроші нічого більше не сказано. */
  alone?: boolean;
}) {
  const { t } = useLang();
  const steps = trackerSteps(status, t, online);
  const hint = trackerHint(status, t, online, fate, alone);

  if (!steps.length) return <div className="tracker tracker--cancelled">{hint}</div>;

  return (
    <>
      <div className="tracker">
        {steps.map((s) => (
          <div
            className={'tracker__step' + (s.done ? ' is-done' : '') + (s.current ? ' is-current' : '')}
            key={s.id}
          >
            <span className="tracker__dot" />
            <span className="tracker__label">{s.title}</span>
          </div>
        ))}
      </div>
      {hint ? <p className="tracker__hint">{hint}</p> : null}
    </>
  );
}
