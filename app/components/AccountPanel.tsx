'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLang } from './LangProvider';
import { useSearchParams } from 'next/navigation';
import type { User } from 'firebase/auth';
import ProfileTab from './ProfileTab';
import PromosTab from './PromosTab';
import OrdersTab, { toRow, withPaid, type OrdersMode, type PaidNow, type Row } from './OrdersTab';
import AuthPanel from './AuthPanel';
import FriendlyTab from './FriendlyTab';
import PageTop from './PageTop';
import { useToast } from './Toasts';
import { useWallet } from './useWallet';
import * as cart from '@/lib/cart';
import * as fb from '@/lib/firebase';
import {
  cachedMember,
  joinProgram,
  readMember,
  rememberMember,
  saveInstagram,
  type MemberDoc
} from '@/lib/admin/loyalty-db';
import { orderMoved, orderTotals, sortMyPromos, type OrderFate } from '@/lib/account';
import { promoLive, type Promo } from '@/lib/promo';
import { uah, type Catalogue } from '@/lib/catalog';
import { walletMine } from '@/lib/wallet';

/* ============================================================
   Кабінет
   ------------------------------------------------------------
   На старому сайті це була панель збоку. Тут — сторінка з
   вкладками в адресі: посилання на «мої замовлення» тепер можна
   надіслати, а кнопка «назад» повертає туди, звідки прийшли.

   Замовлення й персональні коди вантажимо саме тут, а не в
   самих вкладках: підсумки видно у шапці, і два незалежні
   запити давали б два різні числа на одному екрані.

   Вкладки — справжній tablist: стрілками ліворуч-праворуч, Home
   і End, як того очікує людина з клавіатурою чи зчитувачем.
   ============================================================ */

const ICONS: Record<string, React.ReactNode> = {
  profile: <><circle cx="12" cy="8" r="3.6" /><path d="M4.5 20a7.5 7.5 0 0 1 15 0" /></>,
  promos: <><path d="M20 12a2 2 0 0 1 0-4V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v2a2 2 0 0 1 0 4 2 2 0 0 1 0 4v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2a2 2 0 0 1 0-4Z" /><path d="M12 7v10" /></>,
  orders: <><path d="M8 3h8l3 5v11a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V8l3-5Z" /><path d="M5 8h14" /><path d="M9.5 12a2.5 2.5 0 0 0 5 0" /></>,
  friendly: <><path d="M12 3.5 14.6 9l6 .9-4.3 4.2 1 6-5.3-2.8-5.3 2.8 1-6L3.4 9.9l6-.9Z" /></>
};

const TABS = [
  { id: 'profile', title: 'acc.profile' },
  { id: 'promos', title: 'acc.myPromos' },
  { id: 'orders', title: 'acc.orders' },
  // за умовою — одразу після «Мої замовлення»
  { id: 'friendly', title: 'acc.friendly' }
] as const;

type TabId = (typeof TABS)[number]['id'];

/** Чи підтвердили пошту, питаємо не частіше. */
const CONFIRM_EVERY = 5000;

/** «З нами з березня 2026» — місяць і рік, без точної дати:
 *  день реєстрації нікому нічого не каже. */
function joinedText(user: User, lang: string, t: (k: string) => string): string {
  const raw = user.metadata?.creationTime;
  if (!raw) return '';
  const date = new Date(raw);
  if (isNaN(date.getTime())) return '';
  const text = date.toLocaleDateString(lang === 'en' ? 'en-GB' : 'uk-UA', {
    month: 'long',
    year: 'numeric'
  });
  return t('acc.since').replace('{date}', text);
}

export default function AccountPanel({ c }: { c: Catalogue }) {
  const { t, lang } = useLang();
  const params = useSearchParams();
  const toast = useToast();
  const tabsRef = useRef<HTMLDivElement>(null);

  /* Початковий розділ береться з адреси, далі ним керує сторінка:
     так перемикання не чекає на сервер, а поділитися посиланням
     усе одно можна. */
  const asked = params.get('tab');
  const [tab, setTab] = useState<TabId>(
    TABS.some((x) => x.id === asked) ? (asked as TabId) : 'profile'
  );

  /* undefined — ще не знаємо, чи покупець увійшов. Показувати
     в цю мить форму входу означало б блимнути нею перед тим,
     хто насправді залогінений. */
  const [user, setUser] = useState<User | null | undefined>(undefined);
  useEffect(() => fb.watchAuth(setUser), []);

  /* Пошту підтверджують за посиланням у сусідній вкладці. Обʼєкт user
     при цьому той самий, і React зміни не побачить: памʼятаємо, хто
     підтвердив на наших очах, і перечитуємо те, що доти закривали
     правила бази. */
  const [confirmed, setConfirmed] = useState<User | null>(null);
  const seen = !!user && confirmed === user;
  useEffect(() => {
    if (!user?.email || user.emailVerified) return;
    let alive = true;
    let at = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const look = () => {
      if (document.hidden) return;
      clearTimeout(timer);
      /* focus і visibilitychange приходять парою, а підтвердити могли
         й одразу після попередньої перевірки: не пропускаємо, а
         відкладаємо. */
      const wait = at + CONFIRM_EVERY - Date.now();
      if (wait > 0) {
        timer = setTimeout(look, wait);
        return;
      }
      at = Date.now();
      void fb.mailConfirmed(user).then((yes) => {
        if (!yes || !alive) return;
        stop();
        setConfirmed(user);
      });
    };
    const stop = () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', look);
      window.removeEventListener('focus', look);
    };
    document.addEventListener('visibilitychange', look);
    window.addEventListener('focus', look);
    return () => {
      alive = false;
      stop();
    };
  }, [user]);

  const online = !!fb.auth();

  /* ---------- Дані обох вкладок ---------- */

  const [loaded, setRows] = useState<Row[] | null>(null);
  /* Що про оплату відповів реєстр: переживає перечитування списку. */
  const [paid, setPaid] = useState<PaidNow>({});
  /* Оформлені вдруге під іншим номером — так само: їх видно і в
     картці, і в лічильнику шапки. */
  const [gone, setGone] = useState<Record<string, true>>({});
  const [fate, setFate] = useState<Record<string, OrderFate | undefined>>({});
  const rows = useMemo(
    () => loaded?.map((o) => ({ ...withPaid(o, paid), moved: orderMoved(o, gone), fate: fate[o.num] })) ?? null,
    [loaded, paid, gone, fate]
  );
  const [mode, setMode] = useState<OrdersMode>('local');
  const [promos, setPromos] = useState<Promo[] | null>(null);
  /* Телефон — лише для підказки «на ваш номер є сертифікат». Хмарний
     профіль певніший: у памʼяті браузера міг лишитись чужий. */
  const [profile, setProfile] = useState<{ uid: string; phone: string } | null>(null);
  useEffect(() => {
    if (!user) return;
    const { uid } = user;
    let alive = true;
    const know = (phone: string) => alive && setProfile({ uid, phone });
    /* База мовчить — сертифікати без телефону кращі за жодних. */
    const timer = setTimeout(() => know(''), 4000);
    void fb.loadCloudProfile(uid).then((p) => {
      clearTimeout(timer);
      know(String(p?.phone || ''));
    });
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [user]);
  // null — ще не знаємо: інакше підказка прийшла б другою відповіддю й зсунула промокоди
  const phone = !user ? '' : profile?.uid === user.uid ? profile.phone : null;
  /* Непідтверджену пошту воркер із токена не бере — кажемо самі, і
     він відповідає лише «на неї є сертифікат». Щойно підтвердили —
     пошта звідси зникає, і це саме по собі перечитує картки. */
  const wallet = useWallet(user, { phone, email: user && !user.emailVerified ? (user.email ?? '') : '' });
  /** undefined — ще не знаємо; null — точно не учасник. Різниця
   *  важлива: доки не знаємо, показувати запрошення вступити не
   *  можна — учасник побачив би пропозицію зробити те, що вже
   *  зробив. */
  const [member, setMember] = useState<MemberDoc | null | undefined>(undefined);
  const [fcBusy, setFcBusy] = useState(false);

  const localOrders = () =>
    cart.getOrders().map((o) => toRow(o as unknown as Record<string, unknown>));

  useEffect(() => {
    if (user === undefined) return;

    /* Локальна історія не є підтвердженням особи: на спільному
       пристрої вона могла належати іншому покупцеві. Тому без
       входу не віддаємо її ані вкладці, ані підсумкам у шапці. */
    if (!user) {
      setRows([]);
      setMode('local');
      return;
    }

    let alive = true;
    const load = (first: boolean) => {
      if (first) setRows(null);
      void fb.loadMyOrders(user.uid, user.email ?? '').then((cloud) => {
        if (!alive) return;
        if (cloud === null) {
          if (first) {
            setRows(localOrders());
            setMode('down');
          }
          return;
        }
        setRows(cloud.map(toRow));
        setMode('cloud');
      });
    };

    // щойно підтвердили пошту: доповнюємо показане, а не починаємо спочатку
    load(!seen);

    /* Перечитуємо, коли покупець повертається на вкладку. Він
       щойно платив у банку в сусідньому вікні — і, повернувшись,
       має побачити рух: кнопка оплати зникла, замовлення
       підтверджене. Доти для цього доводилось перезавантажувати
       сторінку руками. */
    const again = () => {
      if (!document.hidden) load(false);
    };
    /* І щохвилини, поки вкладка на очах: статус міняє менеджер зі
       свого боку, і покупець має побачити це без перезавантаження. */
    const t = setInterval(again, 60_000);
    document.addEventListener('visibilitychange', again);
    window.addEventListener('focus', again);
    return () => {
      alive = false;
      clearInterval(t);
      document.removeEventListener('visibilitychange', again);
      window.removeEventListener('focus', again);
    };
  }, [user, online, seen]);

  useEffect(() => {
    if (user === undefined) return;
    if (!user?.email) {
      setPromos([]);
      return;
    }
    let alive = true;
    if (!seen) setPromos(null);
    void fb.freshToken(user).then(() => fb.promoMine(user.email!)).then((list) => {
      // спершу ті, що згорають раніше; безстрокові — на початку
      if (alive) setPromos(sortMyPromos(list as Promo[]));
    });
    return () => {
      alive = false;
    };
  }, [user, seen]);

  /* Стан у програмі лояльності. Читається тут, а не всередині
     вкладки: рівень показує ще й лічильник на самій вкладці, і
     двічі ходити в базу за тим самим числом ні до чого. */
  useEffect(() => {
    if (user === undefined) return;
    if (!user?.email) {
      setMember(null);
      return;
    }
    /* Спершу — те, що памʼятає браузер: картка стоїть на місці
       вже в першому кадрі. Читаємо саме тут, а не під час
       промальовування: сховище на сервері не існує, і звернення
       до нього в тілі компонента дало б розбіжність розмітки. */
    const known = cachedMember(user.email);
    /* Ставимо лише те, що справді памʼятаємо. Порожній кеш —
       це не «він не учасник», а «ми ще не знаємо»: підставити
       сюди null означало б блимнути запрошенням вступити навіть
       при першому заході. */
    if (known) setMember(known);

    let alive = true;
    const d = fb.db();
    if (!d) return;
    void readMember(d, user.email, new Date()).then((m) => {
      if (!alive) return;
      setMember(m);
      // база — джерело; кеш просто наздоганяє
      rememberMember(m);
    });
    return () => {
      alive = false;
    };
  }, [user]);

  const join = useCallback(async () => {
    const d = fb.db();
    if (!d || !user?.email) return;
    setFcBusy(true);
    try {
      const made = await joinProgram(d, user.email, new Date());
      setMember(made);
      rememberMember(made);
      toast(t('fc.joined'), 'success');
    } catch {
      toast(t('fc.failed'));
    } finally {
      setFcBusy(false);
    }
  }, [user, toast, t]);

  const setInsta = useCallback(
    async (login: string) => {
      const d = fb.db();
      if (!d || !user?.email) return;
      setFcBusy(true);
      try {
        const saved = await saveInstagram(d, user.email, login);
        setMember((m) => {
          const next = m ? { ...m, instagram: saved } : m;
          if (next) rememberMember(next);
          return next;
        });
        toast(t('fc.opened'), 'success');
      } catch {
        toast(t('fc.failed'));
      } finally {
        setFcBusy(false);
      }
    },
    [user, toast, t]
  );

  /* ---------- Підсумки для шапки ---------- */

  const stats = useMemo(() => {
    const { orders, spent } = orderTotals(rows ?? []);
    const live = (promos ?? []).filter((p) => promoLive(p, t).ok).length;
    return { orders, spent, live, cards: walletMine(wallet.certs) };
  }, [rows, promos, wallet.certs, t]);

  /* Плитки ставимо всі разом: інакше кожна відповідь зсувала б сусідні.
     Довше трьох секунд не чекаємо — показуємо, що вже знаємо. */
  const [late, setLate] = useState(false);
  useEffect(() => {
    setLate(false);
    if (!user) return;
    const timer = setTimeout(() => setLate(true), 3000);
    return () => clearTimeout(timer);
  }, [user]);
  const settled = late || (rows !== null && promos !== null && (wallet.certs !== null || wallet.fail));

  /* ---------- Вкладки ---------- */

  /* Розділ лишається в адресі — посилання на «мої замовлення»
     можна надіслати. Але міняємо її саме history.replaceState, а
     не router: маршрутизатор на кожне перемикання ходив би на
     сервер по ту саму сторінку, і вкладки перемикались із
     затримкою. Next такий виклик підхоплює сам. */
  const go = useCallback((next: TabId) => {
    setTab(next);
    const base = window.location.pathname;
    window.history.replaceState(null, '', next === 'profile' ? base : `${base}?tab=${next}`);
  }, []);

  /* Стрілки ходять по вкладках, як в операційній системі:
     інакше з клавіатури довелося б табати крізь кожну. */
  function onNavKey(event: React.KeyboardEvent) {
    const keys = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'];
    if (!keys.includes(event.key)) return;
    event.preventDefault();
    const at = TABS.findIndex((x) => x.id === tab);
    const step = event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 1;
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? TABS.length - 1
          : (at + step + TABS.length) % TABS.length;
    go(TABS[next].id);
    // фокус їде разом із виділенням, інакше стрілки «загубляться»
    tabsRef.current?.querySelectorAll('button')[next]?.focus();
  }

  const signedIn = !!user;
  const title = user
    ? user.displayName || (user.email ? user.email.split('@')[0] : t('acc.yourAccount'))
    : t('acc.guest');
  const badge: Record<TabId, number | null> = {
    profile: null,
    promos: signedIn ? stats.live + stats.cards.count || null : null,
    orders: signedIn ? stats.orders || null : null,
    // на вкладці показуємо рівень, а не кількість: це головне число
    friendly: signedIn && member ? member.level : null
  };

  return (
    <div className="container account">
      {/* Кабінет відкривається згори — і на вході, і коли приїхали
          дані: до того сторінка коротша за екран */}
      <PageTop ready={user !== undefined} />

      <header className="account__hero">
        <div className="account__identity">
          <div className="account__avatar" aria-hidden="true">
            {user?.photoURL ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={user.photoURL} alt="" referrerPolicy="no-referrer" />
            ) : (
              (user?.email || user?.displayName || 'R')[0].toUpperCase()
            )}
          </div>

          <div className="account__who">
            <p className="account__eyebrow">{t('acc.title')}</p>
            <h1 className="account__name">{title}</h1>
            <p className="account__meta">
              {signedIn ? (
                <>
                  <span className="account__email">{user?.email}</span>
                  {user && joinedText(user, lang, t) ? (
                    <span className="account__joined">{joinedText(user, lang, t)}</span>
                  ) : null}
                </>
              ) : (
                <span className="account__email">{t('acc.guestSub')}</span>
              )}
            </p>
          </div>

          {signedIn ? (
            <button
              className="btn btn--ghost btn--sm account__logout"
              type="button"
              onClick={() => {
                void fb.logout();
                toast(t('acc.loggedOut'));
              }}
            >
              {t('acc.logout')}
            </button>
          ) : null}
        </div>

        {/* Підсумки показуємо лише коли є що показати: нулі в
            новому акаунті виглядають як докір */}
        {signedIn && settled && (stats.orders || stats.live || stats.cards.count) ? (
          <dl className="account__stats">
            {stats.orders ? (
              <div className="account__stat">
                <dt>{t('acc.statOrders')}</dt>
                <dd>{stats.orders}</dd>
              </div>
            ) : null}
            {stats.spent ? (
              <div className="account__stat">
                <dt>{t('acc.statSpent')}</dt>
                <dd>{uah(stats.spent, lang)}</dd>
              </div>
            ) : null}
            {stats.live ? (
              <div className="account__stat account__stat--accent">
                <dt>{t('acc.statPromos')}</dt>
                <dd>{stats.live}</dd>
              </div>
            ) : null}
            {stats.cards.count ? (
              <div className="account__stat account__stat--accent">
                <dt>{t('acc.statCards')}</dt>
                <dd>{uah(stats.cards.left, lang)}</dd>
              </div>
            ) : null}
          </dl>
        ) : null}
      </header>

      <div className="account__layout">
        <div
          className="account__nav"
          role="tablist"
          aria-label={t('acc.navHint')}
          ref={tabsRef}
          onKeyDown={onNavKey}
        >
          {TABS.map((x) => {
            const active = tab === x.id;
            return (
              <button
                key={x.id}
                id={`acctab-${x.id}`}
                className={'account__tab' + (active ? ' is-active' : '')}
                role="tab"
                aria-selected={active}
                aria-controls={`accpanel-${x.id}`}
                tabIndex={active ? 0 : -1}
                type="button"
                onClick={() => go(x.id)}
              >
                <svg
                  className="account__tab-icon"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.7"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  {ICONS[x.id]}
                </svg>
                <span className="account__tab-label">{t(x.title)}</span>
                {badge[x.id] ? <span className="account__tab-count">{badge[x.id]}</span> : null}
              </button>
            );
          })}
        </div>

        <section
          className="account__panel"
          role="tabpanel"
          id={`accpanel-${tab}`}
          aria-labelledby={`acctab-${tab}`}
          tabIndex={-1}
        >
          {user === undefined ? (
            <p className="account-note" aria-live="polite">
              {t('acc.loading')}
            </p>
          ) : /* Без Firebase локально може працювати профіль.
                Замовлення без входу не показуємо, а промокоди
                живуть лише в базі. */
          online && !user && tab !== 'orders' ? (
            tab === 'promos' ? (
              <PromosTab c={c} user={null} list={promos} wallet={wallet} />
            ) : tab === 'friendly' ? (
              /* Своя розповідь замість форми входу: спершу
                 причина, потім прохання увійти. */
              <FriendlyTab
                user={null}
                member={null}
                lang={lang}
                busy={false}
                onJoin={() => {}}
                onInstagram={() => {}}
              />
            ) : (
              <AuthPanel />
            )
          ) : tab === 'profile' ? (
            <ProfileTab user={user} online={online} />
          ) : tab === 'promos' ? (
            <PromosTab c={c} user={user} list={promos} wallet={wallet} />
          ) : tab === 'friendly' ? (
            <FriendlyTab
              user={user}
              member={member}
              lang={lang}
              busy={fcBusy}
              onJoin={() => void join()}
              onInstagram={(login) => void setInsta(login)}
            />
          ) : (
            <OrdersTab
              c={c}
              user={user}
              online={online}
              rows={rows}
              mode={mode}
              codes={wallet.certs}
              onPaid={(num, sum) => {
                setPaid((v) => ({ ...v, [num]: sum }));
                // щойно списали з сертифіката — залишок уже інший
                void wallet.retry();
              }}
              onGone={(num) => setGone((v) => (v[num] ? v : { ...v, [num]: true }))}
              onFate={(num, now) => setFate((v) => (v[num] === now ? v : { ...v, [num]: now }))}
            />
          )}
        </section>
      </div>
    </div>
  );
}
