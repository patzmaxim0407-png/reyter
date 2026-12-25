'use client';

import Link from 'next/link';
import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { calm, Icon, Label, linked, money, reveal, say, Say, Sum, WHY, type Why } from './WalletPaper';
import { fmt } from '@/lib/catalog';
import { findCode, whyNot } from '@/lib/gift-checkout';
import { t } from '@/lib/i18n';
import { SITE_CONFIG } from '@/lib/site-config';
import type { Lang } from '@/lib/types';
import { walletAlive, type MailSent, type WalletAdded, type WalletCert } from '@/lib/wallet';

/** Вкладка «Мої знижки» цілком: сертифікати й промокоди. */
export interface WalletProps {
  /** null — ще вантажимо або не завантажились (тоді fail). */
  certs: WalletCert[] | null;
  /** Реєстр мовчить: гроші цілі, показати нема що. */
  fail: boolean;
  hint: '' | 'phone' | 'mail';
  /** Чи підтверджена пошта входу. */
  verified: boolean;
  lang: Lang;
  /** Промокоди: нотатка, картки або «немає». */
  promos: ReactNode;
  onUse(code: string): void;
  onCopy(code: string): void;
  /** '' — додано; інакше причина. */
  onAdd(code: string): Promise<WalletAdded>;
  onRetry(): void;
  /** Надіслати лист про підтвердження пошти ще раз. */
  onResend(): Promise<MailSent>;
}

const leftOf = (c: WalletCert, lang: Lang) =>
  say('wallet.leftOf', lang, { left: money(c.left, lang), nominal: money(c.nominal, lang) });

/** Чий: на подарунку перед імʼям завжди «Кому:», інакше «Андрій»
 *  читається як «від Андрія». */
const whose = (c: WalletCert, lang: Lang) => (c.mine || !c.toName ? c.toName : say('wallet.to', lang, { name: c.toName }));

/** Чат магазину. У новій вкладці, бо сюди людина ще повернеться. */
function Chat({ children }: { children: ReactNode }) {
  return <a className="wallet-link" href={SITE_CONFIG.contacts.telegram} target="_blank" rel="noopener noreferrer">{children}</a>;
}

function Brand({ lang }: { lang: Lang }) {
  return (
    <div className="wallet-brand" aria-hidden="true">
      <img src="/assets/images/Logo1.png" alt="" width={1431} height={369} />
      <span>
        {say('wallet.kind', lang)}
        <b>{say('wallet.kindBold', lang)}</b>
      </span>
    </div>
  );
}

interface CertActions {
  lang: Lang;
  onUse(code: string): void;
  onCopy(code: string): void;
}

/* Відкритий сертифікат. Свій — синій папір, і перше на ньому сума.
   Куплений у подарунок — конверт, і перше на ньому імʼя: кому. */
function Card({ c, mark, lang, onUse, onCopy }: CertActions & { c: WalletCert; mark: string }) {
  const id = useId();
  const whole = c.left >= c.nominal;
  const [asking, setAsking] = useState(false);
  const asked = useRef(false);
  const self = useRef<HTMLButtonElement>(null);
  const keep = useRef<HTMLButtonElement>(null);

  /* Запитання стає на місце посилання — фокус іде слідом: на безпечну
     відповідь, а після неї назад. */
  useEffect(() => {
    if (!asking && !asked.current) return;
    asked.current = asking;
    const to = asking ? keep.current : self.current;
    to?.focus({ preventScroll: true });
    if (to?.parentElement) reveal(to.parentElement);
  }, [asking]);

  const sum = (
    <div className="wallet-card__money" aria-hidden="true">
      <span className="wallet-card__label">{say('wallet.left', lang)}</span>
      <span className="wallet-card__spent">
        {whole ? say('wallet.spentNone', lang) : say('wallet.spentOf', lang, { spent: fmt(c.nominal - c.left), nominal: fmt(c.nominal) })}
      </span>
      <span
        className={'wallet-card__field' + (whole ? '' : ' is-part')}
        style={{ '--part': c.left / c.nominal, '--digits': String(Math.floor(c.left)).length } as CSSProperties}
      >
        <Sum n={c.left} lang={lang} />
      </span>
    </div>
  );

  const name = (
    <p className={'wallet-card__name' + (c.toName.length > 34 ? ' is-long' : c.toName.length > 20 ? ' is-mid' : '')} id={id + 'name'}>
      {c.mine || !c.toName ? null : <small>{say('wallet.giftTo', lang)} </small>}
      <b>{c.toName || (c.mine ? '\u00a0' : say('wallet.giftNoName', lang))}</b>
      {mark ? <span> {mark}</span> : null}
    </p>
  );

  return (
    <article className={'wallet-card' + (c.mine ? ' wallet-paper' : '')} tabIndex={-1} aria-labelledby={`${id}sum ${id}name`}>
      <h3 className="wallet__sr" id={id + 'sum'}>{leftOf(c, lang)}</h3>
      {c.mine ? null : (
        <div className="wallet-envelope" aria-hidden="true">
          <div className="wallet-envelope__card wallet-paper"><Brand lang={lang} /></div>
          <svg viewBox="0 0 316 24" preserveAspectRatio="none">
            <path d="M0 0 145 20.2Q158 24 171 20.2L316 0V24H0Z" />
          </svg>
        </div>
      )}
      <div className="wallet-card__body">
        {c.mine ? <><Brand lang={lang} />{sum}{name}</> : <>{name}{sum}</>}
        <div className="wallet-card__code">
          <button type="button" aria-label={say('wallet.copyCode', lang, { code: c.code })} onClick={() => onCopy(c.code)}>
            <span translate="no">{c.code}</span>
          </button>
        </div>
        {c.mine ? (
          <div className="wallet-card__actions">
            <button type="button" className="btn btn--light btn--sm" onClick={() => onUse(c.code)}>{t('acc.applyPromo', lang)}</button>
            <button type="button" className="btn btn--ghost btn--sm" onClick={() => onCopy(c.code)}>{t('acc.copyPromo', lang)}</button>
          </div>
        ) : (
          <div className="wallet-card__actions">
            <button type="button" className="btn btn--primary btn--sm" onClick={() => onCopy(c.code)}>{t('acc.copyPromo', lang)}</button>
            {asking ? null : (
              <button type="button" className="wallet-link wallet-card__self" ref={self} onClick={() => setAsking(true)}>{say('wallet.useSelf', lang)}</button>
            )}
          </div>
        )}
        {asking ? (
          <div className="wallet-ask" onKeyDown={(e) => e.key === 'Escape' && setAsking(false)}>
            {/* Текст — рівно там, де було посилання: другий дотик
                подвійного влучає в нього, а не у відповідь */}
            <p id={id + 'ask'}>{say(c.toName ? 'wallet.ask' : 'wallet.askNoName', lang, { name: c.toName })}</p>
            <button type="button" className="btn btn--ghost btn--sm" ref={keep} aria-describedby={id + 'ask'} onClick={() => setAsking(false)}>
              {say('wallet.askNo', lang)}
            </button>
            <button type="button" className="btn btn--ghost btn--sm" aria-describedby={id + 'ask'} onClick={() => onUse(c.code)}>
              {say('wallet.askYes', lang)}
            </button>
          </div>
        ) : null}
      </div>
    </article>
  );
}

/** Край сертифіката, що лежить у стосі. */
function Edge({ c, lang, onOpen }: { c: WalletCert; lang: Lang; onOpen(byKeys: boolean): void }) {
  const gift = c.mine ? '' : say('wallet.gift', lang);
  const name = whose(c, lang);
  return (
    <h3>
      <button
        type="button"
        className={'wallet-edge' + (c.mine ? ' wallet-paper' : '')}
        aria-expanded={false}
        aria-label={[leftOf(c, lang), gift, name].filter(Boolean).join(', ')}
        onClick={(e) => onOpen(!e.detail)}
      >
        <Sum n={c.left} lang={lang} />
        <span className="wallet-edge__name">{name || '\u00a0'}</span>
        <span className="wallet-edge__note">{gift || (c.left < c.nominal ? say('wallet.of', lang, { nominal: money(c.nominal, lang) }) : '')}</span>
        <Icon name="down" />
      </button>
    </h3>
  );
}

/* Відкритий завжди один, решта лежить стосом: видно суму й імʼя.
   Відкрили інший — цей згортається, тож висота розділу стала, і
   промокоди під ним не стрибають. Довгий стос показуємо не весь. */
const SHOWN = 6;

const rowsOf = (list: HTMLUListElement | null) => [...(list?.children ?? [])] as HTMLElement[];

function Pile({ certs, open, mark, onOpen, ...actions }: CertActions & { certs: WalletCert[]; open: string; mark(code: string): string; onOpen(code: string): void }) {
  const { lang } = actions;
  const [all, setAll] = useState(false);
  const more = all ? 0 : certs.length - SHOWN;
  const shown = more > 1 ? certs.slice(0, SHOWN) : certs;
  const now = shown.some((c) => c.code === open) ? open : shown[0].code;
  const list = useRef<HTMLUListElement>(null);
  const before = useRef<{ tops: Map<string, number>; byKeys: boolean } | null>(null);

  function pick(code: string, byKeys: boolean) {
    before.current = { byKeys, tops: new Map(rowsOf(list.current).map((el) => [el.dataset.code ?? '', el.getBoundingClientRect().top])) };
    onOpen(code);
  }

  useLayoutEffect(() => {
    const was = before.current;
    before.current = null;
    const card = list.current?.querySelector<HTMLElement>('.wallet-card');
    if (!was || !card) return;
    const rows = rowsOf(list.current);
    // папірці ще їхали? Нове місце міряємо без старого зсуву: pick() зняв їх разом із ним
    for (const el of rows) for (const moving of el.getAnimations()) moving.cancel();
    const moves = rows.map((el) => [el, (was.tops.get(el.dataset.code ?? '') ?? 0) - el.getBoundingClientRect().top] as const);

    // край, на якому був фокус, зник. Рамку покаже лише той, хто йде з клавіатури
    card.toggleAttribute('data-quiet', !was.byKeys);
    card.focus({ preventScroll: true });
    reveal(card);
    // під пальцем уже інші кнопки: другий дотик подвійного нічого не натисне
    card.style.pointerEvents = 'none';
    setTimeout(() => { card.style.pointerEvents = ''; }, 400);

    if (calm()) return;
    const timing = { duration: 420, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' };
    for (const [el, dy] of moves) {
      if (dy) el.animate([{ transform: `translateY(${dy}px)` }, { transform: 'none' }], timing);
    }
    // папірець висувається зі стосу: спершу видно край, далі решту
    card.animate([{ clipPath: 'inset(-30px -30px calc(100% - 64px))' }, { clipPath: 'inset(-30px -30px -60px)' }], timing);
  }, [now]);

  // кнопки «Показати ще» вже немає — фокус іде на перший із тих, що відкрились
  useEffect(() => {
    if (all) rowsOf(list.current)[SHOWN]?.querySelector('button')?.focus({ preventScroll: true });
  }, [all]);

  return (
    <ul className="wallet-pile" ref={list}>
      {shown.map((c, i) => {
        const under = c.code !== now && (i < shown.length - 1 ? shown[i + 1].code !== now : more > 1);
        return (
          <li key={c.code} data-code={c.code} className={(c.code === now ? 'is-open' : under ? 'is-under' : '') + (c.mine ? '' : ' is-gift')}>
            {c.code === now ? (
              <Card c={c} mark={mark(c.code)} {...actions} />
            ) : (
              <Edge c={c} lang={lang} onOpen={(byKeys) => pick(c.code, byKeys)} />
            )}
          </li>
        );
      })}
      {more > 1 ? (
        <li className={certs[SHOWN].mine ? undefined : 'is-gift'}>
          <button type="button" className={'wallet-edge wallet-edge--more' + (certs[SHOWN].mine ? ' wallet-paper' : '')} onClick={() => setAll(true)}>
            {say('wallet.showMore', lang, { n: more })}
            <Icon name="down" />
          </button>
        </li>
      ) : null}
    </ul>
  );
}

/** Блідий папірець: порожнє місце, куди сертифікат стане. */
function Blank({ title, text, children }: { title?: string; text?: string; children?: ReactNode }) {
  return (
    <div className="wallet-blank wallet-paper">
      {title ? <h3 tabIndex={-1}>{title}</h3> : null}
      {text ? <p>{text}</p> : null}
      {children}
    </div>
  );
}

/* ---------- Код ---------- */

function CodeForm({ certs, code, lang, autoFocus = false, onCode, onAdd, onAdded }: {
  certs: WalletCert[];
  code: string;
  lang: Lang;
  autoFocus?: boolean;
  onCode(code: string): void;
  onAdd: WalletProps['onAdd'];
  onAdded(code: string, old: boolean): void;
}) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [bad, setBad] = useState<{ why: Why; n: number } | null>(null);
  const [done, setDone] = useState(false);
  /* Код виправили, не дочекавшись відповіді: вона вже не про нього. */
  const turn = useRef(0);

  function fail(why: Why) {
    setBad({ why, n: turn.current });
    input.current?.focus();
  }

  async function send() {
    if (busy) return;
    const my = ++turn.current;
    setBad(null);
    setDone(false);
    const clean = findCode(code);
    if (!clean) return fail(whyNot(code));

    /* Такий уже є — показуємо його самого: питати реєстр нема про що. */
    const had = certs.find((c) => c.code === clean);
    if (had) {
      if (had.state === 'blocked') return fail('blocked');
      if (had.left <= 0) return fail('empty');
      onCode('');
      return onAdded(clean, true);
    }

    setBusy(true);
    const why = await onAdd(clean).catch(() => 'off' as const);
    const same = my === turn.current;
    if (same) {
      setBusy(false);
      if (why) return fail(why);
      onCode('');
      setDone(true);
    }
    if (!why) onAdded(clean, false);
  }

  return (
    <form
      className="wallet-form field"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      <label htmlFor={id}>{t('gift.code', lang)}</label>
      <input
        id={id}
        ref={input}
        className={bad ? 'is-invalid' : undefined}
        aria-invalid={!!bad}
        aria-describedby={id + 'answer'}
        value={code}
        placeholder="RG-XXXXX-XXXXX"
        autoComplete="off"
        autoCapitalize="characters"
        autoFocus={autoFocus}
        spellCheck={false}
        onChange={(e) => {
          turn.current++;
          onCode(e.target.value);
          setBusy(false);
          setBad(null);
          setDone(false);
        }}
      />
      {/* Між полем і кнопкою: під кнопкою відповідь закрила б клавіатура */}
      <p id={id + 'answer'} role="status" className={'wallet-form__answer' + (bad ? ' is-bad' : '')}>
        {/* key: та сама відмова вдруге має прозвучати ще раз */}
        {bad ? <span key={bad.n}>{say(WHY[bad.why], lang)}</span> : done ? say('wallet.added', lang) : ''}
      </p>
      {/* Не disabled: із вимкненої кнопки фокус утік би на початок сторінки */}
      <button className={'btn btn--primary btn--sm' + (busy ? ' is-disabled' : '')} type="submit" aria-disabled={busy}>
        <Label idle={say('wallet.addButton', lang)} wait={t('promo.checking', lang)} busy={busy} />
      </button>
    </form>
  );
}

/** Лист із посиланням, яке підтверджує пошту. */
type Resend = () => Promise<MailSent>;

function ResendMail({ lang, onResend }: { lang: Lang; onResend: Resend }) {
  const [now, setNow] = useState<'' | 'busy' | 'sent' | 'often' | 'off'>('');
  const busy = now === 'busy';

  async function send() {
    if (busy) return;
    setNow('busy');
    setNow((await onResend().catch(() => 'off' as const)) || 'sent');
  }

  return (
    <div className="wallet-resend">
      <button type="button" className="wallet-link" aria-disabled={busy} onClick={() => void send()}>
        <Label idle={say('wallet.resend', lang)} wait={say('cart.sending', lang)} busy={busy} />
      </button>
      <p role="status" className={now === 'sent' ? undefined : 'is-bad'}>
        {now === 'sent' ? say('wallet.resent', lang) : now === 'often' ? t('gift.failOften', lang) : now === 'off' ? say('wallet.resendOff', lang) : ''}
      </p>
    </div>
  );
}

/** Сірий папірець: витрачений або закритий. */
function Off({ c, sum, state, lang, onCopy }: { c: WalletCert; sum: number; state: string; lang: Lang; onCopy?(code: string): void }) {
  return (
    <div className={'wallet-off wallet-paper' + (onCopy ? ' is-closed' : '')}>
      <p>
        <Sum n={sum} lang={lang} />
        <span>{state}</span>
      </p>
      <p>
        <span>{whose(c, lang) || (c.mine ? '' : say('wallet.gift', lang))}</span>
        {onCopy ? (
          <button type="button" className="wallet-off__code" aria-label={say('wallet.copyCode', lang, { code: c.code })} onClick={() => onCopy(c.code)}>
            <span translate="no">{c.code}</span>
            <Icon name="copy" />
          </button>
        ) : (
          <span translate="no">{c.code}</span>
        )}
      </p>
      {onCopy ? <Chat>{say('wallet.writeUs', lang)}</Chat> : null}
    </div>
  );
}

/* ---------- Памʼять про папірці ----------
   Поки список іде, ми вже знаємо, скільки місця він займе, — і промокоди
   під ним не стрибають. Лише вигляд: m — свій, g — подарунок, c —
   закритий, u — є використані. Ні кодів, ні сум, ні імен. */
const LOOKS = 'reyter:wallet';

/** null — тут ще не були. */
function recall(): string | null {
  try {
    return window.localStorage.getItem(LOOKS);
  } catch {
    return null;
  }
}

function remember(looks: string) {
  try {
    window.localStorage.setItem(LOOKS, looks);
  } catch {
    /* сховище закрите — наступного разу почекаємо наосліп */
  }
}

/** Чисті бланки на місці тих, що зараз прийдуть. Рядків у них стільки ж. */
const blanks = (looks: string): WalletCert[] =>
  [...looks].map((x, i) => ({
    code: 'blank' + i, nominal: 1000, left: x === 'u' ? 0 : 1000, state: x === 'c' ? 'blocked' : 'active',
    toName: '…', kind: 'online', paid: 0, mine: x !== 'g'
  }));

export function Wallet({ certs, fail, hint, verified, lang, promos, onUse, onCopy, onAdd, onRetry, onResend }: WalletProps) {
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const promoBox = useRef<HTMLElement>(null);
  const [open, setOpen] = useState('');
  /** Код, який щойно ввели. old — він тут уже був. */
  const [stamp, setStamp] = useState<{ code: string; old: boolean } | null>(null);
  const [typed, setTyped] = useState('');
  const [adding, setAdding] = useState(false);
  const [usedOpen, setUsedOpen] = useState(false);
  const [again, setAgain] = useState(false);
  const [told, setTold] = useState('');
  const [looks] = useState(() => (certs || fail || typeof window === 'undefined' ? '' : recall()));

  const waiting = certs === null && !fail;
  // перепитуємо після збою — папірець лишається на місці
  const retrying = waiting && again;
  const known = /[mgc]/.test(looks ?? '');
  const ghost = waiting && !again && known;

  const all = certs ?? (ghost ? blanks(looks ?? '') : []);
  const live = all.filter(walletAlive);
  // щойно введений, далі свої, далі куплені в подарунок: чужий не має лежати зверху
  const rank = (c: WalletCert) => (c.code === stamp?.code ? 0 : c.mine ? 1 : 2);
  const pile = [...live].sort((a, b) => rank(a) - rank(b));
  const closed = all.filter((c) => c.state === 'blocked');
  const used = all.filter((c) => c.state === 'active' && c.left <= 0);
  const mark = (code: string) => (code === stamp?.code ? say(stamp.old ? 'wallet.already' : 'wallet.fresh', lang) : '');
  // над промокодами — лише те, з чим можна щось зробити
  const above = fail || retrying || !!hint || live.length + closed.length > 0;

  const nowLooks = pile.map((c) => (c.mine ? 'm' : 'g')).join('') + 'c'.repeat(closed.length) + (used.length ? 'u' : '');
  useEffect(() => {
    if (certs && !fail) remember(nowLooks);
  }, [certs, fail, nowLooks]);

  /* Список прийшов, коли людина вже гортала до промокодів: тримаємо їх
     під пальцем, а сертифікати стають вище. */
  const stood = useRef<number | null>(null);
  const seen = useRef<typeof stamp>(null);
  /* Самі промокоди, без заголовка: він зʼявляється разом зі списком. */
  const promoTop = () => promoBox.current?.querySelector(':scope > :not(h2)')?.getBoundingClientRect().top ?? 0;
  const place = () => promoTop() - (root.current?.getBoundingClientRect().top ?? 0);
  useLayoutEffect(() => {
    // після «Спробувати ще раз» і нового коду дивимось на сам сертифікат
    if (stood.current === null || !promos || !window.scrollY || again || stamp !== seen.current) return;
    const shift = place() - stood.current;
    if (shift && promoTop() - shift < window.innerHeight / 2) window.scrollBy({ top: shift, behavior: 'instant' });
  }, [waiting, hint]); // лише коли прийшов список або підказка
  useLayoutEffect(() => {
    stood.current = place();
  });

  function retry() {
    if (retrying) return;
    setAgain(true);
    setTold('');
    onRetry();
  }

  /* Відповідь прийшла, і кнопки, на якій стояв фокус, уже немає. Поки
     fail лишається, це ще той самий збій: кабінет скидає список не
     обовʼязково тим самим кліком. */
  useEffect(() => {
    if (!again || !certs || fail) return;
    setAgain(false);
    if (!certs.length && !hint) setTold(say('wallet.nothing', lang));
    // людина встигла піти деінде — не чіпаємо
    if (document.activeElement && document.activeElement !== document.body) return;
    const find = (what: string) => root.current?.querySelector<HTMLElement>(what);
    const to = find('.wallet-card') ?? find('.wallet-blank h3') ?? find('h2');
    to?.focus({ preventScroll: true });
    if (to) reveal(to);
  }, [again, certs, fail, hint, lang]);

  /* Введений сертифікат приходить разом зі списком — до відповіді на код
     чи після неї. Коли є і те, й те, показуємо його самого — один раз:
     список перечитується і без людини. */
  const here = !!stamp && live.some((c) => c.code === stamp.code);
  useEffect(() => {
    if (!here || seen.current === stamp) return;
    seen.current = stamp;
    // уже вписують наступний код — не смикаємо
    if (typed) return setTold(say('wallet.added', lang));
    setAdding(false);
    const card = root.current?.querySelector<HTMLElement>('.wallet-card');
    card?.removeAttribute('data-quiet');
    card?.focus({ preventScroll: true });
    if (card) reveal(card);
  }, [here, stamp, typed, lang]);

  const form = (
    <CodeForm
      certs={all}
      code={typed}
      lang={lang}
      autoFocus={adding}
      onCode={setTyped}
      onAdd={onAdd}
      onAdded={(code, old) => {
        setStamp({ code, old });
        setOpen(code);
      }}
    />
  );
  /* «Додати» — це зберегти в кабінеті, і назад дороги немає. Хто купив
     комусь і хоче лише глянути, має куди піти. */
  const addForm = (
    <>
      {form}
      <Link className="wallet-link" href={(lang === 'en' ? '/en' : '') + '/gift#gift-check'}>{say('wallet.justCheck', lang)}</Link>
    </>
  );
  const resend = verified ? null : <ResendMail lang={lang} onResend={onResend} />;
  const byMail = hint === 'mail' && !verified;
  const about = hint === 'mail' ? 'wallet.hintMail' : 'wallet.hintPhone';

  const tail = waiting && !ghost ? (
    retrying ? null : <p className="wallet__wait">{say('wallet.loading', lang)}</p>
  ) : (
    <>
      {!above && !promos ? <Blank title={say('wallet.addFirst', lang)} text={say('wallet.addText', lang)}>{addForm}</Blank> : null}
      <div className="wallet__tools">
        {fail || hint || (!above && !promos) ? null : (
          <button type="button" className={'wallet__tool' + (adding ? ' is-on' : '')} onClick={() => setAdding(!adding)}>
            <Icon name="plus" />
            {/* Хрестик біля «Додати» читався б як «не можна» */}
            {say(adding ? 'wallet.hide' : all.length ? 'wallet.add' : 'wallet.addFirst', lang)}
          </button>
        )}
        {used.length ? (
          <button
            type="button"
            className={'wallet__tool wallet__tool--quiet' + (usedOpen ? ' is-on' : '')}
            aria-expanded={usedOpen}
            aria-controls={id + 'used'}
            onClick={() => setUsedOpen(!usedOpen)}
          >
            {/* Під самими промокодами «Використані» — ніби про них */}
            {say(above ? 'wallet.used' : 'wallet.usedCerts', lang)} · {used.length}
            <Icon name="down" />
          </button>
        ) : null}
      </div>
      {adding && !fail && !hint && (above || promos) ? <div className="wallet__add"><Blank text={say('wallet.addText', lang)}>{addForm}</Blank></div> : null}
      <ul className="wallet__used" id={id + 'used'} hidden={!usedOpen}>
        {used.map((c) => (
          <li key={c.code}><Off c={c} sum={c.nominal} state={say('wallet.spent', lang)} lang={lang} /></li>
        ))}
      </ul>
      {verified || fail || byMail ? null : (
        <div className="wallet__mail">
          <p>{say('wallet.unverified', lang)}</p>
          {resend}
        </div>
      )}
    </>
  );

  return (
    <div className={'wallet' + (known ? ' is-still' : '')} ref={root}>
      <Say text={waiting ? say('wallet.loading', lang) : fail ? `${say('wallet.fail', lang)}. ${say('wallet.failText', lang)}` : told} />

      {above ? (
        <section className={'wallet__certs' + (ghost ? ' is-ghost' : '')} inert={ghost}>
          {/* На папері це вже написано — заголовок лишається зчитувачеві */}
          <h2 className="wallet__sr" tabIndex={-1}>{say('wallet.title', lang)}</h2>
          {fail || retrying ? (
            <Blank title={say('wallet.fail', lang)} text={say('wallet.failText', lang)}>
              <button type="button" className={'btn btn--primary btn--sm' + (retrying ? ' is-disabled' : '')} aria-disabled={retrying} onClick={retry}>
                <Label idle={t('gift.retry', lang)} wait={say('wallet.loadingShort', lang)} busy={retrying} />
              </button>
            </Blank>
          ) : null}
          {pile.length ? (
            <>
              <Pile certs={pile} open={open} mark={mark} onOpen={setOpen} lang={lang} onUse={onUse} onCopy={onCopy} />
              <p className="wallet__terms">
                {(['wallet.whenPaid', 'wallet.terms', ...(pile.length > 1 ? ['wallet.oneAtOnce' as const] : [])] as const).map((x) => <Fragment key={x}><span>{say(x, lang)}</span> </Fragment>)}
              </p>
            </>
          ) : null}
          {closed.map((c) => (
            <Off key={c.code} c={c} sum={c.left} state={say('wallet.closed', lang)} lang={lang} onCopy={onCopy} />
          ))}
          {hint ? (
            <Blank title={say(live.length ? `${about}More` as const : about, lang)} text={say(byMail ? 'wallet.hintMailText' : 'wallet.hintText', lang)}>
              {byMail ? resend : null}
              {form}
              <p className="wallet-blank__foot">{linked(say('wallet.noCode', lang), (words) => <Chat>{words}</Chat>)}</p>
            </Blank>
          ) : null}
          {tail}
        </section>
      ) : null}

      {promos ? (
        <section className={(above ? 'wallet__promos' : '') + (waiting && looks === null ? ' is-held' : '')} ref={promoBox}>
          {above ? <h2>{say('wallet.promos', lang)}</h2> : null}
          {promos}
        </section>
      ) : null}

      {above ? null : (
        <section className="wallet__tail">
          <h2 className="wallet__sr" tabIndex={-1}>{say('wallet.title', lang)}</h2>
          {tail}
        </section>
      )}
    </div>
  );
}
