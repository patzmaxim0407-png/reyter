'use client';

import { flushSync } from 'react-dom';
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useLang } from './LangProvider';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCart } from './CartProvider';
import { useToast } from './Toasts';
import AddressFields, { focusAddressField } from './AddressFields';
import PageTop from './PageTop';
import PromoField from './PromoField';
import GiftOffer from './GiftOffer';
import { useWallet } from './useWallet';
import type { User } from 'firebase/auth';
import * as cart from '@/lib/cart';
import * as fb from '@/lib/firebase';
import { DEFAULT_RULES, discountFor, percentOf, type DiscountRules, type LevelNo } from '@/lib/loyalty';
import { readMember, type MemberDoc } from '@/lib/admin/loyalty-db';
import { cartCatalogue, catTitle, freeFromOf, getProduct, uah, type Catalogue } from '@/lib/catalog';
import {
  EMPTY_FORM,
  addressLine,
  checkAddress,
  createAddrBook,
  fromForm,
  toForm,
  type AddressForm,
  type SavedAddress
} from '@/lib/address';
import {
  buildOrder,
  checkCustomer,
  orderNumber,
  withoutDiscount,
  withoutShipping,
  MESSENGERS,
  type Confirm,
  type Customer
} from '@/lib/order';
import { freeReached, quote, underwearSum, type Quote, type QuoteInput } from '@/lib/delivery';
import { customsBlock, parcelWeight } from '@/lib/customs';
import { orderPlaced } from '@/lib/notify';
import type { BillSums, PayInvoice, Replaces } from '@/lib/pay';
import PayAgain from './PayAgain';
import CheckoutGoogleAuth from './CheckoutGoogleAuth';
import {
  giftJust,
  giftSaveCode,
  giftSaved,
  giftSavedFor,
  promoCheck,
  promoMessage,
  promoSaveCode,
  promoSavedCode,
  type GiftSaved,
  type Promo
} from '@/lib/promo';
import { giftCheck, giftTake } from '@/lib/gift-api';
import {
  cardBill,
  giftBill,
  giftLock,
  giftPrint,
  giftReasonKey,
  giftRefusal,
  giftSplit,
  giftTryDone,
  giftTryRead,
  giftTryRefused,
  giftTryTold,
  giftTryWritten,
  payAgainOrder,
  readCode,
  sameGoods,
  withGift,
  withSums,
  within,
  type CodeInput,
  type GiftApplied,
  type GiftVerdict,
  type PayAgainOrder
} from '@/lib/gift-checkout';
import { walletOffer } from '@/lib/wallet';
import { metaCartParams, trackMeta } from '@/lib/meta';

/* ============================================================
   Оформлення замовлення
   ------------------------------------------------------------
   Сторінка, а не крок у панелі кошика: на неї можна повернутись
   назад, кинути посилання й побачити її в історії браузера.

   Порядок дій при відправці той самий, що й був, і саме в такому
   порядку: перевірити поля → перечитати промокод із бази →
   перевірити адресу → зберегти профіль → створити замовлення.
   ============================================================ */

const EMPTY_CONFIRM: Confirm = {
  method: 'messenger',
  messenger: 'telegram',
  phoneMode: 'main',
  altPhone: ''
};

/** Скільки чекаємо базу, якщо замовлення із сертифікатом, мс. */
const WRITE_MS = 12_000;
const TELL_MS = 15_000;
const TAKE_MS = 12_000;
/** Довше на відповідь, хто на сторінці, кнопку не тримаємо. */
const AUTH_MS = 8000;

/** Крапка наприкінці, якщо речення її не має: далі йде ще одне. */
const sentence = (text: string) => (/[.!?…]$/.test(text) ? text : text + '.');

/** Поки замовлення надсилається, числа й кнопки на екрані ті, на які
 *  людина погодилась: вхід у сусідній вкладці чи нова ціна доставки
 *  зʼявляться після відповіді. */
const Hold = memo(
  function Hold({ children }: { on: boolean; children: ReactNode }) {
    return children;
  },
  (_, next) => next.on
);

export default function CheckoutForm() {
  const { t, lang } = useLang();
  const { c: shown, lines: inCart, subtotal: inCartSum, clear } = useCart();
  const toast = useToast();
  const router = useRouter();

  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [comment, setComment] = useState('');
  const [confirm, setConfirm] = useState<Confirm>(EMPTY_CONFIRM);
  const [tg, setTg] = useState('');
  const [addr, setAddr] = useState<AddressForm>(EMPTY_FORM);
  const [saveAddr, setSaveAddr] = useState(true);

  /* Каталог сторінка дістала, коли відкривалась. Якщо воркер порахував
     інакше, перечитуємо його — і рахуємо все нижче вже з нового.
     full — разом із закритими товарами клубу. */
  const [newer, setNewer] = useState<{ c: Catalogue; full: Catalogue } | null>(null);
  const c = newer?.c ?? shown;
  const lines = useMemo(
    () =>
      newer
        ? cart.items(newer.full).map((i, idx) => {
            const p = getProduct(newer.full, i.id)!;
            return { ...i, p, idx, sum: p.price * i.qty };
          })
        : inCart,
    [newer, inCart]
  );
  const subtotal = newer ? lines.reduce((s, i) => s + i.sum, 0) : inCartSum;

  /* Промокод живе тут, а не в полі: при зміні кошика його треба
     перевіряти заново, і поле мусить це побачити. */
  const [promo, setPromo] = useState<Promo | null>(null);
  const [discount, setDiscount] = useState(0);
  const [partial, setPartial] = useState(false);
  const [promoMsg, setPromoMsg] = useState<{ ok: boolean; text: string; quiet?: boolean } | null>(null);
  const [promoBusy, setPromoBusy] = useState(false);

  /* Сертифікат — окремо від промокоду: це не знижка, а гроші, і
     діють вони разом. Залишок від кошика не залежить, тож воркера
     на кожну зміну кількості не питаємо. */
  const [gift, setGift] = useState<GiftApplied | null>(null);
  const [giftBusy, setGiftBusy] = useState(false);
  /* Чий застосований код і звідки: hand — застосували руками на цій
     сторінці, guest — без кабінету. */
  const from = useRef<GiftSaved & { guest: boolean; hand: boolean } | null>(null);
  const seat = useRef('');
  /* Вписане в поле коду, але ще не застосоване. */
  const [typed, setTyped] = useState('');
  /* Промокод з опискою спиняє один раз: друге натискання з тим самим
     текстом — свідоме. */
  const passed = useRef('');
  /* Код перевіряє сама кнопка замовлення: відмову скаже текст біля неї. */
  const quiet = useRef(false);
  /* Код стерли чи виправили — на відповідь про старий не чекаємо. */
  const stopCheck = useRef<(() => void) | null>(null);
  /* Є і промокод, і сертифікат — поле сховалось. Вписане в ньому вже не
     стерти, а «Підтвердити» сперечалось би з ним далі. */
  const full = !!promo && !!gift;
  useEffect(() => {
    if (!full) return;
    stopCheck.current?.();
    setTyped('');
  }, [full]);

  const [user, setUser] = useState<User | null>(null);
  /* Окремий прапорець не дає гостьовому Google-блоку мигнути
     залогіненому покупцеві, поки Firebase відновлює сесію. */
  const [authReady, setAuthReady] = useState(false);

  /* null — ще не обрано; '' — вводимо нову адресу; id — узяли
     збережену. Без книги вибирати нема з чого, і форма
     показується одразу. */
  const [pickedAddr, setPickedAddr] = useState<string | null>(null);

  /* field: імʼя поля з помилкою; 'code' — про код чи промокод; 'gift' —
     що сталось зі спробою. sum — ключ тексту із сумою: її беремо з
     екрана, а не з миті помилки. bill — числа воркера, з якими екран не зійшовся. */
  const [bad, setBad] = useState<{
    field: string;
    text: string;
    sum?: 'giftpay.typed' | 'giftpay.prices' | 'giftpay.changed' | 'dlv.changed';
    bill?: BillSums;
  } | null>(null);
  /* Що щойно зняли — для читача екрана: видно це й так. */
  const [heard, setHeard] = useState<'' | 'offGift' | 'offPromo'>('');
  const [sending, setSending] = useState(false);
  /* Замовлення прийняте, відкривається банк чи /thanks: кошик уже порожній, але
     «у кошику порожньо» — не те, що людина має зараз побачити. */
  const [leaving, setLeaving] = useState(false);

  // «назад» із банку може повернути саме цей кадр
  useEffect(() => {
    const back = (e: PageTransitionEvent) => {
      if (e.persisted) setLeaving(false);
    };
    window.addEventListener('pageshow', back);
    return () => window.removeEventListener('pageshow', back);
  }, []);

  /* Відколи відкрита форма: оформлене раніше — інша покупка. */
  const openedAt = useRef(0);
  useEffect(() => {
    openedAt.current = Date.now();
  }, []);
  /* Кошик спорожнили деінде, а тут уже натиснули «Підтвердити». */
  const [emptied, setEmptied] = useState(false);
  /* Числа, які база вже раз відхилила. */
  const denied = useRef('');

  const nameRef = useRef<HTMLInputElement>(null);
  const phoneRef = useRef<HTMLInputElement>(null);
  const emailRef = useRef<HTMLInputElement>(null);
  const orderRef = useRef<HTMLButtonElement>(null);
  const checkoutTracked = useRef(false);

  /* Checkout рахуємо тоді, коли кошик уже відновився з
     localStorage. Один монтаж — одна подія, навіть якщо далі
     зміниться адреса або вартість доставки. */
  useEffect(() => {
    if (!lines.length || checkoutTracked.current) return;
    checkoutTracked.current = true;
    trackMeta(
      'InitiateCheckout',
      metaCartParams(
        lines.map((line) => ({
          id: line.id,
          quantity: line.qty,
          item_price: line.p.price
        })),
        subtotal
      )
    );
  }, [lines, subtotal]);

  /* Профіль підставляємо після монтування: на сервері його немає,
     і поля, заповнені одразу, розійшлися б із розміткою */
  useEffect(() => {
    const p = cart.getProfile();
    setName(String(p.name || ''));
    setPhone(String(p.phone || ''));
    setEmail(String(p.email || ''));
    setAddr(toForm(p));
    const saved = p.confirm as (Confirm & { phoneMode?: string }) | undefined;
    if (saved) {
      setConfirm({
        ...EMPTY_CONFIRM,
        ...saved,
        /* Старий сайт писав у профіль 'same'. Якби ми лишили це
           значення як є, жодна з двох радіокнопок не була б
           позначена — покупець побачив би порожній вибір. */
        phoneMode: saved.phoneMode === 'other' ? 'other' : 'main'
      });
      setTg(String(saved.telegram || ''));
    }
  }, []);

  /* Пошту залогіненого покупця підставляємо, якщо в профілі
     її ще немає — питати те, що ми вже знаємо, зайве */
  useEffect(
    () =>
      fb.watchAuth((u) => {
        const uid = u?.uid ?? '';
        const was = from.current;
        if (was && !was.uid && uid) {
          // гість застосував і ввійшов: код відтепер його
          was.uid = uid;
          giftSaveCode(was.code, uid, { at: was.at });
        } else if (was && was.uid !== uid) {
          from.current = null;
          setGift(null);
          // у сховищі вже може лежати код нової людини
          if (giftSaved()?.uid === was.uid) giftSaveCode('');
          setPromoMsg({ ok: false, text: t('giftpay.signedOut') });
          changed('sum');
        }
        // і не застосований, лише вписаний, наступна людина бачити не має
        if (seat.current && seat.current !== uid) setTyped((v) => (readCode(v)?.kind === 'gift' ? '' : v));
        seat.current = uid;
        setUser(u);
        setAuthReady(true);
        if (u?.displayName) setName((v) => v || u.displayName || '');
        if (u?.email) setEmail((v) => v || u.email || '');
      }),
    []
  );

  /* Адресна книга профілю: у покупця їх зазвичай кілька —
     собі, на роботу, рідним. */
  const book = useMemo(
    () =>
      createAddrBook({
        get: () => cart.getProfile(),
        save: (p) => {
          cart.saveProfile(p);
          const u = fb.auth()?.currentUser;
          if (u) void fb.saveCloudProfile(u.uid, u.email ?? '', p);
        }
      }),
    []
  );
  const [addrList, setAddrList] = useState<SavedAddress[]>([]);
  const [addrOpen, setAddrOpen] = useState(false);

  useEffect(() => {
    const list = book.list();
    setAddrList(list);
    // є що обрати — беремо основну; немає — одразу форма
    const def = list.length ? book.defaultId() || list[0].id : '';
    setPickedAddr(def);
    setAddrOpen(!def);
    if (def) setAddr(toForm(book.get(def)));
  }, [book]);

  /** Людина сама змінила те, про що повідомлення біля кнопки, — воно вже
   *  неправда. Кличемо лише з її дій: повідомлення, які сайт ставить
   *  разом зі своєю зміною, мають лишитись. */
  function changed(what: 'code' | 'sum' | 'address', fields: string[] = []) {
    setHeard('');
    setBad((b) => (b && (b.sum || (what === 'code' && ['code', 'gift'].includes(b.field)) || fields.includes(b.field)) ? null : b));
  }

  /* Кошик міняють деінде — у шухляді чи в сусідній вкладці. Сирий, зі
     сховища: перечитані ціни його не чіпають. */
  useEffect(() => {
    let was = JSON.stringify(cart.snapshot());
    return cart.subscribe((now) => {
      const next = JSON.stringify(now);
      if (next === was) return;
      was = next;
      setPromoMsg(null);
      changed('sum');
    });
  }, []);

  function pickAddr(id: string) {
    setPickedAddr(id);
    setAddrOpen(!id);
    setAddr(id ? toForm(book.get(id)) : EMPTY_FORM);
    setBad(null);
    setHeard('');
  }

  /* Умови промокоду перевіряємо заново на кожну зміну кошика:
     прибрали товар — і код із порогом суми більше не діє.
     Без цього знижка лишалась би намальованою, а база її
     не визнала б уже при відправці.
     Саме до кадру: інакше «Сума змінилась…» показує — і зчитувач
     читає — спершу стару суму, а за мить нову. */
  useLayoutEffect(() => {
    if (!promo) return;
    const res = promoCheck(promo, cart.forPromo(c), null, user?.email ?? '', whoNow());
    if (res.ok) {
      setDiscount(res.discount ?? 0);
      setPartial(!!res.partial);
      return;
    }
    setPromo(null);
    setDiscount(0);
    setPartial(false);
    promoSaveCode('');
    setPromoMsg({ ok: false, text: promoMessage(res, promo, promoDeps(!user)) });
  }, [lines, promo, c, user]);

  function promoDeps(guest: boolean) {
    return {
      t,
      lang,
      categoryTitle: (id: string) => catTitle(c, id),
      productName: (id: string) => c.products.find((x) => x.id === id)?.name ?? '',
      guest
    };
  }

  /* Обидві перевірки повертають, чому код не підійшов; '' — діє. */
  async function applyPromo(code: string, silent = false, maybe = ''): Promise<string | null> {
    setPromoBusy(true);
    const who = user?.email ?? '';
    const found = (await fb.promoFetch(code)) as Promo | null;
    if (!found && maybe && !gift) {
      setPromoBusy(false);
      const why = await applyGift(maybe);
      if (why !== t('giftpay.missing')) return why;
    }
    /* Скільки разів ЦЯ людина вже брала цей код. Питаємо саме
       тут, а не тримаємо в пам'яті: код вводять раз на кошик, а
       зайвий запит на кожне відкриття сторінки — ні до чого. */
    const used = found?.perUser ? await fb.promoMineUsed(code, who) : 0;
    setMineUsed(used);
    const res = promoCheck(found, cart.forPromo(c), null, who, whoNow(used));
    setPromoBusy(false);

    if (res.ok) {
      setPromo(found);
      setDiscount(res.discount ?? 0);
      setPartial(!!res.partial);
      if (!silent) setPromoMsg(null);
      promoSaveCode(code);
      return '';
    }
    setPromo(null);
    setDiscount(0);
    setPartial(false);
    promoSaveCode('');
    /* Мовчки — коли код підтягнувся зі сховища сам: покупець
       щойно нічого не вводив, і докір йому ні за що */
    const text = promoMessage(res, found, promoDeps(!who));
    if (!silent) setPromoMsg({ ok: false, text, quiet: quiet.current });
    return text;
  }

  async function workerUrl(): Promise<string> {
    const settings = (await fb.loadNotifySettings()) as { workerUrl?: string } | null;
    return String(settings?.workerUrl || '');
  }

  /* Сертифікати, які людина вже має. На ці запити не чекає ніхто:
     немає відповіді — немає рядка, а форма та сама.

     Про вписані телефон і пошту питаємо лише за гостя й за того, хто
     своїх не має. */
  const [alone, setAlone] = useState(false);
  const wallet = useWallet(authReady ? user : undefined, alone ? { phone, email } : undefined);
  const offers = walletOffer(wallet.certs);
  const noOwn = authReady && (!user || (wallet.certs !== null && !offers.length));
  useEffect(() => setAlone(noOwn), [noOwn]);

  /* Застосований код — у кабінет, щойно відомо, чий він: і вписаний
     руками, і той, що чекав зі сторінки сертифіката. Раз на код.
     Давніший міг лишити хтось інший: платити ним можна, а в кабінет —
     лише руками. */
  const kept = useRef('');
  const using = gift?.code ?? '';
  const known = !!wallet.certs?.some((x) => x.code === using);
  const asked = wallet.certs !== null || wallet.fail;
  const { add: keep } = wallet;
  useEffect(() => {
    const key = `${user?.uid} ${using}`;
    if (!user || wallet.uid !== user.uid || !asked || !using || known || kept.current === key) return;
    const x = from.current;
    if (!x || !(x.hand || (x.guest && giftJust(x.at)))) return;
    kept.current = key;
    void keep(using);
  }, [user, wallet.uid, asked, using, known, keep]);

  /* Куплений у подарунок: людина має бачити, що витрачає не своє. */
  const present = wallet.certs?.find((x) => x.code === using && !x.mine);

  /* Код, який застосовують із рядка пропозиції. */
  const [taking, setTaking] = useState('');
  const [taken, setTaken] = useState(0);

  function takeOffer(code: string) {
    if (sending || promoBusy || giftBusy || gift) return;
    changed('code');
    setTaking(code);
    void applyGift(code)
      .then((why) => {
        if (why === '') setTaken((n) => n + 1);
      })
      .finally(() => setTaking(''));
  }

  function dropGift() {
    from.current = null;
    setGift(null);
    giftSaveCode('');
  }

  /* null — код у полі змінили, не дочекавшись відповіді. */
  async function applyGift(code: string, saved: GiftSaved | null = null): Promise<string | null> {
    const refuse = (text: string) => {
      setPromoMsg({ ok: false, text, quiet: quiet.current });
      return text;
    };
    if (!code) return refuse(t('giftpay.shape'));
    setPromoMsg(null);
    setGiftBusy(true);
    const uidNow = () => fb.auth()?.currentUser?.uid ?? '';
    const asker = uidNow();
    try {
      const changed = new Promise<null>((stop) => {
        if (!saved) stopCheck.current = () => stop(null);
      });
      const res = await Promise.race([workerUrl().then((url) => giftCheck(url, code)), changed]);
      if (!res) return null;
      if (res.valid && res.left > 0) {
        const uid = uidNow();
        // поки питали, з кабінету вийшли
        if (asker && asker !== uid) return refuse(t('giftpay.signedOut'));
        const at = saved?.at ?? Date.now();
        from.current = { code, uid, at, guest: !!saved && !saved.uid, hand: !saved };
        setGift({ code, left: res.left });
        setPromoMsg(null);
        giftSaveCode(code, uid, { at });
        return '';
      }
      /* Немає звʼязку — про сам код нічого не відомо, тож збережений
         не стираємо. */
      if (res.ok) {
        giftSaveCode('');
        // порожній чи закритий не пропонуємо вдруге
        if (wallet.certs?.some((x) => x.code === code)) void wallet.retry();
      }
      return refuse(t(giftReasonKey(!res.ok ? '' : res.valid ? 'empty' : res.reason)));
    } finally {
      stopCheck.current = null;
      setGiftBusy(false);
    }
  }

  /** Вписали той самий код, що вже діє. */
  const already = (input: CodeInput) =>
    input.kind === 'gift' ? !!input.code && input.code === gift?.code
      : input.code === promo?.code || (!!input.maybe && input.maybe === gift?.code);

  /* Поле одне: котрий це код, вирішуємо за його виглядом. Не
     підійшов — лишаємо його в полі: виправити одну літеру легше, ніж
     набирати все наново. */
  async function applyTyped(): Promise<{ kind: 'gift' | 'promo'; why: string | null } | null> {
    const input = readCode(typed);
    if (!input) return null;
    const { kind } = input;
    if (already(input)) {
      setTyped('');
      setPromoMsg(null);
      return { kind, why: '' };
    }
    let why: string | null;
    if (kind === 'gift' ? gift : promo) {
      why = t(kind === 'gift' ? 'giftpay.second' : 'giftpay.secondPromo');
      setPromoMsg({ ok: false, text: why, quiet: quiet.current });
    } else {
      why = await (kind === 'gift' ? applyGift(input.code) : applyPromo(input.code, false, input.maybe));
    }
    if (why === '') setTyped('');
    return { kind, why };
  }

  /* Раніше застосований код перечитуємо з бази: адмін міг його
     вимкнути або він міг протермінуватись, поки кошик лежав */
  useEffect(() => {
    const saved = promoSavedCode();
    if (saved) void applyPromo(saved, true);
    // разово, на монтуванні
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* Збережений сертифікат — щойно відомо, хто на сторінці. Доти кнопка
     чекає: інакше встигли б заплатити повну суму. Про нього, на відміну
     від промокоду, кажемо й тоді, коли він не підійшов: інакше людина
     певна, що ним уже платить. */
  useEffect(() => {
    if (from.current || !giftSaved()) return;
    if (!authReady) {
      setGiftBusy(true);
      const timer = setTimeout(() => setGiftBusy(false), AUTH_MS);
      return () => clearTimeout(timer);
    }
    const { saved, gone } = giftSavedFor(user?.uid ?? '');
    if (saved) return void applyGift(saved.code, saved);
    setGiftBusy(false);
    if (gone) setPromoMsg({ ok: false, text: t(gone === 'left' ? 'giftpay.signedOut' : 'giftpay.expired') });
    // разово, коли вхід зʼясовано
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authReady]);

  /* ---------- Вартість доставки ----------
     Перевізник має назвати ціну ще до «Підтвердити»: людина
     мусить розуміти, у що їй стане замовлення, а не дізнаватись
     це у відділенні.

     Хто платить — вибір покупця. По Україні звично платити при
     отриманні, тож так і стоїть за замовчуванням. За кордон
     платить відправник, тобто ми, — там вибору немає, і сума
     входить у замовлення. */
  /* Знижка за рівнем програми лояльності.

     Покупець вирішує сам, застосувати її чи ні: бали
     нараховуються від СПЛАЧЕНОЇ суми, тож застосована знижка
     зменшує бали рівно на свою величину. Біля порога рівня
     вигідніше заплатити повну ціну й перейти на рівень, де
     знижка більша назавжди. */
  const [member, setMember] = useState<MemberDoc | null>(null);
  /* Скільки разів цей покупець уже брав саме цей код. Потрібне
     для кодів, обмежених «раз на людину»: загальний лічильник не
     знає, хто його крутив. */
  const [mineUsed, setMineUsed] = useState(0);
  const [loyaltyOn, setLoyaltyOn] = useState(true);
  const [rules, setRules] = useState<DiscountRules>(DEFAULT_RULES);

  useEffect(() => {
    // рівень попередньої людини — не знижка для наступної
    setMember(null);
    if (!user?.email) return;
    /* Пошта в замовленні — завжди акаунтна. Профіль міг зберегти
       іншу ще з часів, коли поле було відкрите. */
    setEmail(user.email);
    let alive = true;
    const d = fb.db();
    if (!d) return;
    void readMember(d, user.email, new Date()).then((m) => {
      if (alive) setMember(m);
    });
    void fb.loadNotifySettings().then((raw) => {
      const box = (raw ?? {}) as { loyalty?: Partial<DiscountRules> };
      if (alive && box.loyalty) setRules({ ...DEFAULT_RULES, ...box.loyalty });
    });
    return () => {
      alive = false;
    };
  }, [user]);

  /* Рахуємо тими самими правилами, що й воркер: він виставить
     рахунок сам, і два різні підрахунки означали б, що покупець
     платить не ту суму, яку бачив. */
  const money = useMemo(
    () =>
      discountFor(
        (member?.level ?? 1) as LevelNo,
        lines.map((l) => ({
          sum: l.sum,
          category: String(l.p?.category ?? ''),
          sale: !!l.p?.sale
        })),
        discount,
        rules,
        loyaltyOn && !!member
      ),
    [member, lines, discount, rules, loyaltyOn]
  );

  const loyaltyOff = money.loyalty;
  const offTotal = money.total;
  const goods = Math.max(0, subtotal - offTotal);
  const freeShip = freeReached(underwearSum(c, lines), freeFromOf(c));
  /* Ціна разом із питанням, на яке вона відповідає. Питання вже
     інше — стару не ховаємо (сума стрибала б униз і назад), а
     позначаємо, що вона оновлюється. */
  const [shipped, setShipped] = useState<{ key: string; q: Quote } | null>(null);
  const [lateShip, setLateShip] = useState<{ key: string; q: Quote } | null>(null);
  const [payShip, setPayShip] = useState<'branch' | 'order'>('branch');

  const carrier = addr.carrier;
  const cityRef = addr.cityRef;
  const branch = addr.branch;
  const country = addr.countryCode;
  const intlCity = addr.intlCity;
  const intlCityId = addr.intlCityId;
  /* Спосіб отримання міняє тариф: поштомат і пункт видачі
     коштують не так, як власне відділення. */
  const intlType =
    addr.intlMode === 'address'
      ? 'address'
      : addr.intlBranchType === 'Postomat'
        ? 'postomat'
        : addr.intlBranchType === 'PUDO'
          ? 'pudo'
          : 'branch';

  const shipKey = JSON.stringify({
    carrier,
    cityRef,
    // ознаки поштомата у формі немає — впізнаємо за назвою
    postomat: /поштомат|postomat/i.test(branch || ''),
    country,
    city: intlCity,
    cityId: intlCityId,
    intlType,
    declared: goods,
    weight: parcelWeight(c, lines),
    free: freeShip
  } satisfies QuoteInput);

  useEffect(() => {
    let alive = true;
    const late = (q: Quote) => {
      if (alive) setLateShip({ key: shipKey, q });
    };
    void quote(JSON.parse(shipKey) as QuoteInput, late).then((q) => {
      if (alive) setShipped({ key: shipKey, q });
    });
    return () => {
      alive = false;
    };
  }, [shipKey]);

  /* Точна ціна прийшла після табличної. Поки замовлення оформлюється,
     чисел на екрані не міняємо: на них людина вже погодилась. */
  useEffect(() => {
    if (!lateShip || sending) return;
    setLateShip(null);
    if (lateShip.key === shipKey) setShipped(lateShip);
  }, [lateShip, sending, shipKey]);

  const ship = shipped?.q ?? null;
  const counting = shipped?.key !== shipKey;

  /* За кордон «оплачу у відділенні» не буває: для відправлень з
     України платить відправник. */
  useEffect(() => {
    if (carrier === 'intl') setPayShip('order');
  }, [carrier]);

  const shipCost = ship && !ship.unknown && !ship.free ? ship.cost : 0;
  /** Для записки менеджерові: ціна на попередню адресу там зайва. */
  const shipNow = counting ? 0 : shipCost;
  const shipInTotal = payShip === 'order' ? shipCost : 0;
  const total = goods + shipInTotal;

  const split = gift ? giftSplit(goods, shipInTotal, gift) : null;
  /** Платити карткою нічого: ні банку, ні його сторінки не буде. */
  const covered = !!split && split.due === 0;

  /* Поки сертифікат перевіряється, форму не відправляємо: людина
     заплатила б повну суму, маючи код у руках. */
  const canSubmit = lines.length > 0 && !sending && !giftBusy;

  /* Доставка входить у суму, а її ціна ще рахується: без неї
     людина певна, що заплатила за все, а платив би магазин. */
  const shipWait = counting && payShip === 'order';
  /** До сплати карткою — число, на яке погоджується людина. */
  const toPay = split ? split.due : total;
  /* Натиснули, поки ціна рахувалась. Памʼятаємо, що було на
     екрані: згода стосується саме цих чисел. */
  const [agreed, setAgreed] = useState<{ total: number; toPay: number } | null>(null);

  useEffect(() => {
    if (!agreed || shipWait || giftBusy) return;
    setAgreed(null);
    if (agreed.total === total && agreed.toPay === toPay) void submit();
    else setBad({ field: 'ship', text: '', sum: 'dlv.changed' });
    // решта чисел — із того самого кадру
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agreed, shipWait, giftBusy]);

  /* Нову суму назвемо, коли й доставку перераховано: доти кнопка чекає */
  const waiting = !!agreed || (!!bad?.sum && shipWait);
  /* Поки надсилали, кнопка була вимкнена й фокус загубила: після відмови
     він вертається, щоб «натисніть ще раз» спрацювало й з клавіатури. */
  const working = sending || giftBusy || waiting;
  const worked = useRef(false);
  useEffect(() => {
    if (sending || waiting) worked.current = true;
    if (working || !worked.current) return;
    worked.current = false;
    // хибне поле адреси забере фокус саме
    if (bad && bad.field in EMPTY_FORM) return;
    if (document.activeElement === document.body) orderRef.current?.focus({ preventScroll: true });
    // bad — із того самого кадру, що й кінець надсилання
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [working, sending, waiting]);

  /* Ціни перечитали з бази, а з рахунком вони однаково не зійшлись:
     тоді погоджуємо числа воркера. */
  const theirBill = bad?.bill;
  const offered =
    theirBill && (theirBill.goods !== subtotal || theirBill.discount !== offTotal) && theirBill.shipping === shipInTotal
      ? theirBill
      : null;

  async function submit() {
    if (!canSubmit) return;
    /* Натиснули під написом із числами воркера — на них і згодні. */
    const theirs = offered;
    setBad(null);

    const who = checkCustomer({ name, phone, email });
    if (who) {
      setBad({ field: who.field, text: t(who.key) });
      const map = { name: nameRef, phone: phoneRef, email: emailRef };
      map[who.field].current?.focus();
      return;
    }

    /* Код вписали, а «Застосувати» не натиснули: заплатили б повну
       суму, маючи знижку чи сертифікат у руках. */
    const raw = typed.trim();
    const input = readCode(raw);
    if (input && already(input)) {
      setTyped('');
      setPromoMsg(null);
    } else if (raw && raw !== passed.current) {
      setSending(true);
      quiet.current = true;
      const res = await applyTyped().finally(() => {
        quiet.current = false;
        setSending(false);
      });
      if (res?.why === null) return;
      if (res) {
        const skip = res.kind === 'promo' && !!res.why;
        if (skip) passed.current = raw;
        setBad(
          res.why
            ? { field: 'code', text: skip ? sentence(res.why) + ' ' + t('giftpay.typedSkip') : res.why }
            : { field: 'code', text: '', sum: 'giftpay.typed' }
        );
        return;
      }
    }

    // адресу з помилкою чекати не варто: про неї скаже перевірка нижче
    if (shipWait && !checkAddress(addr)) {
      setAgreed({ total, toPay });
      return;
    }

    setSending(true);
    const unlock = gift ? await giftLock() : null;
    /* Сума й право записати замовлення залежать від акаунта, а його міняє
       й сусідня вкладка. Сертифікат списав би погоджене раніше, а база
       замовлення відхилила б. true — акаунт уже не той, що на екрані.
       Сесію, яку Firebase відновлює сам, за вхід не беремо: поки її
       немає, база мовчить, і сертифікат на екран не потрапляє. */
    const seen = user?.uid ?? '';
    const moved = () => {
      if (!gift || (fb.auth()?.currentUser?.uid ?? '') === seen) return false;
      setBad({ field: 'gift', text: t('giftpay.account') });
      return true;
    };
    try {
      if (gift && cart.emptied()) {
        doneElsewhere();
        return;
      }
      /* Промокод перечитуємо з бази саме зараз: між застосуванням
         і натисканням «Підтвердити» його могли вимкнути, вичерпати
         або він міг протермінуватись. Інакше замовлення пішло б
         зі знижкою, яку база вже не визнає. */
      let code = '';
      let off = 0;
      if (promo) {
        const who = user?.email ?? '';
        const fresh = (await fb.promoFetch(promo.code ?? '')) as Promo | null;
        // пошту передаємо й тут: без неї персональний код власника
        // не пройшов би останню перевірку, хоч щойно був прийнятий
        const res = promoCheck(fresh, cart.forPromo(c), null, who, whoNow(mineUsed));
        if (!res.ok) {
          setPromo(null);
          setDiscount(0);
          setPartial(false);
          promoSaveCode('');
          setPromoMsg({ ok: false, text: promoMessage(res, fresh, promoDeps(!who)) });
          setBad({ field: 'code', text: t('promo.dropped') });
          return;
        }
        code = promo.code ?? '';
        off = res.discount ?? 0;
        setDiscount(off);
      }

      const problem = checkAddress(addr);
      if (problem) {
        setBad({ field: problem.field, text: t(problem.key) });
        // помилку в захованій формі покупець не побачить
        setAddrOpen(true);
        // фокус ставимо після того, як форма розкриється
        requestAnimationFrame(() => focusAddressField('co', problem.field));
        return;
      }

      const customer: Customer = {
        name: name.trim(),
        phone: phone.trim(),
        email: email.trim(),
        ...fromForm(addr),
        comment: comment.trim(),
        confirm: (() => {
          /* Логін пишемо лише коли месенджер справді Telegram.
             Перевіряти сире confirm.messenger не можна: за
             замовчуванням там 'telegram', і покупець, який обрав
             дзвінок, отримав би в замовленні чужий рядок «@…». */
          const messenger = confirm.method === 'messenger' ? confirm.messenger : '';
          const login = messenger === 'telegram' ? tg.trim().replace(/^@+/, '') : '';
          return {
            ...confirm,
            messenger,
            altPhone: confirm.phoneMode === 'other' ? confirm.altPhone.trim() : '',
            ...(login ? { telegram: login } : {})
          };
        })(),
        /* Поріг безкоштовної доставки ЗАМОРОЖУЄМО в замовленні.
           Магазин змінить його завтра — а це замовлення має й
           через рік показувати правило, за яким його оформили.
           Так само, як собівартість фіксується в мить продажу.

           Усередині customer, а не окремим полем: правила бази
           перелічують дозволені поля замовлення й публікуються
           руками, тож нове поле верхнього рівня спинило б живий
           сайт до тієї хвилини — і спинило б мовчки. */
        freeFrom: freeFromOf(c)
      };

      /* Профіль запамʼятовуємо мерджем: у ньому лежить адресна
         книга, і перезапис обʼєктом покупця стер би її */
      const profile = { ...cart.getProfile(), ...customer, comment: '' };
      cart.saveProfile(profile);
      /* І в хмару — щоб на іншому пристрої не набирати заново.
         Без цього залогінений покупець щоразу заповнював би
         форму з нуля, хоч акаунт у нього є. */
      if (user) void fb.saveCloudProfile(user.uid, user.email ?? '', profile);

      // Нову адресу за бажанням кладемо в книгу
      if (saveAddr && !pickedAddr) {
        book.save(fromForm(addr), { makeDefault: !book.list().length });
      }

      let order = buildOrder({
        c,
        lines,
        customer,
        subtotal,
        discount: offTotal,
        promoCode: code,
        promoOff: money.promo,
        loyaltyOff,
        loyaltyLevel: loyaltyOn && member ? member.level : 0,
        shipping: shipInTotal,
        /* Коли платить отримувач, сума в замовлення не входить —
           але менеджер має її бачити, інакше рахунок і каса
           розійдуться. */
        shippingNote:
          shipNow && payShip === 'branch' ? `≈${shipNow} грн, оплата у відділенні` : '',
        /* За кордон посилка не поїде без декларації, а збирати її
           щоразу вручну — найкоротший шлях до помилки в коді
           товару. Тому замовлення несе готовий перелік. */
        customs: carrier === 'intl' ? customsBlock(c, lines) : '',
        now: new Date(),
        t
      });

      /* Ключ відстеження рахуємо ДО запису: гість без акаунта
         має бачити статус одразу після оформлення, а ключ мусить
         лежати в самому замовленні — телефон потім відредагують
         в адмінці, і порахувати його заново вже не вийде. */
      const { trackKey, trackCreate } = await import('@/lib/track');
      let key = await trackKey(order.num, customer.phone);

      /* Рахунок виставляємо ДО запису замовлення: його номер має
         лягти в сам документ, а дописати поле потім покупець уже
         не має права — і це правильно.

         Суму рахує воркер із каталогу, ми лише кажемо, що саме
         замовили. Якби суму передавали звідси, її можна було б
         переписати в консолі браузера й купити все за гривню. */
      const { payCreate, rememberInvoice } = await import('@/lib/pay');
      const { metaBrowserContext } = await import('@/lib/meta');
      const settings = (await fb.loadNotifySettings()) as { workerUrl?: string } | null;
      /* Рівень воркер перевірить сам, нашим токеном. Якщо токен
         не дістанеться (вийшли з акаунта в сусідній вкладці) —
         рахунок буде без знижки лояльності, і це чесніше, ніж
         повірити браузеру на слово. */
      const idToken = user ? await user.getIdToken().catch(() => '') : '';

      const invoice = (num: string, previous: string[], card?: string, replaces?: Replaces[]) =>
        payCreate(String(settings?.workerUrl || ''), {
          idToken,
          loyalty: loyaltyOn && !!member,
          orderNum: num,
          items: order.items.map((i) => ({ id: i.id, size: i.size || '', qty: i.qty })),
          promo: code,
          shipping: shipInTotal,
          email: customer.email,
          phone: customer.phone,
          meta: metaBrowserContext(),
          // мова вирішує, на яку сторінку подяки поверне банк
          lang: card ? lang : 'uk',
          previous,
          gift: card,
          replaces
        });

      if (moved()) return;
      let bill: PayInvoice;
      if (gift) {
        const done = await giftBill({
          subtotal: theirs?.goods ?? subtotal,
          discount: theirs?.discount ?? offTotal,
          shipping: shipInTotal,
          gift,
          print: giftPrint({
            code: gift.code,
            promo: code,
            loyalty: loyaltyOn && !!member,
            shipping: shipInTotal,
            items: lines,
            phone: customer.phone,
            email: customer.email,
            address: addressLine(customer),
            name: customer.name,
            comment: customer.comment,
            confirm: customer.confirm
          }),
          newNum: () => orderNumber(new Date(), undefined, { digits: 5 }),
          create: (num, before, old) => invoice(num, before, gift.code, old)
        });
        if (moved()) return;
        /* Далі — лише коли воркер підтвердив рівно ті числа, що на
           екрані. Інакше замовлення не пишемо. */
        if (done.verdict.do !== 'write') {
          await giftStop(done.verdict, done.bill);
          return;
        }
        bill = done.bill;
        if (theirs) order = withSums(order, theirs);
        order = withGift(order, done.num, { code: gift.code, off: done.verdict.off }, t);
        if (payShip === 'branch' && !ship?.free) order.customer.shipLater = shipNow || true;
        key = await trackKey(order.num, customer.phone);
      } else {
        const done = await cardBill({
          num: order.num,
          create: (num, before, old) => invoice(num, before, undefined, old)
        });
        bill = done.bill;
        if (done.stop) {
          setBad({ field: 'gift', text: stopText(bill) });
          return;
        }
      }
      if (bill.ok && bill.invoiceId) {
        order.payInvoiceId = bill.invoiceId;
        rememberInvoice(order.num, bill.invoiceId);
      }

      /* Спершу база — це єдине, що не можна втратити. Решта
         (відстеження, лист, Telegram, лічильник промокоду) вже
         необовʼязкова: замовлення видно в адмінці й без них. */
      const write = (o: typeof order) => {
        const saved = fb.createOrder(o, { trackKey: key, lang: 'uk' });
        // undefined — база мовчить: запис стоїть у черзі браузера
        return gift ? within(saved, WRITE_MS) : saved;
      };
      if (moved()) return;
      let id = await write(order);
      // база відмовила саме через це — обхідний запис нижче не потрібен
      if (id === null && moved()) return;
      const instead = giftTryWritten();

      /* Сертифікат спише рівно те, на що людина погодилась. Записати
         замовлення без знижки означало б борг, якого вона не бачила:
         показуємо нову суму й чекаємо згоди. Та сама відмова вдруге —
         знижку знімаємо самі. */
      if (id === null && gift && order.discount > 0) {
        giftTryRefused(order.num);
        const sums = [order.subtotal, order.discount, code].join();
        if (denied.current === sums) {
          setPromo(null);
          setDiscount(0);
          setPartial(false);
          promoSaveCode('');
          setLoyaltyOn(false);
        } else {
          denied.current = sums;
          await refresh();
        }
        setBad({ field: 'gift', text: '', sum: 'giftpay.changed' });
        return;
      }

      /* Остання лінія оборони: якщо базі щось не сподобалось —
         пробуємо ще раз без того, що їй могло не сподобатись. Це
         знижка; немає знижки — доставка в сумі. Мовчки втратити
         замовлення не можна: людина от-от заплатить у банку, — і
         саме так одне міжнародне замовлення й зникло. */
      if (id === null) {
        /* Рахунок банку вже міг узяти доставку — менеджер має це
           прочитати, інакше оплата «не зійдеться» із сумою. */
        const inBill = bill.ok && shipInTotal > 0 ? ', уже в рахунку банку' : '';
        const bare = order.discount > 0
          ? withoutDiscount(order, bill.ok ? bill.amount : 0, t)
          : withoutShipping(order, shipNow ? `≈${shipNow} грн${inBill}` : '', t);
        id = await write(bare);
        /* Лист і Telegram кажуть те, що лягло в базу. Не лягло
           нічого — лишається те, що людина бачила на екрані. */
        if (id !== null) order = bare;
      }

      /* Гроші із сертифіката списуємо лише за замовленням, яке в
         магазину вже є. Бази не дочекались — досить листа чи Telegram;
         не дійшло нічого — нічого й не списуємо. */
      let told = !!gift && giftTryRead().told === true;
      if (gift && !id && !told) {
        const { num } = order;
        const tell = orderPlaced(settings, order, 'uk', t, bill.gift?.left, instead).then((r) => {
          const got = r.telegram.ok || r.email.ok;
          // відповідь могла й запізнитись — повтор однаково має знати
          if (got) giftTryTold(num);
          return got;
        });
        told = !!(await within(tell, TELL_MS));
        if (!told) {
          setBad({ field: 'gift', text: t('giftpay.unsent') });
          return;
        }
      }

      /* І якщо навіть це не пройшло — кажемо прямо. «Прийнято»
         поверх втраченого замовлення гірше за будь-яку помилку. */
      if (id === null) {
        toast(
          'Замовлення прийнято й уже надіслано менеджеру, але не збереглося в кабінеті. ' +
            'Збережіть номер ' + order.num + ' — менеджер звʼяжеться з вами.'
        );
      }

      /* Запис відстеження створюємо лише коли замовлення справді
         лягло в базу. Інакше покупець бачив би статус замовлення,
         якого в магазині немає. */
      const sent: Promise<unknown>[] = [];
      if (id !== null && key) sent.push(trackCreate({ ...order, status: 'new', trackKey: key }));

      const saved = cart.getOrders();
      saved.unshift({ ...order, _id: id ?? null, trackKey: key } as never);
      cart.saveOrders(saved.slice(0, 50));

      /* Замовлення віддано магазинові: наступне — уже інше, і номер
         йому потрібен свій. */
      giftTryDone();

      /* Кошик забуваємо одразу, а не після списання чи очікування
         нижче: закриють вкладку тим часом — на оформленні чекатиме
         «оплатити», а не повний кошик, з якого вийде друге замовлення. */
      if (gift || (bill.ok && bill.pageUrl)) setLeaving(true);
      clear();
      promoSaveCode('');
      from.current = null;
      giftSaveCode('');

      let left = bill.gift?.left;
      if (gift) {
        /* Лист і Telegram — після списання: вони кажуть, чи гроші вже
           взято. Не вийшло — розбереться сторінка подяки. */
        if (bill.covered) {
          const took = giftTake(String(settings?.workerUrl || ''), { orderNum: order.num, code: gift.code });
          const done = await within(took, TAKE_MS);
          if (done?.ok) left = done.left;
        }
      }

      if (code) sent.push(fb.promoConsume(code, order.customer.email || user?.email || ''));
      if (!told) sent.push(orderPlaced(settings, order, 'uk', t, left, instead));

      /* Перехід на чужу сторінку обриває все, що ще в дорозі: банк
         відкривався швидше, ніж записувались відстеження й лічильник
         промокоду. Чекаємо недовго: повільна пошта чи відмова
         будь-кого з трьох не привід не пустити людину платити. */
      const settled = Promise.allSettled(sent);
      if (bill.ok && bill.pageUrl) {
        await Promise.race([settled, new Promise((done) => setTimeout(done, 1500))]);
      }

      /* Рахунок виставлено — ведемо покупця платити. Замовлення
         вже в базі: якщо він передумає просто на сторінці банку,
         менеджер це побачить і зможе надіслати посилання ще раз.

         Заміна адреси, а не перехід усередині сайту: сторінка
         банку — чужа, і повертатись «назад» покупець має на
         подяку, а не на форму оформлення. */
      if (bill.ok && bill.pageUrl) {
        /* На телефоні посилання може забрати застосунок банку: вкладка
           лишиться тут і має казати «чекає на оплату». */
        setLeaving(false);
        window.location.assign(bill.pageUrl);
        return;
      }

      const mail = customer.email ? `&mail=${encodeURIComponent(customer.email)}` : '';

      /* Усе закрив сертифікат: рахунку немає, бо платити нічого. */
      if (bill.paid || bill.covered) {
        const base = lang === 'en' ? '/en' : '';
        router.push(`${base}/thanks?num=${encodeURIComponent(order.num)}${mail}`);
        return;
      }

      /* Рахунок не вийшов. Мовчати не можна: людина щойно
         оформила замовлення й має знати, що грошей із неї ще не
         взяли, а посилання прийде листом. */
      toast(
        'Замовлення №' + order.num + ' записано, але почати оплату не вдалося' +
          (bill.error ? ' (' + bill.error + ')' : '') +
          '. Ми надішлемо посилання на оплату — перевірте пошту.'
      );

      // Номер потрібен на сторінці подяки, а стан між сторінками
      // не переживе перезавантаження — передаємо адресою
      router.push(`/thanks?num=${encodeURIComponent(order.num)}${mail}`);
    } finally {
      unlock?.();
      setSending(false);
    }
  }

  /** Поки чекали черги, це саме замовлення оформила інша вкладка. */
  function doneElsewhere() {
    const last = cart.getOrders()[0];
    const again = payAgainOrder((last ?? {}) as Record<string, unknown>);
    /* Кошик могли й просто спорожнити. «Прийнято» — лише коли там саме
       ця покупка, а не торішня. */
    const same = !!last && again.gift?.code === gift?.code && sameGoods(last.items, lines) &&
      Date.parse(String(last.date)) >= openedAt.current;
    if (same && !again.due) {
      setLeaving(true);
      router.push(`${lang === 'en' ? '/en' : ''}/thanks?num=${encodeURIComponent(again.num)}`);
    } else if (!same) setEmptied(true);
    cart.notify();
  }

  /** Воркер не дав рахунку: чому й що далі. */
  function stopText(bill: PayInvoice): string {
    const { gone, before } = bill;
    if (gone) return t('giftpay.already');
    if (!before) return giftRefusal(bill, lang);
    return t(before.paid ? 'giftpay.beforePaid' : 'giftpay.beforePaying').replace('{num}', before.orderNum);
  }

  /** Перечитати ціни, код і рівень: вкладка могла застаріти. */
  async function refresh() {
    const who = user?.email ?? '';
    const d = fb.db();
    const [shop, found, now] = await Promise.all([
      within(fb.loadFreshShop(), 10_000),
      promo ? within(fb.promoFetch(promo.code ?? ''), 10_000) : null,
      d && who ? within(readMember(d, who, new Date()), 10_000).catch(() => undefined) : undefined
    ]);
    if (shop) {
      const fresh = cartCatalogue(shop.products, shown.stock, shop.categories ?? shown.categories ?? [], shop.freeFrom);
      setNewer({ c: fresh, full: { ...fresh, products: [...fresh.products, ...shop.mine] } });
      if (shop.loyalty) setRules({ ...DEFAULT_RULES, ...(shop.loyalty as Partial<DiscountRules>) });
    }
    if (found) setPromo(found as Promo);
    if (now) setMember(now);
  }

  /** Воркер не підтвердив сертифікат так, як він на екрані. Лишаємо
   *  людину на формі й кажемо, що сталось і що робити далі. */
  async function giftStop(v: GiftVerdict, bill: PayInvoice) {
    if (v.do === 'stale') {
      await refresh();
      setGift((g) => g && v.gift);
      setBad({ field: 'gift', text: '', sum: 'giftpay.prices', bill: v.sums });
      return;
    }
    if (v.do === 'drop') {
      dropGift();
      setPromoMsg({ ok: false, text: giftRefusal(bill, lang) });
      setBad({ field: 'code', text: t('giftpay.dropped') });
      return;
    }
    if (v.do === 'ask') {
      setGift((g) => g && v.gift);
      setBad({ field: 'gift', text: '', sum: 'giftpay.changed' });
      return;
    }
    setBad({ field: 'gift', text: v.do === 'old' ? t('giftpay.old') : stopText(bill) });
  }

  /* Останнє замовлення цього браузера — його ми й пропонуємо
     доплатити. Лежить у сховищі поруч із кошиком, тож ані входу,
     ані звернень у базу для цього не треба.

     Читаємо ПІСЛЯ появи сторінки, а не під час малювання: сервер
     сховища не бачить, і якби перший кадр у браузері вже містив
     цю панель, React вважав би розмітку розбіжною й перемальовував
     би сторінку цілком. Саме таку помилку я собі й зробив. */
  const [pending, setPending] = useState<PayAgainOrder | null>(null);

  useEffect(() => {
    if (lines.length) {
      setPending(null);
      return;
    }
    const last = (cart.getOrders() || [])[0] as (Record<string, unknown> & { trackKey?: string }) | undefined;
    const again = payAgainOrder(last || {});
    if (!last || !again.num || !again.items.length) return;
    /* Відстеження могло ще не дописатись, а замовлення із сертифікатом —
       закритись і без нього. Його відсутність нічого не означає: для
       сертифіката — перший день, для решти — перші 10 хвилин. */
    const fresh = Date.now() - Date.parse(String(last.date)) < (again.gift ? 24 * 60 : 10) * 60_000;

    /* Памʼять браузера — не джерело правди про замовлення.
       Магазин міг його вже скасувати чи видалити, а тут і далі
       висіла б кнопка «Оплатити»: банк про наші статуси не знає й
       гроші прийме. Тому спершу питаємо публічне відстеження — по
       ключу, який зберегли собі при оформленні.

       Не відповіло — показуємо: мовчання мережі не привід ховати
       від людини її ж незавершену оплату. */
    let alive = true;
    /* Модуль відстеження підвантажуємо, а не тягнемо в сторінку:
       він веде за собою базу, а більшості відкриттів кошика вона
       тут не потрібна зовсім. Так само зроблено при оформленні. */
    void import('@/lib/track')
      .then(({ trackStatus }) => trackStatus(last.trackKey))
      .then((state) => {
        if (!alive) return;
        const dead = (!state.alive && !fresh) || state.status === 'cancelled' || state.status === 'done';
        if (dead) return;
        setPending(again);
      });
    return () => {
      alive = false;
    };
  }, [lines.length]);

  /* Хто перед нами з погляду програми: рівень і власні
     використання коду. Гість дає нулі, і код для гостей йому
     спрацює, а код «лише для учасників» — ні. */
  const whoNow = (used = 0) => ({ level: member?.level ?? 0, used });

  const summary = useMemo(
    () =>
      lines.map((i) => ({
        key: i.idx,
        name: i.p.name,
        size: i.size,
        qty: i.qty,
        sum: i.sum,
        cat: catTitle(c, i.p.category),
        parts: (i.parts || []).map((x) => {
          const sp = getProduct(c, x.id);
          return [catTitle(c, sp?.category), sp?.name ?? x.id, x.size].filter(Boolean).join(' · ');
        })
      })),
    [lines, c]
  );

  const badText = !bad?.sum
    ? bad?.text
    : offered && gift
      ? (() => {
          const s = giftSplit(Math.max(0, offered.goods - offered.discount), offered.shipping, gift);
          return t('giftpay.theirs')
            .replace('{goods}', uah(offered.goods - offered.discount, lang))
            .replace('{off}', uah(s.off, lang))
            .replace('{due}', uah(s.due, lang));
        })()
      : t(bad.sum)
          .replace('{sum}', uah(toPay, lang))
          .replace('{off}', uah(split?.off ?? 0, lang))
          .replace('{due}', uah(toPay, lang));

  if (leaving) {
    /* Замість довгої форми — один рядок: сторінка коротшає, і телефон
       показав би її низ, тобто підвал. */
    return (
      <>
        <PageTop />
        <p className="checkout-leaving" role="status">{t('cart.sending')}</p>
      </>
    );
  }

  if (!lines.length) {
    /* Кошик порожній не завжди означає «нічого не купував».
       Найчастіше сюди повертаються кнопкою «назад» зі сторінки
       банку, не завершивши оплату: кошик уже очищено, замовлення
       створено — і без цієї підказки виходив глухий кут. */
    return (
      <div className="empty-state checkout-empty">
        {pending ? (
          <div className="checkout-empty__pending">
            <PayAgain order={pending} lang={lang} />
          </div>
        ) : null}

        <span className="checkout-empty__icon" aria-hidden="true">
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.7"
            strokeLinecap="round"
            strokeLinejoin="round"
            focusable="false"
          >
            <path d="M6 8h12l-1 13H7L6 8Z" />
            <path d="M9 10V6a3 3 0 0 1 6 0v4" />
          </svg>
        </span>
        <h1 className="checkout-empty__title">{t('cart.empty')}</h1>
        {emptied ? (
          <p className="checkout-empty__note" role="alert">{t('giftpay.emptied')}</p>
        ) : (
          <p className="checkout-empty__note">{t('cart.emptyNote')}</p>
        )}
        <Link
          className="btn btn--primary checkout-empty__action"
          href={(lang === 'en' ? '/en' : '') + '/#catalog'}
        >
          {t('cart.goCatalog')}
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            focusable="false"
          >
            <path d="M5 12h14M13 6l6 6-6 6" />
          </svg>
        </Link>
      </div>
    );
  }

  return (
    <div className="checkout">
      <h1 className="section-title">{t('cart.checkout')}</h1>

      {/* Порядок кроків тут не випадковий: спершу хто отримує,
          потім куди везти, і аж тоді — що саме й за скільки.
          Людина заповнює те, що знає напамʼять, і лише потім
          дивиться на суму, яка вже врахувала доставку. */}
      <form
        className="checkout-form"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (!agreed) void submit();
        }}
      >
        {/* Поки «Надсилаємо…», не міняється нічого: ні код, ні доставка. */}
        <fieldset className="checkout-lock" disabled={sending}>
        {authReady && !user && fb.auth() ? (
          <CheckoutGoogleAuth
            onUser={(u) => {
              setUser(u);
              if (u.displayName) setName((v) => v || u.displayName || '');
              if (u.email) setEmail((v) => v || u.email || '');
            }}
          />
        ) : null}

        <section className="cosec">
          <h2 className="cosec__head">
            <span className="cosec__num">1</span>
            {t('co.who')}
          </h2>
          <div className="cosec__body form-grid">
            <div className="field">
              <label htmlFor="coName">{t('cart.name')}</label>
              <input
                id="coName"
                ref={nameRef}
                className={bad?.field === 'name' ? 'is-invalid' : undefined}
                autoComplete="name"
                placeholder={t('cart.namePh')}
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </div>

            <div className="field">
              <label htmlFor="coPhone">{t('cart.phone')}</label>
              <input
                id="coPhone"
                ref={phoneRef}
                className={bad?.field === 'phone' ? 'is-invalid' : undefined}
                type="tel"
                autoComplete="tel"
                placeholder="+380..."
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
              />
            </div>

            {/* Залогіненому покупцеві пошту міняти не можна, і
                причин дві.

                Перша — правила бази: у замовленні від залогіненого
                вони приймають ЛИШЕ його власну пошту. Вписав чужу —
                і замовлення відхиляється мовчки, бо запис ковтає
                помилку. Досі це поле було відкрите, і пастка стояла
                заряджена.

                Друга — програма лояльності. Бали й рівень живуть на
                акаунті, а не на рядку в формі: інакше знижку можна
                було б узяти, вписавши чужу пошту. */}
            <div className="field">
              <label htmlFor="coEmail">{t('cart.email')}</label>
              <input
                id="coEmail"
                ref={emailRef}
                className={bad?.field === 'email' ? 'is-invalid' : undefined}
                type="email"
                required
                readOnly={!!user?.email}
                autoComplete="email"
                placeholder="you@example.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
              {user?.email ? (
                <p className="field__hint">{t('cart.emailLocked')}</p>
              ) : null}
            </div>
          </div>
        </section>

        <section className="cosec">
          <h2 className="cosec__head">
            <span className="cosec__num">2</span>
            {t('adr.where')}
          </h2>
          <div className="cosec__body form-grid">
            {/* Є збережені адреси — спершу список: обрати «на роботу»
                має бути один клік, а не перенабирання відділення */}
            {addrList.length ? (
              <div className="field addrpick">
                <div className="addrpick__list">
                  {addrList.map((a) => (
                    <button
                      type="button"
                      key={a.id}
                      className={'addrpick__item' + (a.id === pickedAddr ? ' is-on' : '')}
                      onClick={() => pickAddr(a.id)}
                    >
                      <b>{book.title(a)}</b>
                      <span>{addressLine(a)}</span>
                    </button>
                  ))}
                  <button
                    type="button"
                    className={'addrpick__item addrpick__item--new' + (pickedAddr ? '' : ' is-on')}
                    onClick={() => pickAddr('')}
                  >
                    <b>+ {t('adr.newHere')}</b>
                    <span>{t('adr.newHint')}</span>
                  </button>
                </div>
              </div>
            ) : null}

            {/* Обрану адресу не дублюємо полями — вона вже написана
                на картці. Форма розкривається кнопкою, якщо треба
                виправити відділення саме для цього замовлення. */}
            {addrList.length && pickedAddr && !addrOpen ? (
              <button type="button" className="addrpick__edit" onClick={() => setAddrOpen(true)}>
                {t('adr.editHere')}
              </button>
            ) : null}

            <div hidden={!!(addrList.length && pickedAddr && !addrOpen)}>
              <AddressFields
                v={addr}
                set={(patch) => {
                  setAddr((a) => ({ ...a, ...patch }));
                  changed('address', Object.keys(patch));
                }}
                invalid={bad && bad.field in EMPTY_FORM ? (bad.field as keyof AddressForm) : null}
              />
            </div>

            {/* Пропонуємо зберегти лише нову адресу: обрана вже в книзі */}
            {!pickedAddr ? (
              <label className="checkout-savepick">
                <input
                  type="checkbox"
                  checked={saveAddr}
                  onChange={(e) => setSaveAddr(e.target.checked)}
                />{' '}
                {t('adr.saveToProfile')}
              </label>
            ) : null}

            {/* Хто платить за доставку — питаємо лише там, де вибір
                справді є. За кордон платить відправник, тож там
                замість вибору стоїть пояснення. */}
            {shipCost && carrier === 'np' ? (
              <fieldset className="ship-pay">
                <legend>{t('dlv.who')}</legend>
                <label>
                  <input
                    type="radio"
                    name="ship-pay"
                    checked={payShip === 'branch'}
                    onChange={() => {
                      setPayShip('branch');
                      changed('sum');
                    }}
                  />{' '}
                  {t('dlv.branch')}
                </label>
                <label>
                  <input
                    type="radio"
                    name="ship-pay"
                    checked={payShip === 'order'}
                    onChange={() => {
                      setPayShip('order');
                      changed('sum');
                    }}
                  />{' '}
                  {t('dlv.order')}
                </label>
              </fieldset>
            ) : null}
            {shipCost && carrier === 'intl' ? (
              <p className="ship-pay__note">{t('dlv.intlNote')}</p>
            ) : null}
          </div>
        </section>

        <section className="cosec">
          <h2 className="cosec__head">
            <span className="cosec__num">3</span>
            {t('co.order')}
          </h2>
          <div className="cosec__body">
            <Hold on={sending}>
            <div className="checkout-summary">
              {summary.map((i) => (
                <div key={i.key}>
                  <span>
                    {i.name}
                    {i.size ? ` (${i.size})` : ''} × {i.qty}
                    {i.cat ? <em className="checkout-parts">{i.cat}</em> : null}
                    {i.parts.length ? <em className="checkout-parts">{i.parts.join(' · ')}</em> : null}
                  </span>
                  <span>{uah(i.sum, lang)}</span>
                </div>
              ))}

              {offTotal || ship ? (
                <div>
                  <span>{t('cart.subtotal')}</span>
                  <span>{uah(subtotal, lang)}</span>
                </div>
              ) : null}
              {money.promo ? (
                <div className="is-off">
                  <span>{t('cart.discount')} · {promo?.code}</span>
                  <span>−{uah(money.promo, lang)}</span>
                </div>
              ) : null}

              {/* Знижку за рівнем показуємо окремим рядком і з
                  перемикачем: покупець має бачити, що вона його,
                  і мати змогу відмовитись. Відмова не примха —
                  бали рахуються від сплаченого, тож біля порога
                  рівня вигідніше заплатити повну ціну. */}
              {member && percentOf(member.level) > 0 ? (
                <div className={'is-off loy-row' + (loyaltyOn ? '' : ' is-off-off')}>
                  <label className="loy-row__switch">
                    <input
                      type="checkbox"
                      checked={loyaltyOn}
                      onChange={(e) => {
                        setLoyaltyOn(e.target.checked);
                        changed('sum');
                      }}
                    />
                    <span>
                      {t('cart.loyalty')} · −{percentOf(member.level)}%
                    </span>
                  </label>
                  <span>{loyaltyOn ? '−' + uah(loyaltyOff, lang) : '—'}</span>
                </div>
              ) : null}

              {money.capped ? (
                <p className="loy-cap">{t('cart.loyaltyCap')}</p>
              ) : null}

              {/* Рядок доставки не зникає ніколи: поки міста немає —
                  підказує, що зробити; коли перевізник мовчить —
                  стоїть слово «орієнтовно». Порожнє місце тут гірше
                  за приблизне число. */}
              <div className="checkout-ship">
                <span>
                  {t('cart.delivery')}
                  {counting && shipCost ? (
                    <em className="checkout-parts">{t('dlv.updating')}</em>
                  ) : ship?.estimate ? (
                    <em className="checkout-parts">{t('dlv.about')}</em>
                  ) : null}
                  {shipCost && payShip === 'branch' ? (
                    <em className="checkout-parts">{t('dlv.atBranch')}</em>
                  ) : null}
                </span>
                <span>
                  {!ship || (counting && !shipCost) ? t('dlv.counting') : ship.free ? t('dlv.free') : ship.unknown
                    ? <em className="checkout-ship__hint">{carrier === 'intl' ? t('dlv.pickIntl') : t('dlv.pick')}</em>
                    : uah(ship.cost, lang)}
                </span>
              </div>

              {gift && split ? (
                <>
                  <div className="checkout-total">
                    <span>{t('cart.total')}</span>
                    <span>{uah(total, lang)}</span>
                  </div>
                  <div className="is-off">
                    <span>
                      {t('giftpay.row')} · <span className="checkout-code">{gift.code}</span>
                      {split.after ? (
                        <em className="checkout-parts">
                          {t('giftpay.after').replace('{sum}', uah(split.after, lang))}
                        </em>
                      ) : null}
                    </span>
                    <span>−{uah(split.off, lang)}</span>
                  </div>
                  <div className="sum" aria-live="polite">
                    <span>{t('giftpay.due')}</span>
                    <span>{uah(split.due, lang)}</span>
                  </div>
                </>
              ) : (
                <div className="sum">
                  <span>{t('cart.total')}</span>
                  <span>{uah(total, lang)}</span>
                </div>
              )}
            </div>

            {/* «До сплати 0» разом із доставкою у відділенні читається
                як обіцянка, якої ми не давали. */}
            {gift && shipCost && payShip === 'branch' ? (
              <p className="checkout-later">
                {t('giftpay.atBranch').replace('{sum}', '≈' + uah(shipCost, lang))}
              </p>
            ) : null}

            {/* Чекаємо на перевірку введеного коду — рядок не миготить. */}
            {!gift && (taking || !giftBusy) ? (
              <GiftOffer certs={offers} goods={goods} hint={offers.length ? '' : wallet.hint} busy={taking} lang={lang} member={!!user} onUse={takeOffer} />
            ) : null}

            <PromoField
              promo={promo}
              discount={discount}
              partial={partial}
              gift={gift && split ? { code: gift.code, left: gift.left, off: split.off, present: !present ? '' : present.toName ? t('giftpay.presentTo').replace('{name}', () => present.toName) : t('giftpay.present') } : null}
              taken={taken}
              message={promoMsg}
              code={typed}
              busy={promoBusy || giftBusy}
              onCode={(text) => {
                stopCheck.current?.();
                setTyped(text);
                changed('code');
              }}
              onApply={async () => {
                changed('code');
                // та сама відмова вдруге має зʼявитись наново, інакше її не озвучать
                flushSync(() => setPromoMsg(null));
                return (await applyTyped())?.why ?? null;
              }}
              onDropGift={() => {
                dropGift();
                setPromoMsg(null);
                changed('code');
                setHeard('offGift');
              }}
              onDropPromo={() => {
                setPromo(null);
                setDiscount(0);
                setPartial(false);
                setPromoMsg(null);
                promoSaveCode('');
                changed('code');
                setHeard('offPromo');
              }}
            />
            </Hold>
          </div>
        </section>

        <section className="cosec">
          <h2 className="cosec__head">
            <span className="cosec__num">4</span>
            {t('cart.confirmTitle')}
          </h2>
          <div className="cosec__body form-grid">
            {/* Дзвінок прибрано свідомо: його однаково беруть не всі,
                а менеджер пише в месенджер. Одна відповідь замість
                двох — і на одне рішення покупцеві менше.

                А хто взагалі не хоче, щоб його турбували, ставить
                галочку — і питання зникають разом із нею. */}
            <div className="field co-confirm">
              <label className="co-confirm__skip">
                <input
                  type="checkbox"
                  checked={confirm.method === 'none'}
                  onChange={(e) =>
                    setConfirm((v) => ({ ...v, method: e.target.checked ? 'none' : 'messenger' }))
                  }
                />
                <span>
                  {t('co.noContact')}
                  <em>{t('co.noContactHint')}</em>
                </span>
              </label>

              <div className="co-confirm__part" hidden={confirm.method === 'none'}>
                <span className="co-confirm__label">{t('cart.whichMessenger')}</span>
                <div className="ochips">
                  {MESSENGERS.map((m) => (
                    <label className={'ochip ochip--' + m.id} key={m.id}>
                      <input
                        type="radio"
                        name="co-messenger"
                        checked={confirm.messenger === m.id}
                        onChange={() => setConfirm((v) => ({ ...v, messenger: m.id }))}
                      />
                      <span>{m.title}</span>
                    </label>
                  ))}
                </div>
              </div>

              <div className="co-confirm__part" hidden={confirm.method === 'none'}>
                <span className="co-confirm__label">{t('cart.contactPhone')}</span>
                <div className="ochips">
                  <label className="ochip">
                    <input
                      type="radio"
                      name="co-phone-mode"
                      checked={confirm.phoneMode === 'main'}
                      onChange={() => setConfirm((v) => ({ ...v, phoneMode: 'main' }))}
                    />
                    <span>{t('cart.samePhone')}</span>
                  </label>
                  <label className="ochip">
                    <input
                      type="radio"
                      name="co-phone-mode"
                      checked={confirm.phoneMode === 'other'}
                      onChange={() => setConfirm((v) => ({ ...v, phoneMode: 'other' }))}
                    />
                    <span>{t('cart.otherPhone')}</span>
                  </label>
                </div>
                <input
                  type="tel"
                  inputMode="tel"
                  placeholder="+380..."
                  hidden={confirm.phoneMode !== 'other'}
                  value={confirm.altPhone}
                  onChange={(e) => setConfirm((v) => ({ ...v, altPhone: e.target.value }))}
                />
              </div>

              {/* Логін питаємо лише для Telegram: якщо номер прихований
                  налаштуваннями, без нього ми покупця не знайдемо */}
              <div
                className="co-confirm__part"
                hidden={confirm.method === 'none' || confirm.messenger !== 'telegram'}
              >
                <span className="co-confirm__label">{t('cart.tgLogin')}</span>
                <input
                  placeholder="@username"
                  autoComplete="off"
                  spellCheck={false}
                  value={tg}
                  onChange={(e) => setTg(e.target.value)}
                />
                <p className="co-confirm__hint">{t('cart.tgHint')}</p>
              </div>
            </div>

            <div className="field">
              <label htmlFor="coComment">{t('cart.comment')}</label>
              <textarea
                id="coComment"
                placeholder={t('cart.commentPh')}
                value={comment}
                onChange={(e) => setComment(e.target.value)}
              />
            </div>
          </div>
        </section>

        <p className="only-heard" role="status">
          {heard ? t('giftpay.' + heard).replace('{sum}', uah(toPay, lang)) : ''}
        </p>
        {bad && !(bad.sum && shipWait) ? (
          <p className="promo__hint is-err" role="alert">
            {badText}
          </p>
        ) : null}

        <div className="checkout-go">
          <button ref={orderRef} className="btn btn--primary btn--order" type="submit" disabled={!canSubmit || waiting}>
            {waiting ? t('dlv.wait') : giftBusy ? t('giftpay.checking') : sending ? t('cart.sending') : t(covered ? 'giftpay.confirm' : 'cart.submit')}
          </button>
          <p className="pinfo__order-note">
            <Hold on={sending}>
              {covered
                ? t('giftpay.covered')
                : confirm.method === 'none'
                  ? t('co.noContactHint')
                  : t('cart.submitNote')}
            </Hold>
          </p>
        </div>
        </fieldset>
      </form>
    </div>
  );
}
