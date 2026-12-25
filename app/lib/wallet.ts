/* ============================================================
   REYTER — сертифікати покупця: кабінет і оформлення
   ------------------------------------------------------------
   Код сертифіката — це гроші, тож показуємо його лише тій людині,
   про яку воркер відповів, і лише доки вона в кабінеті. Вийшла чи
   зайшла інша — попередні картки зникають одразу, а відповідь, що
   запізнилась, не показується ніколи.

   Без React і без мережі: запити приходять ззовні, усе це
   перевіряє tools/wallet-check.ts. Для сторінок — useWallet.
   ============================================================ */

import { giftNormalize } from './gift';
import type { GiftKept, GiftMine, WalletCert } from './gift-api';

export type { WalletCert } from './gift-api';

/* ---------- Картки ---------- */

/** Діючий і з грішми. */
export const walletAlive = (c: WalletCert): boolean => c.state === 'active' && c.left > 0;

/** Свої діючі — для шапки кабінету: скільки їх і скільки на них
 *  грошей. Куплене в подарунок — не її гроші. */
export function walletMine(certs: readonly WalletCert[] | null): { count: number; left: number } {
  const own = (certs ?? []).filter((c) => c.mine && walletAlive(c));
  return { count: own.length, left: own.reduce((sum, c) => sum + c.left, 0) };
}

/** Діючі із залишком (новіші вище) → витрачені → закриті. */
export function walletSort(certs: readonly WalletCert[]): WalletCert[] {
  const group = (c: WalletCert) => (c.state === 'blocked' ? 2 : c.left > 0 ? 0 : 1);
  return [...certs].sort((a, b) => group(a) - group(b) || b.paid - a.paid);
}

/** Що пропонувати в оформленні: лише своє й лише з грішми, більший
 *  залишок перший. Куплене собі, щоб подарувати, не пропонуємо: один
 *  необачний дотик — і подарована людина має порожній сертифікат. */
export function walletOffer(certs: readonly WalletCert[] | null): WalletCert[] {
  return (certs ?? []).filter((c) => c.mine && walletAlive(c)).sort((a, b) => b.left - a.left || b.paid - a.paid);
}

/** Що станеться з товарами на goods гривень: скільки закриє сертифікат,
 *  скільки лишиться на ньому і скільки доплатити карткою. */
export function walletCover(c: Pick<WalletCert, 'left'>, goods: number): { off: number; rest: number; due: number } {
  const sum = Number.isFinite(goods) ? Math.max(0, goods) : 0;
  const off = Math.min(c.left, sum);
  return { off, rest: c.left - off, due: sum - off };
}

/** Додати картку або замінити ту саму свіжішою. */
export const walletPut = (certs: readonly WalletCert[], one: WalletCert): WalletCert[] =>
  walletSort([one, ...certs.filter((c) => c.code !== one.code)]);

/** Коди в тексті, яких ця людина не має серед своїх, — лише впізнати
 *  за кінцем. Замовлення могли оплатити чужим сертифікатом, вписавши
 *  її пошту, а повний код — це гроші. */
export const walletHide = (text: string, certs: readonly WalletCert[] | null): string =>
  text.replace(/RG-[0-9A-Z]{5}-[0-9A-Z]{5}/g, (code) => (certs?.some((c) => c.code === code) ? code : 'RG-…' + code.slice(-3)));

/* ---------- Лист підтвердження ---------- */

/** '' — лист пішов, 'often' — забагато спроб, 'off' — решта. */
export type MailSent = '' | 'often' | 'off';

export const mailSent = (send: () => Promise<void>): Promise<MailSent> =>
  send().then(
    (): MailSent => '',
    (err: { code?: string } | null): MailSent => (err?.code === 'auth/too-many-requests' ? 'often' : 'off')
  );

/* ---------- Стан ---------- */

/** Рівно те, що треба від User із Firebase. */
export interface WalletUser {
  uid: string;
  emailVerified: boolean;
  getIdToken(force?: boolean): Promise<string>;
}

export interface WalletContacts {
  phone: string;
  email: string;
}

export interface WalletState {
  /** Чиї це картки; '' — гість. */
  uid: string;
  /** null — ще вантажимо або не завантажились (тоді fail). */
  certs: WalletCert[] | null;
  /** Реєстр мовчить: про гроші нічого не відомо, але вони цілі.
   *  Буває й поруч із карткою, яку додали щойно: решти не знаємо. */
  fail: boolean;
  hint: '' | 'phone' | 'mail';
  verified: boolean;
}

export type WalletAdded = '' | 'shape' | 'missing' | 'blocked' | 'empty' | 'often' | 'off';

export interface WalletApi {
  mine(input: { idToken: string } & WalletContacts): Promise<GiftMine>;
  keep(input: { idToken: string; code: string }): Promise<GiftKept>;
}

export const EMPTY_WALLET: WalletState = { uid: '', certs: [], fail: false, hint: '', verified: false };

export const freshWallet = (user: Pick<WalletUser, 'uid' | 'emailVerified'> | null | undefined): WalletState =>
  user === null ? EMPTY_WALLET : { ...EMPTY_WALLET, uid: user?.uid ?? '', certs: null, verified: !!user?.emailVerified };

export interface Wallet {
  get(): WalletState;
  subscribe(fn: () => void): () => void;
  /** Хто зараз на сторінці й що він вписав. undefined — вхід ще не
   *  зʼясовано. Те саме вдруге нового запиту не робить. */
  set(user: WalletUser | null | undefined, contacts: WalletContacts): void;
  /** Спитати ще раз. Картки, які вже є, лишаються на місці. */
  retry(): Promise<void>;
  /** Додати сертифікат кодом. */
  add(code: string): Promise<WalletAdded>;
}

export function createWallet(api: WalletApi): Wallet {
  let state = freshWallet(undefined);
  let user: WalletUser | null | undefined;
  let contacts: WalletContacts = { phone: '', email: '' };
  /* Кожен запит має свій номер: відповідь беремо лише на останній.
     Людина змінилась — номер теж новий, тож чужа не пройде. */
  let turn = 0;
  /** Чи відповів реєстр цій людині хоч раз. */
  let known = false;
  const listeners = new Set<() => void>();

  const put = (next: WalletState) => {
    state = next;
    for (const fn of [...listeners]) fn();
  };
  const token = (who: WalletUser, force = false) => who.getIdToken(force).catch(() => '');

  async function ask(who: WalletUser | null, about: WalletContacts, live: () => boolean): Promise<GiftMine> {
    const off: GiftMine = { ok: false, verified: false, certs: [], hint: '', reason: 'off' };
    const idToken = who ? await token(who) : '';
    if (who && !idToken) return off;
    if (!live()) return off;
    const first = await api.mine({ idToken, ...about });
    /* Пошту щойно підтвердили, а в токені ще стоїть «ні»: сам він
       оновлюється раз на годину. Прострочений — та сама історія.
       Просимо свіжий рівно один раз. */
    const stale = first.reason === 'auth' || (first.ok && !first.verified && !!who?.emailVerified);
    if (!who || !stale || !live()) return first;
    const fresh = await token(who, true);
    if (!fresh || !live()) return first;
    const second = await api.mine({ idToken: fresh, ...about });
    return second.ok || !first.ok ? second : first;
  }

  async function load() {
    const who = user;
    if (who === undefined) return;
    const my = ++turn;
    const live = () => my === turn;
    // гість без телефону й пошти: питати нема про що
    if (!who && !contacts.phone && !contacts.email) return put(EMPTY_WALLET);
    if (state.fail) put({ ...state, fail: false });

    const r = await ask(who, contacts, live).catch(
      (): GiftMine => ({ ok: false, verified: false, certs: [], hint: '', reason: 'off' })
    );
    if (!live()) return;
    if (r.ok) {
      known = true;
      // гостеві карток не показуємо, що б нам не відповіли
      return put({ uid: who?.uid ?? '', certs: who ? walletSort(r.certs) : [], fail: false, hint: r.hint, verified: !!who && r.verified });
    }
    /* Старий воркер сертифікатів у кабінеті не знає — тоді й кабінет
       такий, як був. Уже показане невдала спроба не ховає. */
    if (!who || r.reason === 'old') return put({ ...state, certs: state.certs ?? [], fail: false, hint: '', verified: true });
    put({ ...state, fail: !known });
  }

  return {
    get: () => state,
    subscribe(fn) {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
    set(next, about) {
      const other = next === undefined || user === undefined ? next !== user : next?.uid !== user?.uid;
      const asked = about.phone !== contacts.phone || about.email !== contacts.email;
      user = next;
      contacts = { phone: about.phone, email: about.email };
      if (!other && !asked) return;
      if (other) {
        turn++;
        known = false;
        put(freshWallet(next));
      } else if (state.hint) put({ ...state, hint: '' });
      void load();
    },
    retry: load,
    async add(raw) {
      const code = giftNormalize(raw);
      if (!code) return 'shape';
      const who = user;
      if (!who) return 'off';
      let idToken = await token(who);
      let r = idToken ? await api.keep({ idToken, code }) : null;
      if (r?.reason === 'auth' && user?.uid === who.uid) {
        idToken = await token(who, true);
        r = idToken ? await api.keep({ idToken, code }) : null;
      }
      // поки питали, у кабінеті вже інша людина
      if (user?.uid !== who.uid) return 'off';
      if (!r) return 'off';
      if (!r.ok || !r.cert) return r.reason === '' || r.reason === 'auth' ? 'off' : r.reason;
      /* Картку показуємо одразу, а решту (підказку, залишки) перечитуємо.
         Номер запиту новий, тож відповідь, спитана ще до додавання, її
         не зітре. */
      put({ ...state, certs: walletPut(state.certs ?? [], r.cert), fail: false });
      void load();
      return '';
    }
  };
}
