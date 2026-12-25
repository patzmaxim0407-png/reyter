'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import PublishControl from './PublishControl';
import SettingsDialog from './SettingsDialog';
import OrderCard from './OrderCard';
import OrdersQueue, { placeOf } from './OrdersQueue';
import TtnCreate from './TtnCreate';
import ManualOrder from './ManualOrder';
import { ArchiveBar, BulkBar } from './OrderFilters';
import ClientsAdmin from './ClientsAdmin';
import { useStickyHeight } from './useSticky';
import Insights from './Insights';
import OrderRow from './OrderRow';
import { useAdminUser } from './AdminGate';
import { useAsk } from './AskProvider';
import { useToast } from '../Toasts';
import { copyText } from '@/lib/copy';
import { db } from '@/lib/firebase';
import { sendTtn } from '@/lib/notify';
import { EMPTY_DRAFT, watchDraft, type Draft } from '@/lib/admin/store';
import { ORDERS_LIMIT, watchOrders } from '@/lib/admin/live';
import {
  DEFAULT_FILTERS,
  PAGE_SIZE,
  applyStatus,
  queue,
  buildOrderMessage,
  bulkStatus,
  csvName,
  exportCSV,
  exportList,
  filteredOrders,
  logGift,
  matchesSearch,
  orderStats,
  periodOrders,
  printOrders,
  type AdminOrder,
  type GiftLogEntry,
  type OrderDialogs,
  type OrderFilters
} from '@/lib/admin/orders';
import { consumesStock, todayISO } from '@/lib/admin/stock';
import { KEY_WORKER, loadAdminSettings } from '@/lib/admin/settings';
import { orderDate, statusInfo } from '@/lib/admin/orders';
import { watchInventory } from '@/lib/admin/live';
import { deleteField, doc, getDocFromServer, runTransaction, setDoc, updateDoc } from 'firebase/firestore';
import { fmt } from '@/lib/catalog';
import { printSheet } from './printSheet';
import { trackDelete, trackUpdate } from '@/lib/track';
import {
  trackAll,
  knownParcel,
  remember,
  settled,
  deleteWaybill,
  shortLabel,
  statusFromTracker,
  alarm,
  parcelState,
  type Parcel
} from '@/lib/admin/np';
import { parcelWeight } from '@/lib/customs';
import {
  backQuestion,
  LOST_GIFT,
  applyPlan,
  askedSum,
  billOf,
  cancelRow,
  cancelSummary,
  certRoom,
  certSales,
  givenNums,
  mailPlan,
  mailRefusal,
  mergeRow,
  usesGift,
  type CertSale,
  buyVerified,
  bulkBuyQuestion,
  buyAsks,
  buyQuestion,
  buyView,
  buyWarning,
  giftAlarms,
  giftBadge,
  goneLock,
  forgetPlan,
  forgetRefusal,
  goneOf,
  noParcel,
  orderMoney,
  priceMoved,
  priceText,
  readyToConfirm,
  refundGiftText,
  refundSaidText,
  refundWarning,
  shutBuyText,
  trustedOrder,
  twinNums
} from '@/lib/admin/gifts';
import { giftNormalize, giftPayOf, isGiftBuy } from '@/lib/gift';
import { giftCheck, giftList, giftRow, giftSet, type GiftSpend } from '@/lib/gift-api';
import {
  payLabel,
  payStatus,
  payTone,
  type FoundPay,
  type GiftMap,
  type PaySum,
  type PayStatus,
  type RefundGift
} from '@/lib/pay';
import type { OrderStatus, Stock } from '@/lib/types';

const BUSY_MONEY = 'Попередня дія з грошима ще триває — зачекайте';

/** Екрани всередині вкладки «Замовлення». Окремим типом — щоб
 *  додати новий і забути про нього в одному з чотирьох місць
 *  стало неможливо. */
type View = 'queue' | 'archive' | 'insights' | 'clients';

/** Попередня дія з грошима ще йде: про це вже сказано тостом. */
const BUSY = { rows: [] as (FoundPay & { left: number })[], error: 'busy' };

/** Оплата одним рядком — щоб менеджер упізнав саме її. */
function payLine(x: { invoiceId: string; left: number; at: string; card: string }): string {
  const at = new Date(x.at);
  const when = x.at && !Number.isNaN(at.getTime())
    ? at.toLocaleString('uk-UA', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
    : '';
  return [fmt(x.left) + ' грн', when, x.card && 'картка ' + x.card, 'рахунок ' + x.invoiceId]
    .filter(Boolean)
    .join(' · ');
}

/* ============================================================
   Замовлення
   ------------------------------------------------------------
   Перехід статусу — найтонше місце всієї адмінки: він зачіпає
   залишки, публічне відстеження й сповіщення покупцю. Уся ця
   логіка живе в lib/admin/orders.ts, а склад вона бере з
   lib/admin/stock.ts сама. Звідси приходять лише каталог із
   залишками, час і діалоги — щоб її можна було прогнати без
   браузера.
   ============================================================ */

export default function OrdersAdmin() {
  const user = useAdminUser();
  const askDialog = useAsk();
  const toast = useToast();
  const [settingsOpen, setSettingsOpen] = useState(false);

  const [orders, setOrders] = useState<AdminOrder[]>([]);
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  const [inv, setInv] = useState<Stock>({});
  const [f, setF] = useState<OrderFilters>({ ...DEFAULT_FILTERS });
  const [selection, setSelection] = useState<Set<string>>(new Set());
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [error, setError] = useState('');
  /* Перехід із вкладки «Сертифікати»: /admin/orders?q=номер. */
  const [wanted, setWanted] = useState('');
  useEffect(() => {
    const q = new URLSearchParams(window.location.search).get('q')?.trim();
    if (!q) return;
    setF((v) => ({ ...v, search: q }));
    setScreen('archive');
    setWanted(q);
  }, []);
  useEffect(() => {
    if (!wanted) return;
    const hit = orders.find((o) => o.num === wanted);
    if (!hit) return;
    setOpen(hit._id);
    setWanted('');
  }, [wanted, orders]);

  /* undefined — форма закрита; null — нове замовлення;
     обʼєкт — редагуємо наявне. */
  const [manual, setManual] = useState<AdminOrder | null | undefined>(undefined);

  /* Висота пояса вкладок — щоб під ним міг прилипнути другий, зі
     своїми доборами. */
  const tabsBox = useStickyHeight<HTMLDivElement>('--tabs-h');

  useEffect(
    () =>
      watchOrders(
        (list) => setOrders(list as unknown as AdminOrder[]),
        (o) => toast('🛍 Нове замовлення №' + String(o.num ?? ''), 'success'),
        (e) => setError(e.text)
      ),
    [toast]
  );
  useEffect(() => watchDraft(setDraft), []);
  useEffect(() => watchInventory((v) => setInv(v as Stock)), []);

  const [settings, setSettings] = useState<Record<string, string>>({});
  useEffect(() => {
    /* Саме службові налаштування, а не публічні. Публічні читає
       браузер покупця, тож ключів і відділення відправлення в них
       немає й бути не може — а я спершу брав їх звідти, і тому
       ані спільний ключ, ані збережене відділення не доїжджали. */
    const d = db();
    if (!d) return;
    void loadAdminSettings(d).then((s) => setSettings((s || {}) as Record<string, string>));
  }, []);

  /* Поріг безкоштовної доставки бере адмінка звідти ж, звідки
     сайт: із налаштувань магазину.

     Доти його тут не було зовсім, і freeShipOf мовчки падав на
     запасне число з коду. Виглядало це так, наче замовлення
     памʼятає старий поріг: у налаштуваннях 1599, а картка пише
     «бракує 260» — тобто рахує від 1500. Насправді вона просто
     не знала нового числа. */
  const c = useMemo(
    () => ({
      products: draft.products,
      stock: inv,
      categories: draft.categories,
      freeFrom: Math.round(Number(settings.freeFrom) || 0) || undefined,
      /* Історія порога — щоб замовлення, оформлені до появи
         заморожування, показували правило свого дня, а не
         сьогоднішнє. */
      freeLog: (settings as unknown as { freeFromLog?: { at: string; value: number }[] })
        .freeFromLog
    }),
    [draft, inv, settings]
  );
  /* Що каже про сертифікати реєстр воркера. undefined — ще не
     питали, null — не відповів. Обидва означають «не знаємо», і
     жодне не означає «сертифіката немає». */
  const [book, setGifts] = useState<GiftMap | null | undefined>(undefined);
  /* Номер, під яким у базі два замовлення з грошима сертифіката:
     одне з них могли вписати чужі руки. */
  const twins = useMemo(() => twinNums(orders, book), [orders, book]);
  const gifts = useMemo(() => (book ? { ...book, shared: twins } : book), [book, twins]);
  const now = new Date();
  const scope = useMemo(
    () => periodOrders(orders, f, now).filter((o) => matchesSearch(o, f.search, gifts)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [orders, f, gifts]
  );
  const list = useMemo(
    () => filteredOrders(orders, f, now, gifts),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [orders, f, gifts]
  );
  const visible = list.slice(0, limit);
  /* Новий добір — знову з першої порції. Інакше, догорнувши до
     сотні й набравши потім пошук, менеджер отримував сотню
     знайденого замість двадцяти пʼяти, а звузивши до трьох —
     лишався з написом «показати ще» від попереднього добору. */
  useEffect(() => {
    setLimit(PAGE_SIZE);
  }, [f.search, f.status, f.period, f.from, f.to]);
  /* Статистика — за ПЕРІОДОМ, не за пошуком: інакше виручка
     й середній чек перераховувались би на кожен символ у полі,
     і зрозуміти, скільки заробили за місяць, було б неможливо. */
  const stats = useMemo(
    () => orderStats(periodOrders(orders, f, now), gifts),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [orders, f.period, f.from, f.to, gifts]
  );

  /* Вибір тримається за id, тож зниклі з фільтра позиції треба
     прибирати самим — інакше масова дія зачепила б те, чого
     адмін уже не бачить */
  useEffect(() => {
    setSelection((sel) => {
      const alive = new Set(list.map((o) => o._id));
      const next = new Set([...sel].filter((id) => alive.has(id)));
      return next.size === sel.size ? sel : next;
    });
  }, [list]);

  /* ---------- Де зараз посилки ----------
     Перевізник знає про них більше за нас: чи доїхала, чи лежить
     пʼятий день, чи вже повертається назад. Питаємо його самі —
     ключа для цього не треба.

     Опитуємо лише те, що в дорозі й має номер, і лише поки
     вкладка на очах: смикати чужий сервер, коли адмінку згорнули
     й пішли, — ні до чого. */
  const [parcels, setParcels] = useState<Map<string, Parcel>>(new Map());

  /* Який екран показувати. Памʼять на пристрої, не в базі: у двох
     менеджерів можуть бути різні звички, а перемикач має
     вимикатись будь-якої миті без викладки. */
  const [view, setScreen] = useState<View>('queue');
  /** Яке замовлення розкрите в архіві. */
  const [openId, setOpen] = useState('');
  /** Для якого замовлення зараз створюємо накладну. */
  const [ttnFor, setTtnFor] = useState<AdminOrder | null>(null);
  /** Налаштування воркера: там лежить ключ кабінету Нової Пошти. */
  /* Ключ адміністратора воркера живе лише в браузері — у базу він
     не потрапляє навмисно: з нього можна створювати накладні за
     чужі гроші. Беремо його звідти ж, звідки його кладе вікно
     налаштувань. */
  const [ownWorkerKey, setWorkerKey] = useState('');
  useEffect(() => {
    try {
      setWorkerKey((localStorage.getItem(KEY_WORKER) ?? '').trim());
    } catch {
      /* приватне вікно */
    }
  }, [settingsOpen]);

  /* Свого ключа може не бути зовсім — у менеджера, який щойно
     сів за адмінку. Тоді беремо спільний із налаштувань: інакше
     він не створить жодної накладної, доки хтось не продиктує
     йому рядок. */
  const workerKey = ownWorkerKey || String(settings.adminKey || '').trim();
  useEffect(() => {
    try {
      const v = localStorage.getItem('reyter:orders-view');
      /* Білий список, а не просто приведення типу: у сховищі
         може лежати що завгодно — зокрема назва екрана, якого
         вже немає. Забути дописати сюди новий екран означає, що
         вибір записується, але не читається. */
      if (v === 'archive' || v === 'queue' || v === 'insights' || v === 'clients') setScreen(v);
    } catch {
      /* приватне вікно — лишається типове */
    }
  }, []);
  const pickView = (v: View) => {
    setScreen(v);
    try {
      localStorage.setItem('reyter:orders-view', v);
    } catch {
      /* нічого не вдієш */
    }
  };
  /* Ключ мусить перелічувати рівно ті самі статуси, що й добір
     нижче. Доти в ньому не було ані «Підтверджено», ані
     «Підготовки»: щойно вписаний номер не зрушував запит до
     перевізника, і замовлення сиділо без трекера аж до
     наступного знімка бази з чужої причини.

     Тому й правило одне — asks — і для ключа, і для добору.
     Виконане, чию посилку давно забрали й записали в замовлення,
     більше не питаємо: усе вже збережено, а місце в запиті
     потрібніше тим, що їдуть. */
  const asks = (o: AdminOrder) =>
    (o.status === 'confirmed' ||
      o.status === 'packing' ||
      o.status === 'shipped' ||
      (o.status === 'done' && !settled(o.ttn, o.np))) &&
    !!String(o.ttn || '').trim();
  const inTransitKey = orders
    .filter(asks)
    .map((o) => o._id + ':' + (o.ttn || ''))
    .join('|');

  /* Чи дозволено перевізникові рухати статус самому. За
     замовчуванням так: інакше «Відправлено» висить тижнями на
     посилках, які давно забрали. Вимикач на пристрої — на
     випадок, коли менеджер хоче вести статуси лише руками. */
  const [autoStatus, setAuto] = useState(true);
  /* Ефект опитування підписується один раз і застигає на тому,
     що бачив у ту мить: знята галочка не діяла, а статуси
     підтягувались за старим списком — і трекер закривав удруге
     те, що менеджер щойно закрив руками. */
  const autoRef = useRef(autoStatus);
  autoRef.current = autoStatus;
  useEffect(() => {
    try {
      setAuto(localStorage.getItem('reyter:np-auto') !== 'off');
    } catch {
      /* приватне вікно — лишається типове */
    }
  }, []);
  const toggleAuto = (on: boolean) => {
    setAuto(on);
    try {
      localStorage.setItem('reyter:np-auto', on ? 'on' : 'off');
    } catch {
      /* нічого не вдієш */
    }
  };

  useEffect(() => {
    /* Питаємо і про відправлені, і про недавно закриті: в архіві
       менеджер теж хоче бачити, чим скінчилось, а не порожнє
       місце там, де в черзі був стан посилки. */
    const rank = (st?: string) => (st === 'shipped' || st === 'packing' ? -1 : 1);
    const inTransit = orders
      /* Підтверджені з накладною питаємо теж. Доти трекер їх не
         бачив — і рядок виглядав так, ніби накладної немає зовсім:
         ані номера, ані значка. А саме на цьому кроці її й
         створюють, і саме тоді корисно знати, що перевізник
         посилку ще не прийняв. */
      .filter(asks)
      /* Спершу ті, що їдуть: у жваві дні сотня найновіших — це
         переважно виконані, і саме ті посилки, заради яких усе
         це робиться, у запит не потрапляли. */
      /* «Підготовка» — нарівні з «Відправлено»: саме ці
         замовлення чекають на слово перевізника, щоб рушити
         далі самі. */
      .sort((a, b) => rank(a.status) - rank(b.status))
      .slice(0, 200)
      .map((o) => ({ ttn: o.ttn, phone: String(o.customer?.phone || '') }));
    if (!inTransit.length) return;

    let alive = true;
    const ask = () => {
      if (document.hidden) return;
      void trackAll(inTransit).then((m) => {
        if (!alive || !m.size) return;
        /* Домішуємо, а не заміщаємо: якщо одна пачка не доїхала,
           рядок «лежить пʼятий день» не має перетворюватись на
           «у дорозі» саме тоді, коли на нього треба реагувати. */
        setParcels((stale) => {
          const merged = new Map(stale);
          for (const [k, v] of m) merged.set(k, v);
          return merged;
        });
        /* Записуємо завжди, незалежно від вимикача автостатусів:
           памʼять про посилку статусу замовлення не міняє. */
        void saveRef.current(m);
        if (autoRef.current) void syncRef.current(m);
      });
    };
    ask();
    const t = setInterval(ask, 10 * 60 * 1000);
    document.addEventListener('visibilitychange', ask);
    return () => {
      alive = false;
      clearInterval(t);
      document.removeEventListener('visibilitychange', ask);
    };
    /* Перезапитуємо, коли міняється склад посилок у дорозі, а не
       на кожен рендер списку. */
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inTransitKey]);

  /* Що знаємо про кожну посилку: свіже слово перевізника, а де він
     накладну вже забув — збережене в замовленні. Черга, рядки й
     картки беруть стан звідси, а не з голої відповіді.

     Виконане, про яке перевізник уже не памʼятає, а ми не встигли
     записати (так сталося з найпершими, серпневими), лишається
     без значка: «Номера немає» червоним на давно забраній посилці
     — неправда, а не тривога. */
  const tracked = useMemo(() => {
    const out = new Map(parcels);
    for (const o of orders) {
      const ttn = String(o.ttn || '').replace(/\D/g, '');
      if (!ttn) continue;
      const p = knownParcel(ttn, parcels.get(ttn), o.np);
      if (p && !(o.status === 'done' && p.code === '3')) out.set(ttn, p);
      else out.delete(ttn);
    }
    return out;
  }, [orders, parcels]);

  /* ---------- Що з оплатою ----------
     Стан оплати в нас не зберігається ніде — щоразу питаємо
     банк. Тому й підробити його неможливо: у базі його просто
     немає. Питаємо лише про ті замовлення, де рахунок узагалі
     виставлявся, і лише поки вкладка на очах. */
  const [pays, setPays] = useState<Map<string, PayStatus>>(new Map());

  /* Рахунків у замовлення може бути кілька: перший — той, що
     покупець отримав на сайті, наступні виставляв менеджер. Новий
     гасить попередній, але вже оплачений лишається оплаченим, і
     менеджер має його бачити, а не порожнє місце. */
  const ownInvoices = useCallback(
    (o: AdminOrder) => [
      ...new Set([String(o.payInvoiceId || ''), ...(o.payAll ?? []).map(String)].filter(Boolean))
    ],
    []
  );

  /* Гроші за всіма замовленнями очима банку; наповнює обхід нижче. */
  const [money, setMoney] = useState<Record<string, PaySum>>({});

  /** Скільки замовлень стоїть під номером. */
  const perNum = useMemo(() => {
    const m = new Map<string, number>();
    for (const o of orders) m.set(String(o.num || ''), (m.get(String(o.num || '')) ?? 0) + 1);
    return m;
  }, [orders]);

  /* І рахунок, про який замовлення не знає: покупець вийшов із
     банку, натиснув «Оплатити» ще раз і заплатив за новим. Банк
     памʼятає його за номером замовлення. Де під номером стоять
     двоє, не гадаємо, чиї то гроші. */
  const invoicesOf = useCallback(
    (o: AdminOrder) => {
      const num = String(o.num || '');
      const bank = num && perNum.get(num) === 1 ? money[num]?.invoices ?? [] : [];
      return [...new Set([...ownInvoices(o), ...bank])];
    },
    [money, ownInvoices, perNum]
  );

  /* Про які рахунки взагалі питати банк.

     Доти сюди йшли всі замовлення, що приїхали з бази, — сто
     двадцять рахунків, і кожен опитувався окремим запитом через
     воркер. Насправді відповідь потрібна лише двом групам:

     — показаним на екрані: під ними малюється значок оплати;
     — усім новим: за ними вмикається автопідтвердження, і воно
       має спрацювати навіть тоді, коли замовлення лишилось на
       третій сторінці й на очі не потрапляє.

     Решта архіву не змінить свого стану від того, що ми його
     перепитаємо. */
  const payKey = (() => {
    const need = new Set<string>();
    /* Нові — першими. Межа знизу відсікає хвіст, і якщо менеджер
       догорнув список до п'ятисот, саме нові замовлення мають
       лишитись у вибірці: за ними стоїть дія, а не значок. */
    for (const o of orders) {
      if (o.status === 'new') invoicesOf(o).forEach((id) => need.add(id));
    }
    for (const o of visible) invoicesOf(o).forEach((id) => need.add(id));
    return [...need].slice(0, 120).join('|');
  })();

  const askPays = useCallback(
    async (only?: string[]) => {
      const url = String(settings.workerUrl || '');
      if (!url) return;
      const list = only && only.length ? only : payKey.split('|').filter(Boolean);
      /* По черзі, а не залпом: сотня одночасних запитів у банк —
         це найкоротший шлях до того, щоб він перестав відповідати
         саме тоді, коли треба. */
      for (const invoice of list) {
        const r = await payStatus(url, invoice);
        if (r.ok) setPays((was) => new Map(was).set(invoice, r));
      }
    },
    [payKey, settings.workerUrl]
  );
  const askRef = useRef(askPays);
  askRef.current = askPays;

  /* Свіжа мапа станів для обходу.

     Через ref, і це не дрібниця: ефект нижче живе весь час, а
     всередині нього tick бачив pays таким, яким той був на
     момент запуску ефекту, — тобто порожнім. Через це «ще не
     оплачені» щоразу дорівнювали ВСЬОМУ списку, і швидкий обхід
     раз на двадцять секунд ганяв у банк геть усі рахунки. Якщо
     обхід не встигав за двадцять секунд, наступний починався
     поверх нього. */
  const paysRef = useRef(pays);
  paysRef.current = pays;
  /* І запобіжник від накладання: доки один обхід іде, другий не
     починається. */
  const sweeping = useRef(false);

  useEffect(() => {
    if (!payKey) return;

    let alive = true;
    /* Рахунки, за якими грошей ще немає, перепитуємо часто: саме
       їх менеджер і тримає на очах, чекаючи на оплату. Оплачені й
       повернуті не міняються — їх досить питати зрідка.

       Доти стояло п'ять хвилин на всіх, і виглядало це так, наче
       статус не оновлюється взагалі. */
    const tick = async (all: boolean) => {
      if (!alive || document.hidden || sweeping.current) return;
      const list = payKey.split('|').filter(Boolean);
      const waiting = list.filter((id) => {
        const state = paysRef.current.get(id)?.state;
        return !state || state === 'created' || state === 'processing';
      });
      const ask = all ? list : waiting;
      if (!ask.length) return;
      sweeping.current = true;
      try {
        await askRef.current(ask);
      } finally {
        sweeping.current = false;
      }
    };

    /* Перший обхід — не «усі», а «невідомі»: waiting уже містить
       ті, про які ми нічого не знаємо. Інакше кожне натискання
       «Показати ще» перепитувало б і ті рахунки, стан яких у нас
       уже є. */
    void tick(false);
    const fast = setInterval(() => void tick(false), 20 * 1000);
    const slow = setInterval(() => void tick(true), 5 * 60 * 1000);
    const wake = () => void tick(true);
    document.addEventListener('visibilitychange', wake);
    return () => {
      alive = false;
      clearInterval(fast);
      clearInterval(slow);
      document.removeEventListener('visibilitychange', wake);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [payKey, settings.workerUrl]);

  /* Оплачене замовлення підтверджується саме: гроші в магазині —
     значить, домовленість відбулась, і чекати ще й кліку
     менеджера немає сенсу. Робимо це рівно один раз на
     замовлення: applyStatus списує товар зі складу, і повторний
     виклик списав би його вдруге. */
  const confirmedByPay = useRef<Set<string>>(new Set());
  /* Через ref, бо сам обробник оголошений нижче: ефект живе весь
     час, а функція перестворюється на кожен рендер. */
  const confirmPaid = useRef<(o: AdminOrder) => void | Promise<void>>(() => {});
  useEffect(() => {
    if (!autoRef.current) return;
    for (const o of orders) {
      const invoice = String(o.payInvoiceId || '');
      /* Із сертифікатом самого рахунку мало: чекаємо, поки
         списання підтвердить реєстр. Не відповів — чекаємо далі. */
      if (!readyToConfirm(o, gifts, pays.get(invoice)?.state, twins, sumOf(o))) continue;
      if (confirmedByPay.current.has(o._id)) continue;
      confirmedByPay.current.add(o._id);
      void confirmPaid.current(o);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pays, orders, gifts, money]);

  /* Показуємо найважливіший зі станів: якщо хоч за одним
     рахунком гроші пройшли — замовлення оплачене, хоч би скільки
     невдалих спроб було до того. */
  const RANK: Record<string, number> = {
    success: 5, hold: 4, processing: 3, reversed: 2, created: 1, failure: 0, expired: 0
  };
  /** Котру з кількох оплат має на увазі менеджер. Одна — не питаємо. */
  const pickPay = useCallback(
    async <T extends { invoiceId: string; left: number; at: string; card: string }>(
      o: AdminOrder,
      rows: T[],
      title: string
    ): Promise<T | undefined> => {
      if (rows.length < 2) return rows[0];
      const r = await askDialog({
        title,
        text: 'За замовленням №' + (o.num || '') + ' кілька оплат:\n' + rows.map(payLine).join('\n') + '\n\nВиберіть, про яку йдеться.',
        okText: 'Далі',
        select: {
          label: 'Оплата',
          options: rows.map((x) => ({ id: x.invoiceId, title: payLine(x) }))
        }
      });
      const id = r && typeof r === 'object' ? r.reason : '';
      return rows.find((x) => x.invoiceId === id);
    },
    [askDialog]
  );

  /** Оплати, про які ми вже спитали банк за номером рахунку. */
  const knownPays = useRef<(o: AdminOrder) => (FoundPay & { left: number })[]>(() => []);
  knownPays.current = (o: AdminOrder) =>
    invoicesOf(o).flatMap((id) => {
      const p = pays.get(id);
      return p?.state === 'success'
        ? [{ invoiceId: id, status: p.state, amount: p.amount, refunded: 0, left: p.amount, at: p.at, card: '' }]
        : [];
    });

  /* Чек стосується ТОГО рахунку, за яким пройшли гроші, а не
     останнього виставленого. */
  const paidInvoice = useCallback(
    async (o: AdminOrder) => {
      const rows = knownPays.current(o);
      if (!rows.length) return String(o.payInvoiceId || '');
      return (await pickPay(o, rows, 'Чек за якою оплатою?'))?.invoiceId ?? null;
    },
    [pickPay]
  );

  /* Один замок на все, що рухає гроші: друге натискання для банку й
     для реєстру — ще одне справжнє повернення. Сторож у ref, бо стан
     до другого натискання може не встигнути дійти до кнопки. Вікно
     питання під замком не тримаємо: лише запити. */
  const moneyLock = useRef(false);
  const [moneyBusy, setMoneyBusy] = useState(false);
  const withMoneyLock = useCallback(
    async <T,>(idle: T, run: () => Promise<T>): Promise<T> => {
      if (moneyLock.current) {
        toast(BUSY_MONEY);
        return idle;
      }
      moneyLock.current = true;
      setMoneyBusy(true);
      try {
        return await run();
      } finally {
        moneyLock.current = false;
        setMoneyBusy(false);
      }
    },
    [toast]
  );

  /* Виписка банку відстає на хвилини. Памʼятаємо, що вже повертали
     звідси, — інакше друге питання показало б стару суму. */
  const refundedNow = useRef(new Map<string, { sum: number; at: number }>());
  const justRefunded = (num: string) => {
    const x = refundedNow.current.get(num);
    return x && Date.now() - x.at < 15 * 60_000
      ? '\n\nУВАГА: за цим замовленням щойно вже повертали ' + fmt(x.sum) + ' грн. Це ще одне повернення?'
      : '';
  };

  /** Саме повернення — під замком, від запиту до відповіді. */
  const sendRefund = useCallback(
    (input: { invoiceId: string; orderNum: string; amount?: number }, sum: number) =>
      withMoneyLock(null, async () => {
        const { payRefund } = await import('@/lib/pay');
        const r = await payRefund(String(settings.workerUrl || ''), workerKey, input);
        if (r.ok || r.lost || r.gift?.state === 'blocked') {
          refundedNow.current.set(input.orderNum, { sum, at: Date.now() });
        }
        void lookMoney.current();
        return r;
      }),
    [settings.workerUrl, withMoneyLock, workerKey]
  );

  /** З яких рахунків ще є що повернути. Питаємо банк за номером
   *  замовлення: рахунок, записаний у ньому, міг давно згаснути, і
   *  на повернення за ним банк відповідає «wrong cancel amount». */
  const refundRows = useCallback(
    async (o: AdminOrder) => {
      const { payFind, refundable } = await import('@/lib/pay');
      const seen = await payFind(String(settings.workerUrl || ''), workerKey, o.num || '');
      if (seen.ok && seen.found.some((x) => x.status === 'success')) {
        const foreign = new Set(
          twins.has(String(o.num || ''))
            ? []
            : orders.filter((x) => x._id !== o._id && x.num === o.num).flatMap(ownInvoices)
        );
        const rows = refundable(seen.found, foreign);
        return {
          rows,
          error: rows.length ? '' : 'За цим замовленням повертати нічого: усе вже повернуто'
        };
      }
      /* Виписка недоступна або оплата старша за неї — лишається те,
         що банк сказав про самі рахунки. */
      const rows = knownPays.current(o);
      return {
        rows,
        error: rows.length ? '' : seen.error || 'Банк не знає оплат за замовленням №' + (o.num || '')
      };
    },
    [orders, ownInvoices, settings.workerUrl, twins, workerKey]
  );

  /** Чим скінчилось повернення. Коли воно зачепило сертифікат або
   *  відповідь загубилась — вікном: тост гасне раніше, ніж його дочитають. */
  const refundSaid = useCallback(
    async (r: { ok: boolean; error: string; lost: boolean; gift?: RefundGift } | null, done: string) => {
      if (!r) return;
      const said = refundSaidText(r, done);
      const gift = refundGiftText(r.gift);
      if (!gift && !r.lost) return toast(said, r.ok ? 'success' : 'plain');
      await askDialog({
        title: r.ok ? 'Кошти повертаються' : 'Повернення не підтверджено',
        text: [said, gift].filter(Boolean).join('\n\n'),
        okText: 'Зрозуміло',
        notice: true
      });
    },
    [askDialog, toast]
  );

  const payOf = useCallback(
    (o: AdminOrder) => {
      const known = invoicesOf(o)
        .map((id) => pays.get(id))
        .filter(Boolean) as PayStatus[];
      if (!known.length) return undefined;
      return known.slice().sort((a, b) => (RANK[b.state] ?? 0) - (RANK[a.state] ?? 0))[0];
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pays, invoicesOf]
  );

  /** Гроші карткою. Виписка відстає на хвилини, і для замовлення із
   *  сертифікатом беремо поки що слова самого рахунку: від них
   *  залежить, чи воно вже просто оплачене. */
  function moneyOf(o: AdminOrder): PaySum | undefined {
    const m = o.num ? money[o.num] : undefined;
    if (m || !giftPayOf(o)) return m;
    const p = payOf(o);
    return p?.state === 'success' ? { paid: p.amount, refunded: 0, count: 1, invoices: [] } : undefined;
  }

  /* Виставити рахунок і надіслати листом. Ціни бере воркер із
     каталогу — менеджер не може виставити «на око». */
  const sendPayLink = useCallback(
    async (o: AdminOrder) => {
      const url = String(settings.workerUrl || '');
      const who = (trustedOrder(o, giftsRef.current).customer ?? {}) as Record<string, unknown>;
      const to = String(who.email || o.email || '');
      if (!to) return toast('У замовленні немає пошти — нема куди надсилати');
      const buying = isGiftBuy(o);
      const gone = goneOf(o, giftsRef.current);
      if (gone) return toast('Замовлення замінено на №' + gone + ' — посилання на оплату за ним не надсилаємо');
      if (buying && buyView(o, giftsRef.current)?.state === 'blocked') return toast(shutBuyText(o, giftsRef.current));
      const m = orderMoney(o, giftsRef.current);
      if (m.state === 'alien') {
        return toast('Спершу зʼясуйте, хто платив сертифікатом: телефон у замовленні інший');
      }
      /* Повернуте менеджером знову не списуємо: це рішення вже
         ухвалили. Відпущена бронь — інша річ: покупець просто не
         встиг доплатити, і платити сертифікатом він не передумав. */
      let code = buying || (m.state === 'back' && m.returned) ? '' : m.code;
      const yes = await askDialog({
        title: 'Надіслати посилання на оплату?',
        text:
          'Покупець отримає лист із кнопкою «Оплатити». Рахунок дійсний 30 хвилин.' +
          (m.confirmed
            ? '\n\nІз сертифіката вже списано ' + fmt(m.confirmed) + ' грн — рахунок буде на ' + fmt(m.due) + ' грн.'
            : code
              ? '\n\nЧастину суми закриє сертифікат ' + code + ' — картка доплачує решту.'
              : '') +
          // узяти доплату за товар, який, може, й не відправлять, — вирішує людина
          giftAlarms(o, giftsRef.current).filter((a) => a.shut).map((a) => '\n\nУВАГА: ' + a.text).join(''),
        okText: 'Надіслати'
      });
      if (yes !== true) return;

      const { payLink } = await import('@/lib/pay');
      const previous = String(o.payInvoiceId || '');
      const bill = (gift: string) => payLink(url, workerKey, {
        previousInvoiceId: previous,
        orderNum: o.num || '',
        /* За сертифікат ціну знає реєстр — йому досить номера. */
        items: buying
          ? []
          : (o.items ?? []).map((i) => ({ id: i.id, size: i.size ?? '', qty: Number(i.qty) || 1 })),
        promo: buying ? '' : o.promoCode || '',
        /* Знижка вже записана в замовленні — рахунок має бути на ту
           саму суму, навіть якщо код відтоді закінчився. */
        discount: o.discount,
        subtotal: o.subtotal,
        shipping: buying ? 0 : Number(o.shipping) || 0,
        /* Повна сума потрібна там, де вже щось списано: до замовлення
           могли додати річ, і різницю має взяти рахунок. */
        ...(gift ? { gift, total: billOf(o).total } : {}),
        email: to,
        phone: String(who.phone || ''),
        name: String(who.name || ''),
        lang: (o.lang === 'en' ? 'en' : 'uk') as 'uk' | 'en'
      });
      let r = await bill(code);
      /* Сертифікат порожній чи закритий — це не глухий кут: решту
         покупець може заплатити карткою. Але вирішує менеджер. */
      if (!r.ok && r.giftError && !m.confirmed && ['empty', 'blocked', 'missing', 'shape'].includes(r.reason || '')) {
        const full = await askDialog({
          title: 'Рахунок без сертифіката?',
          text:
            'Виставити повну суму без сертифіката? ' +
            (r.reason === 'empty'
              ? 'На сертифікаті ' + code + ' вільних грошей немає.'
              : r.reason === 'blocked'
                ? 'Сертифікат ' + code + ' заблоковано.'
                : 'Сертифіката ' + code + ' реєстр не знає.') +
            '\n\nПокупець заплатить карткою ' + fmt(Number(o.total) || 0) + ' грн, а сертифікат із замовлення приберемо.',
          okText: 'Виставити ' + fmt(Number(o.total) || 0) + ' грн'
        });
        if (full !== true) return;
        r = await bill('');
        if (r.ok) {
          await dropGift(o);
          code = '';
        }
      }
      if (!r.ok) {
        /* Найважливіший випадок: за замовлення вже платили.
           Нового рахунку немає й не буде — інакше з людини
           візьмуть удруге. */
        // «Напишіть нам» — слова для покупця, а читає їх власник
        const shut = buying && r.reason === 'blocked';
        toast(shut ? shutBuyText(o, giftsRef.current) : r.error || 'Рахунок не виставлено');
        if (r.paidAlready) void askPays([previous]);
        return;
      }
      void lookMoney.current();
      /* Скільки списано — вирішує воркер. Число в замовленні має
         збігатись із його, інакше картка кричатиме на справне. */
      const base = db();
      if (base && r.gift?.off) {
        await updateDoc(doc(base, 'orders', o._id), {
          'customer.gift': { code: r.gift.code || code, off: r.gift.off }
        });
      }
      if (r.paid) {
        toast('Сертифікат закрив усю суму — платити карткою нічого', 'success');
        return;
      }
      /* Сертифікат закриває все, але гроші лише відкладено. Замовлення
         вже в базі — чекати нема чого. */
      if (r.covered) {
        await giftTake(o);
        return;
      }
      if (code && !r.gift) {
        toast(
          'Увага: рахунок виставлено на повну суму, без сертифіката. Воркер старий — ' +
            'викладіть його командою npx wrangler deploy із теки worker'
        );
      }

      /* Номер нового рахунку кладемо в замовлення, а старий — у
         історію: він уже погашений, але якщо за ним усе-таки
         пройшли гроші, менеджер має це бачити, а не порожнє
         місце. */
      const d = db();
      if (d) {
        await updateDoc(doc(d, 'orders', o._id), {
          payInvoiceId: r.invoiceId,
          payAll: [...new Set([...(o.payAll ?? []), previous].filter(Boolean))]
        });
      }
      void askPays([r.invoiceId, previous].filter(Boolean));
      toast(
        r.mailed
          ? 'Посилання на оплату надіслано на ' + to
          : 'Рахунок виставлено, але лист не пішов: ' + (r.mailError || 'невідомо чому'),
        r.mailed ? 'success' : 'plain'
      );
    },
    [askDialog, askPays, settings.workerUrl, toast, workerKey]
  );

  /* Дії із сертифікатом читають найсвіжішу відповідь реєстру, а
     не ту, що була в мить, коли намалювали кнопку. */
  const giftsRef = useRef(gifts);
  giftsRef.current = gifts;
  const lookMoney = useRef<() => void | Promise<void>>(() => {});
  /** Подарунки, що вже в отримувача, а реєстр цього ще не знає. */
  const givenNow = useRef<string[]>([]);
  givenNow.current = useMemo(() => givenNums(orders, gifts, tracked), [orders, gifts, tracked]);

  /* Чек. Відкриваємо в сусідній вкладці: менеджер або друкує, або
     пересилає покупцеві — і те, і те з готового PDF робиться
     звичними кнопками браузера. */
  const showReceipt = useCallback(
    async (o: AdminOrder) => {
      const invoice = await paidInvoice(o);
      if (invoice === null) return;
      if (!invoice) return toast('За цим замовленням оплати немає');
      const { payReceipt, pdfUrl } = await import('@/lib/pay');
      const r = await payReceipt(String(settings.workerUrl || ''), workerKey, invoice);
      if (!r.ok) return toast(r.error || 'Чек не отримано');

      const file = r.fiscal[0]?.file || r.receipt;
      if (file) window.open(pdfUrl(file), '_blank', 'noopener');
      else if (r.fiscal[0]?.taxUrl) window.open(r.fiscal[0].taxUrl, '_blank', 'noopener');
    },
    [paidInvoice, settings.workerUrl, toast, workerKey]
  );

  /* Гроші за всіма замовленнями — одним запитом на весь магазин.
     Питати виписку окремо на кожне замовлення означало б десятки
     звернень у банк на кожне оновлення списку.

     Звідси ж видно й часткові повернення, і подвійні списання:
     все, що потрібно знати про гроші, лежить в одній відповіді. */
  useEffect(() => {
    const url = String(settings.workerUrl || '');
    if (!url || !workerKey) return;
    let alive = true;
    const look = async () => {
      if (document.hidden) return;
      const { payMap } = await import('@/lib/pay');
      const r = await payMap(url, workerKey, givenNow.current);
      if (!alive) return;
      if (r.ok) setMoney(r.map);
      /* Виписка банку могла не прийти, а реєстр — відповісти: він живе
         окремо. Мовчить і він — старе лишаємо, але так і позначаємо. */
      if (r.ok || r.gifts) setGifts(r.gifts && { ...r.gifts, at: Date.now() });
      else setGifts((g) => (g ? { ...g, stale: true } : null));
    };
    lookMoney.current = look;
    void look();
    const t = setInterval(() => void look(), 30 * 1000);
    const wake = () => void look();
    document.addEventListener('visibilitychange', wake);
    return () => {
      alive = false;
      clearInterval(t);
      document.removeEventListener('visibilitychange', wake);
    };
  }, [settings.workerUrl, workerKey]);

  /* Вручили — кажемо реєстрові одразу, а не з наступним обходом:
     людина відкриває кабінет, щойно прочитала листа. Ключ той самий
     (воркер не записав) — вдруге звідси не питаємо, скаже обхід. */
  const givenKey = givenNow.current.join();
  useEffect(() => {
    if (givenKey) void lookMoney.current();
  }, [givenKey]);

  const sumOf = useCallback((o: AdminOrder) => (o.num ? money[o.num] : undefined), [money]);

  /** Реєстр про це замовлення — просто зараз. Мапа на екрані буває
   *  стара на пів хвилини, а скасовують у цю мить. null — мовчить. */
  const askGift = useCallback(
    async (o: AdminOrder): Promise<GiftMap | null> => {
      const num = String(o.num || '');
      const row = await giftRow(String(settings.workerUrl || ''), workerKey, num);
      if (!row) return null;
      setGifts((g) => (g ? mergeRow(g, num, row) : g));
      // відповідь свіжа, хоч би якою старою була решта мапи
      return { ...mergeRow(giftsRef.current, num, row), at: undefined, stale: false };
    },
    [settings.workerUrl, workerKey]
  );

  /** Скільки грошей магазин справді тримає за це замовлення. */
  const netPaid = useCallback(
    (o: AdminOrder) => {
      const m = sumOf(o);
      return m ? Math.max(0, m.paid - m.refunded) : 0;
    },
    [sumOf]
  );

  /* Продані сертифікати — для аналітики. Питаємо повний список, а не
     мапу замовлень: у ній лише останні місяці, і «Весь час» розійшовся
     б із вкладкою «Сертифікати». undefined — ще питаємо, null —
     реєстр не відповів. */
  const [sales, setSales] = useState<CertSale[] | null>();
  useEffect(() => {
    const url = String(settings.workerUrl || '');
    if (view !== 'insights' || !url || !workerKey) return;
    let alive = true;
    void giftList(url, workerKey).then((r) => {
      if (alive) setSales((was) => (r.ok ? certSales(r.certs) : was ?? null));
    });
    return () => {
      alive = false;
    };
  }, [settings.workerUrl, view, workerKey]);

  const doubleOf = useCallback(
    (o: AdminOrder) => {
      const m = sumOf(o);
      return m && m.count > 1 ? m.count : 0;
    },
    [sumOf]
  );

  /* Повернути зайвий платіж. Повертаємо останній і повністю:
     перший лишається оплатою замовлення. */
  const refundDouble = useCallback(
    async (o: AdminOrder) => {
      const { rows, error } = await withMoneyLock(BUSY, () => refundRows(o));
      if (error) return error === BUSY.error ? undefined : toast(error);
      if (rows.length < 2) {
        void lookMoney.current();
        return toast('Зайвої оплати вже немає');
      }
      const extra = rows[0];
      const yes = await askDialog({
        title: 'Повернути зайвий платіж?',
        text:
          'За замовленням №' + (o.num || '') + ' пройшло ' + rows.length + ' оплати. ' +
          'Повернемо останню: ' + payLine(extra) + '.' +
          '\n\nЛишиться: ' + rows.slice(1).map(payLine).join('\n') +
          justRefunded(String(o.num || '')),
        okText: 'Повернути'
      });
      if (yes !== true) return;
      const r = await sendRefund({ invoiceId: extra.invoiceId, orderNum: o.num || '' }, extra.left);
      await refundSaid(r, 'Зайвий платіж повертається');
    },
    [askDialog, refundRows, refundSaid, sendRefund, toast, withMoneyLock]
  );

  /* Замовлення здешевшало після оплати — знижка, прибраний товар,
     виправлена ціна. Різниця має повернутись покупцеві, і не
     «колись руками», а кнопкою поруч із самою різницею. */
  const refundExtra = useCallback(
    async (o: AdminOrder) => {
      const m = orderMoney(o, giftsRef.current, sumOf(o));
      const paid = netPaid(o);
      const due = m.due;
      const back = m.extra;
      if (back <= 0) return;

      const { rows, error } = await withMoneyLock(BUSY, () => refundRows(o));
      if (error) return error === BUSY.error ? undefined : toast(error);
      const fits = rows.filter((x) => x.left >= back);
      if (!fits.length) {
        return toast(
          'Жодна з оплат не вміщає ' + fmt(back) + ' грн — поверніть частинами кнопкою «Повернути кошти»'
        );
      }
      const row = await pickPay(o, fits, 'З якої оплати повернути різницю?');
      if (!row) return;

      const yes = await askDialog({
        title: 'Повернути різницю?',
        text:
          'Оплачено ' + fmt(paid) + ' грн, до сплати ' + fmt(due) + ' грн. ' +
          'Покупцеві повернеться ' + fmt(back) + ' грн.' +
          (rows.length > 1 ? '\n\nЗ оплати: ' + payLine(row) + '.' : '') +
          justRefunded(String(o.num || '')),
        okText: 'Повернути ' + fmt(back) + ' грн'
      });
      if (yes !== true) return;

      const r = await sendRefund({ invoiceId: row.invoiceId, orderNum: o.num || '', amount: back }, back);
      await refundSaid(r, 'Різниця повертається покупцеві');
    },
    [askDialog, netPaid, pickPay, refundRows, refundSaid, sendRefund, sumOf, toast, withMoneyLock]
  );

  /* Чек покупцеві листом. Той самий документ, що менеджер бачить
     у себе, — але без пересилання файла з власної пошти. */
  const mailReceipt = useCallback(
    async (o: AdminOrder) => {
      const who = (trustedOrder(o, giftsRef.current).customer ?? {}) as Record<string, unknown>;
      const to = String(who.email || o.email || '');
      // закритий сертифікат чека за картку не стосується
      if (giftAlarms(o, giftsRef.current, twins).some((a) => !a.shut)) {
        return toast('Спершу зʼясуйте, чиє це замовлення: чек пішов би на пошту з нього');
      }
      const invoice = await paidInvoice(o);
      if (invoice === null) return;
      if (!invoice) return toast('За цим замовленням оплати немає');
      if (!to) return toast('У замовленні немає пошти — нема куди надсилати');
      const { payReceiptSend } = await import('@/lib/pay');
      const r = await payReceiptSend(String(settings.workerUrl || ''), workerKey, {
        invoiceId: invoice,
        email: to,
        orderNum: o.num || '',
        name: String(who.name || ''),
        lang: (o.lang === 'en' ? 'en' : 'uk') as 'uk' | 'en'
      });
      toast(r.ok ? 'Чек надіслано на ' + to : 'Не вдалося: ' + r.error, r.ok ? 'success' : 'plain');
    },
    [paidInvoice, settings.workerUrl, toast, twins, workerKey]
  );

  /* Пошук загубленої оплати. Буває, що покупець платив за старим
     посиланням, а в замовленні лежить уже інший рахунок — тоді
     гроші є, а адмінка про них не знає. Банк памʼятає всі платежі
     за номером замовлення, тож знайти їх можна завжди. */
  const findPayment = useCallback(
    async (o: AdminOrder) => {
      const { payFind } = await import('@/lib/pay');
      const r = await payFind(String(settings.workerUrl || ''), workerKey, o.num || '');
      if (!r.ok) return toast(r.error || 'Не вдалося спитати банк');
      const paid = r.found.filter((x) => x.status === 'success');
      if (!paid.length) return toast('Банк не знає оплат за замовленням №' + (o.num || ''));

      const known = new Set(invoicesOf(o));
      const fresh = paid.filter((x) => !known.has(x.invoiceId));
      if (!fresh.length) return toast('Усі оплати цього замовлення вже враховані');

      const yes = await askDialog({
        title: 'Знайдено оплату',
        text:
          fresh.map((x) => fmt(x.amount) + ' грн · картка ' + x.card + ' · ' + x.at).join('\n') +
          '\n\nПривʼязати до замовлення №' + (o.num || '') + '?',
        okText: 'Привʼязати'
      });
      if (yes !== true) return;

      const d = db();
      if (d) {
        await updateDoc(doc(d, 'orders', o._id), {
          payAll: [...new Set([...invoicesOf(o), ...fresh.map((x) => x.invoiceId)])]
        });
      }
      void askPays(fresh.map((x) => x.invoiceId));
      toast('Оплату привʼязано', 'success');
    },
    [askDialog, askPays, invoicesOf, settings.workerUrl, toast, workerKey]
  );

  /* Повернення коштів. Двічі питаємо: гроші йдуть назад одразу,
     і скасувати це вже не можна. */
  const refund = useCallback(
    async (o: AdminOrder) => {
      /* І рахунок, і скільки з нього ще можна повернути, питаємо в
         банку, а не вгадуємо: частину могли віддати раніше. */
      const { rows, error } = await withMoneyLock(BUSY, () => refundRows(o));
      if (error) return error === BUSY.error ? undefined : toast(error);
      const row = await pickPay(o, rows, 'Яку оплату повертаємо?');
      if (!row) return;
      const left = row.left;
      // «не відправляйте» тут ні до чого: гроші саме віддають
      const alarms = giftAlarms(o, giftsRef.current, twins).filter((a) => !a.shut);

      const answer = await askDialog({
        title: 'Повернути кошти?',
        text:
          'Покупцеві повернеться ' + fmt(left) + ' грн за замовленням №' + (o.num || '') +
          (row.refunded ? ' (раніше вже повернуто ' + fmt(row.refunded) + ' грн)' : '') +
          (rows.length > 1 || row.invoiceId !== o.payInvoiceId ? '. Оплата: ' + payLine(row) : '') +
          '. Щоб повернути частину — впишіть суму; порожнє поле означає повне повернення.' +
          /* Гроші за сертифікат, яким уже розрахувались, повернути
             вдруге легко: товар поїхав за іншим замовленням, і
             звідси його не видно. */
          (isGiftBuy(o)
            ? '\n\n' + refundWarning(buyView(o, giftsRef.current))
            : '') +
          justRefunded(String(o.num || '')) +
          alarms.map((a) => '\n\nУВАГА: ' + a.text).join(''),
        okText: 'Повернути',
        input: '',
        label: 'Сума повернення, грн',
        placeholder: String(left)
      });
      if (typeof answer !== 'string') return;
      /* Порожнє — повернути все. А от «300,5», «-5» чи зайва літера —
         це описка, і читати її як «усе» не можна. */
      const part = answer.trim() ? askedSum(answer, Math.floor(left)) : 0;
      if (answer.trim() && !part) return toast('Впишіть цілу суму від 1 до ' + fmt(Math.floor(left)) + ' грн');

      const r = await sendRefund(
        { invoiceId: row.invoiceId, orderNum: o.num || '', amount: part },
        part || left
      );
      // стан міняється тієї ж миті — питаємо банк одразу, не чекаючи черги
      if (r?.ok) void askPays([row.invoiceId]);
      await refundSaid(r, 'Кошти повертаються — банк опрацює за кілька хвилин');
    },
    [askDialog, askPays, pickPay, refundRows, refundSaid, sendRefund, toast, twins, withMoneyLock]
  );

  /* ---------- Сертифікат ---------- */

  /** Свіже списання — на екран одразу, не чекаючи наступного обходу. */
  const showSpend = useCallback((num: string, x: GiftSpend | undefined, code: string) => {
    if (x) {
      setGifts((g) =>
        g
          ? {
              ...g,
              spends: {
                ...g.spends,
                [num]: {
                  code: g.spends[num]?.code || code,
                  off: x.amount,
                  returned: x.returned,
                  due: x.due,
                  state: x.state,
                  tail: g.spends[num]?.tail ?? '',
                  ...(x.gone ? { gone: x.gone } : {}),
                  ...(x.shut ? { shut: x.shut } : {})
                }
              }
            }
          : g
      );
    }
    void lookMoney.current();
  }, []);

  /** Журнал — у сам документ: номер часом має ще й сусід. */
  const note = useCallback(
    async (o: AdminOrder, op: GiftLogEntry['op'], amount: number) => {
      const d = db();
      if (d) await logGift(d, String(o.num || ''), { op, amount, by: user.email ?? '' }, o._id);
    },
    [user.email]
  );

  /** Замовлення змінили після списання — кажемо реєстрові нову суму:
   *  доплату в кабінеті беруть за ним, а кошикові покупця не вірять. */
  const giftPrice = useCallback(
    (o: AdminOrder, byHand = false): Promise<void> => withMoneyLock<void>(undefined, async () => {
      const num = String(o.num || '');
      const m = orderMoney(o, giftsRef.current);
      if (m.state === 'alien' || twins.has(num)) {
        return toast('Доплату в реєстрі не змінено: спершу зʼясуйте, чиє списання під №' + num);
      }
      const r = await giftSet(String(settings.workerUrl || ''), workerKey, { op: 'price', orderNum: num, ...billOf(o) });
      if (r.ok && r.spend) showSpend(num, r.spend, m.code);
      else void lookMoney.current();
      // рахунок на стару суму воркер погасив
      if (r.changed && o.payInvoiceId) void askPays([String(o.payInvoiceId)]);
      const text = priceText(r, o, byHand);
      if (text) toast(text, r.ok ? 'success' : 'plain');
    }),
    [askPays, settings.workerUrl, showSpend, toast, twins, withMoneyLock, workerKey]
  );

  /** У чиєму кабінеті куплений сертифікат. */
  const giftMail = useCallback(
    async (o: AdminOrder) => {
      const num = String(o.num || '');
      const cert = giftsRef.current?.certs[num];
      if (!cert) return;
      /* Документ під чужим номером міг записати будь-хто — і попросити
         «змінити пошту» на свою. */
      if (giftAlarms(o, giftsRef.current, twins).length) {
        return toast('Пошту не змінено: спершу зʼясуйте попередження в картці №' + num);
      }
      const answer = await askDialog({
        title: 'Пошта кабінету',
        text: 'До якої пошти привʼязати ' + cert.code + '? Порожнє поле — відвʼязати.',
        okText: 'Далі',
        input: cert.mail ?? '',
        label: 'Пошта',
        placeholder: 'olena@example.com'
      });
      if (typeof answer !== 'string') return;
      const plan = mailPlan(answer, cert);
      if ('error' in plan) return toast(plan.error);
      if ((await askDialog({ title: plan.title, text: plan.text, okText: plan.okText, danger: true })) !== true) return;
      await withMoneyLock<void>(undefined, async () => {
        const r = await giftSet(String(settings.workerUrl || ''), workerKey, { op: 'mail', orderNum: num, mail: plan.mail });
        if (!r.ok) {
          toast(mailRefusal(r));
          if (r.lost) void lookMoney.current();
          return;
        }
        const fresh = r.cert;
        if (fresh) setGifts((g) => (g ? mergeRow(g, num, { cert: fresh, spend: null }) : g));
        void lookMoney.current();
        toast(plan.done, 'success');
        void note(o, 'mail', 0).catch(() => toast('Пошту змінено, але запис в історію не ліг'));
      });
    },
    [askDialog, note, settings.workerUrl, toast, twins, withMoneyLock, workerKey]
  );

  /** Повернути без питань: спитали вже раніше. */
  const doGiftBack = useCallback(
    /* returned — скільки було повернуто НА ЕКРАНІ, коли питали:
       інакше два менеджери повернули б ту саму частину двічі.
       free — гроші ще не списані, а лише відкладені; gone —
       замовлення зараз видалять, і писати журнал нема куди. */
    (
      o: AdminOrder,
      amount: number,
      whole: boolean,
      returned: number,
      { free = false, gone = false }: { free?: boolean; gone?: boolean } = {}
    ): Promise<boolean> => withMoneyLock(false, async () => {
      const num = String(o.num || '');
      const r = await giftSet(String(settings.workerUrl || ''), workerKey, {
        op: 'back',
        orderNum: num,
        returned,
        ...(whole ? {} : { amount })
      });
      if (!r.ok) {
        toast(
          r.lost
            ? LOST_GIFT
            : (free ? '№' + num + ': відкладене не звільнено. ' : 'На сертифікат не повернуто. ') + r.error
        );
        if (r.lost || r.reason === 'stale') void lookMoney.current();
        return false;
      }
      if (!gone) {
        void note(o, free ? 'free' : 'back', amount).catch(() =>
          toast('Гроші повернуто на сертифікат, але запис в історію не ліг')
        );
      }
      showSpend(num, r.spend, '');
      // рахунок на доплату воркер погасив разом із бронею
      if (free && o.payInvoiceId) void askPays([String(o.payInvoiceId)]);
      toast(fmt(amount) + (free ? ' грн звільнено на сертифікаті ✓' : ' грн повернуто на сертифікат ✓'), 'success');
      return true;
    }),
    [askPays, note, settings.workerUrl, showSpend, toast, withMoneyLock, workerKey]
  );

  /** Прибрати неоплачену купівлю з реєстру. '' — прибрано, інакше чому ні. */
  const doGiftForget = useCallback(
    (num: string): Promise<string> => withMoneyLock(BUSY_MONEY, async () => {
      const r = await giftSet(String(settings.workerUrl || ''), workerKey, { op: 'forget', orderNum: num });
      if (r.ok) setGifts((g) => (g ? mergeRow(g, num, { cert: null, spend: null }) : g));
      void lookMoney.current();
      return r.ok ? '' : forgetRefusal(r);
    }),
    [settings.workerUrl, withMoneyLock, workerKey]
  );

  /** Списати відкладене: замовлення є, а браузер покупця до цього
   *  кроку не дійшов. */
  const giftTake = useCallback(
    (o: AdminOrder): Promise<void> => withMoneyLock<void>(undefined, async () => {
      const num = String(o.num || '');
      const r = await giftSet(String(settings.workerUrl || ''), workerKey, { op: 'take', orderNum: num });
      if (!r.ok) {
        void lookMoney.current();
        return toast(r.lost ? LOST_GIFT : 'Не списано. ' + r.error);
      }
      showSpend(num, r.spend, '');
      const off = r.spend ? r.spend.amount - r.spend.returned : 0;
      toast('Списано ' + (off ? fmt(off) + ' грн ' : '') + 'із сертифіката ✓', 'success');
      await note(o, 'take', off).catch(() => toast('Списано, але запис в історію не ліг'));
    }),
    [note, settings.workerUrl, showSpend, toast, withMoneyLock, workerKey]
  );

  /** Звільнити відкладене під замовлення, яке не оплатили. */
  const giftFree = useCallback(
    async (o: AdminOrder) => {
      const m = orderMoney(o, giftsRef.current, sumOf(o));
      if (!m.held) return toast('За цим замовленням нічого не відкладено');
      const yes = await askDialog({
        title: 'Звільнити ' + fmt(m.held) + ' грн на ' + m.code + '?',
        text:
          'Замовлення №' + (o.num || '') + ' не оплачене, а гроші сертифіката чекають на нього. ' +
          (m.shut
            ? 'Після звільнення рахунок на доплату погасне. Сертифікат закрито, тож розрахуватись ними однаково не вийде.'
            : 'Після звільнення ними можна буде розрахуватись деінде, а рахунок на доплату погасне.'),
        okText: 'Звільнити ' + fmt(m.held) + ' грн',
        danger: true
      });
      if (yes === true) await doGiftBack(o, m.held, true, m.returned, { free: true });
    },
    [askDialog, doGiftBack, sumOf, toast]
  );

  /** Стерти код із замовлення: платитимуть без нього. */
  const dropGift = useCallback(
    async (o: AdminOrder) => {
      const d = db();
      if (!d) return;
      await updateDoc(doc(d, 'orders', o._id), { 'customer.gift': deleteField() });
      await note(o, 'drop', 0).catch(() => {});
    },
    [note]
  );

  const giftDrop = useCallback(
    async (o: AdminOrder) => {
      const fresh = await askGift(o);
      if (!fresh) return toast('Реєстр не відповів — невідомо, чи не списано за цим замовленням. Спробуйте за хвилину');
      const x = fresh.spends[String(o.num || '')];
      const net = x && x.state !== 'back' ? Math.max(0, x.off - x.returned) : 0;
      const held = x?.state === 'held' ? net : 0;
      if (net && !held) {
        return toast('За цим замовленням уже списано ' + fmt(net) + ' грн — спершу поверніть їх на сертифікат');
      }
      const yes = await askDialog({
        title: 'Прибрати сертифікат?',
        text:
          (held
            ? 'Під №' + (o.num || '') + ' відкладено ' + fmt(held) + ' грн — спершу вони повернуться на сертифікат, ' +
              'а рахунок на доплату погасне.'
            : 'За №' + (o.num || '') + ' із сертифіката нічого не списано.') +
          ' Без нього до сплати — вся сума, ' + fmt(Number(o.total) || 0) + ' грн.',
        okText: held ? 'Звільнити й прибрати' : 'Прибрати'
      });
      if (yes !== true) return;
      // не звільнилось — код лишаємо: гроші досі чекають на це замовлення
      if (held && !(await doGiftBack(o, held, true, x!.returned, { free: true }))) return;
      try {
        await dropGift(o);
        toast('Сертифікат прибрано із замовлення ✓', 'success');
      } catch {
        toast('Не вдалося зберегти зміни');
      }
    },
    [askDialog, askGift, doGiftBack, dropGift, toast]
  );

  /** Списали руками, а в замовлення це не лягло: дописуємо те, що
   *  каже реєстр. Грошей не рухає. */
  const giftWrite = useCallback(
    async (o: AdminOrder) => {
      const fresh = await askGift(o);
      if (!fresh) return toast('Реєстр не відповів. Спробуйте за хвилину');
      const m = orderMoney(o, fresh);
      const d = db();
      if (!m.unwritten || !d) return toast('Дописувати нічого: за цим замовленням списання немає');
      const off = m.confirmed || m.held;
      try {
        await updateDoc(doc(d, 'orders', o._id), { 'customer.gift': { code: m.code, off } });
        await note(o, 'write', off).catch(() => {});
        toast('Сертифікат дописано в замовлення ✓', 'success');
      } catch {
        toast('Не вдалося зберегти зміни');
      }
    },
    [askGift, note, toast]
  );

  const giftBack = useCallback(
    async (o: AdminOrder, amount?: number) => {
      const m = orderMoney(o, giftsRef.current, sumOf(o));
      const q = backQuestion(o, m);
      if (!q) return toast('За цим замовленням на сертифікат повертати нічого');
      const part = amount && amount < q.amount ? amount : 0;
      const yes = await askDialog({
        title: part ? q.title.replace(fmt(q.amount), fmt(part)) : q.title,
        text:
          (part
            ? 'Замовлення здешевшало: ' + fmt(part) + ' грн із ' + fmt(q.amount) + ' списано зайве.'
            : q.text) +
          // про закритий сертифікат уже сказало саме питання
          giftAlarms(o, giftsRef.current, twins).filter((a) => !a.shut).map((a) => '\n\nУВАГА: ' + a.text).join(''),
        okText: 'Повернути ' + fmt(part || q.amount) + ' грн',
        danger: true
      });
      if (yes === true) await doGiftBack(o, part || q.amount, !part, m.returned);
    },
    [askDialog, doGiftBack, sumOf, toast, twins]
  );

  /* Списати за кодом: замовлення з дзвінка чи Direct, де покупець
     диктує код голосом. Суму показуємо ДО списання. */
  const giftTry = useCallback(
    /** null — списано або людина передумала; інакше — чому не вийшло.
     *  trace.doubt — відповідь на списання загубилась: гроші, може, й узято. */
    async (
      o: AdminOrder,
      raw: string,
      trace: { doubt: boolean }
    ): Promise<{ why: string; title?: string } | null> => {
      const no = (why: string, title?: string) => ({ why, title });
      const url = String(settings.workerUrl || '');
      if (!workerKey) return no('Впишіть ключ адміністратора в налаштуваннях — без нього списати не можна');
      const code = giftNormalize(raw);
      if (!code) return no('Код набрано не повністю: після RG має бути десять знаків');

      const num = String(o.num || '');
      /* Реєстр тримає списання за номером. Спільний номер — і гроші
         лягли б невідомо на чиє замовлення. */
      if ((perNum.get(num) ?? 0) > 1) {
        return no(
          'Під №' + num + ' у базі ще одне замовлення, а реєстр сертифікатів розрізняє їх лише за номером. ' +
            'Створіть це замовлення наново й впишіть код одразу у форму — номер буде довший і ні з ким не збіжиться.',
          'Спільний номер'
        );
      }

      const look = await withMoneyLock(null, async () => {
        const seen = await giftCheck(url, code);
        // хто ще тримає гроші цього коду, каже лише повний список
        return { seen, list: seen.valid ? await giftList(url, workerKey) : null };
      });
      if (!look) return no(BUSY_MONEY);
      const { seen, list } = look;
      if (!seen.valid) return no(seen.error);
      /* Вільне — лише з повного списку: перевірка коду лічить і те,
         що відкладено під інших. */
      const room = list?.ok ? certRoom(list.certs, code, num) : null;
      if (!room || !list) return no('Реєстр не відповів — скільки вільно, невідомо. Спробуйте за хвилину');
      const taken = async (off: number, spend?: GiftSpend, from = code) => {
        trace.doubt = false;
        const d = db();
        if (d) {
          try {
            await updateDoc(doc(d, 'orders', o._id), { 'customer.gift': { code: from, off } });
            await note(o, 'apply', off);
          } catch {
            toast('Із сертифіката списано, але в замовлення це не записалось — оновіть сторінку');
          }
        }
        showSpend(num, spend, from);
        toast('Списано ' + fmt(off) + ' грн із сертифіката ✓', 'success');
        return null;
      };
      const own = list.certs.flatMap((x) => x.spends.map((s) => ({ ...s, code: x.code }))).find((s) => s.orderNum === num);
      // загубилась лише відповідь: гроші вже взято, вдруге не списуємо
      if (trace.doubt && own?.state === 'spent' && own.amount > own.returned) {
        return taken(own.amount - own.returned, own, own.code);
      }
      trace.doubt = false;
      if (own?.state === 'spent' && own.code !== code) {
        return no('За цим замовленням уже списано із сертифіката ' + own.code + ' — спершу поверніть ті гроші');
      }
      if (own?.state === 'held') {
        return no(
          own.due
            ? 'Гроші вже відкладено, і покупець має доплатити карткою. Не платитиме — спершу звільніть їх'
            : 'Гроші вже відкладено під це замовлення — натисніть «Списати»'
        );
      }

      const { holders } = room;
      let { left, held } = room;
      let cur = o;
      let changed = '';
      for (;;) {
        const m = orderMoney(cur, giftsRef.current, sumOf(cur));
        const { take, rest, ...sums } = applyPlan(cur, m, left);
        const most = applyPlan(cur, m, left + held);
        if (!sums.want) return no('Замовлення вже оплачене — списувати нічого');
        const who = holders.map((x) => '№' + x.num + ' (' + fmt(x.sum) + ' грн)').join(', ');
        const more = most.take > take;
        if (!take && !more) {
          return no(changed || 'Вільних грошей на ' + code + ' немає.', 'Списати нічого');
        }
        const main = take || most.take;
        const card = sums.card ? ' (карткою вже сплачено ' + fmt(sums.card) + ' грн)' : '';
        const yes = await askDialog({
          title: 'Списати ' + fmt(main) + ' грн із ' + code + '?',
          text:
            (changed ? changed + '\n\n' : '') +
            'Вільно на сертифікаті ' + fmt(left) + ' грн.' +
            (held
              ? ' Ще ' + fmt(held) + ' грн відкладено під неоплачене ' + who + '.' +
                (more ? ' Їх можна звільнити: рахунок того замовлення погасне, якщо за ним саме не платять.' : '')
              : '') +
            (take
              ? '\n\nПісля списання лишиться ' + fmt(left - take) + ' грн. До сплати за замовленням №' + num +
                ' залишиться ' + fmt(rest) + ' грн' + card + '.'
              : '') +
            (more ? '\n\nЯкщо звільнити відкладене: спишеться ' + fmt(most.take) + ' грн, до сплати ' + fmt(most.rest) + ' грн.' : ''),
          okText: (take ? 'Списати ' : 'Звільнити й списати ') + fmt(main) + ' грн',
          ...(take && more ? { altText: 'Звільнити й списати ' + fmt(most.take) + ' грн' } : {}),
          danger: true
        });
        if (yes !== true && yes !== 'alt') return null;
        const want = yes === 'alt' ? most.take : main;

        /* Поки вікно було відкрите, покупець міг узяти новий рахунок, а
           другий менеджер — змінити суму. Старий рахунок воркер не
           погасив би, і за замовлення заплатили б двічі. */
        let live: AdminOrder;
        try {
          const base = db();
          const snap = base ? await getDocFromServer(doc(base, 'orders', o._id)) : null;
          if (!snap?.exists()) return no('Замовлення вже немає в базі — нічого не списано');
          live = { ...(snap.data() as AdminOrder), _id: o._id };
        } catch {
          return no('База не відповіла — нічого не списано. Спробуйте ще раз');
        }
        if (live.status === 'cancelled') return no('Замовлення вже скасовано — нічого не списано');
        const sumsOf = (x: AdminOrder) => [x.total, x.shipping].map((v) => Math.round(Number(v) || 0)).join();
        if (sumsOf(live) !== sumsOf(cur)) {
          changed = 'Замовлення щойно змінили — ось нові числа.';
          cur = live;
          continue;
        }

        const r = await withMoneyLock(null, () => giftSet(url, workerKey, {
          op: 'apply',
          orderNum: num,
          code,
          ...sums,
          // рівно те, що стоїть на кнопці: реєстр візьме стільки або нічого
          want,
          previousInvoiceId: String(live.payInvoiceId || '')
        }));
        if (!r) return no(BUSY_MONEY);
        // рахунок воркер міг погасити — стан у картці вже інший
        if (live.payInvoiceId) void askPays([String(live.payInvoiceId)]);
        if (!r.ok && r.reason === 'less') {
          changed =
            'Не списано: вільно зараз ' + fmt(r.left) + ' грн.' +
            (r.holder ? ' Решту тримає неоплачене замовлення №' + r.holder + '.' : '');
          left = r.left;
          held = 0;
          void lookMoney.current();
          continue;
        }
        if (!r.ok) {
          // «щойно оплатили карткою» — на екрані старі числа
          void lookMoney.current();
          trace.doubt = r.lost;
          return no(r.lost ? LOST_GIFT : r.error);
        }
        return taken(r.spend ? r.spend.amount - r.spend.returned : want, r.spend);
      }
    },
    [askDialog, askPays, note, perNum, settings.workerUrl, showSpend, sumOf, toast, withMoneyLock, workerKey]
  );

  const giftApply = useCallback(
    async (o: AdminOrder, given = '') => {
      const trace = { doubt: false };
      if (!given) {
        const answer = await askDialog({
          title: 'Списати з сертифіката',
          text: 'Замовлення №' + (o.num || '') + '. Впишіть код — великі й малі літери однакові, риски не обовʼязкові.',
          input: '',
          label: 'Код сертифіката',
          placeholder: 'RG-XXXXX-XXXXX',
          okText: 'Перевірити'
        });
        if (typeof answer !== 'string') return;
        const no = await giftTry(o, answer, trace);
        // про замок грошей плашка вже сказала
        if (!no || no.why === BUSY_MONEY) return;
        if (!no.title) return toast(no.why);
        await askDialog({ title: no.title, text: no.why, okText: 'Зрозуміло', notice: true });
        return;
      }
      /* Код із форми нового замовлення: людина ще на лінії, а форму вже
         закрито. Плашку тут легко прогавити — і посилка поїхала б із
         накладеним платежем за оплачене. */
      for (let raw = given; ; ) {
        const no = await giftTry(o, raw, trace);
        if (!no) return;
        const again = await askDialog({
          title: trace.doubt
            ? 'Замовлення №' + (o.num || '') + ' створено, а чи списано із сертифіката — невідомо'
            : 'Замовлення №' + (o.num || '') + ' створено, але БЕЗ сертифіката',
          text: no.why,
          input: raw,
          label: 'Код сертифіката',
          placeholder: 'RG-XXXXX-XXXXX',
          okText: 'Спробувати ще раз',
          cancelText: trace.doubt ? 'Перевірю сам' : 'Лишити без сертифіката'
        });
        if (typeof again !== 'string') return;
        raw = again;
      }
    },
    [askDialog, giftTry, toast]
  );

  /* Замовлення скасували: гроші із сертифіката самі не вернуться,
     і покупець дізнався б про це аж на наступній покупці. */
  async function afterCancel(o: AdminOrder, map: GiftMap | null) {
    /* Невідомо, чиї це гроші: повернувши їх звідси, забрали б у
       того, хто справді платив. */
    const alarms = giftAlarms(o, map, twins).filter((a) => !a.gone && !a.shut);
    const touched = isGiftBuy(o)
      ? buyView(o, map)?.state === 'active' || netPaid(o) > 0
      : orderMoney(o, map).state !== 'none';
    if (alarms.length) {
      if (!touched) return;
      await askDialog({
        title: 'Гроші самі не повернулись',
        text:
          alarms.map((a) => a.text).join('\n\n') +
          '\n\nЯкщо гроші таки треба повернути — зробіть це у «Промокоди → Сертифікати» ' +
          'або в картці справжнього замовлення.',
        okText: 'Зрозуміло',
        notice: true
      });
      return;
    }
    if (isGiftBuy(o)) {
      const buy = buyView(o, map);
      const got = netPaid(o) || (payOf(o)?.state === 'success' ? payOf(o)?.amount ?? 0 : 0);
      if (!got && buy?.state !== 'active') return;
      const yes = await askDialog({
        title: 'Повернути гроші за сертифікат?',
        text:
          'Купівлю №' + (o.num || '') + ' скасовано, а гроші' + (got ? ' (' + fmt(got) + ' грн)' : '') +
          ' лишились у магазині. ' + refundWarning(buy),
        okText: 'Повернути кошти',
        cancelText: 'Пізніше'
      });
      if (yes === true) await refund(o);
      return;
    }
    const m = orderMoney(o, map, sumOf(o));
    /* Про мовчання реєстру сказали ще до скасування. */
    if (m.state === 'unknown') return;
    /* Ще не списане звільняємо без питань: інакше скасоване замовлення
       можна було б оплатити, а гроші чекали б на нього дарма. */
    if (m.held) {
      await doGiftBack(o, m.held, true, m.returned, { free: true });
      return;
    }
    const q = backQuestion(o, m);
    if (!q) return;
    const yes = await askDialog({
      title: q.title,
      text: q.text,
      okText: 'Повернути ' + fmt(q.amount) + ' грн',
      cancelText: 'Не повертати'
    });
    if (yes === true) await doGiftBack(o, q.amount, true, m.returned);
  }

  /** Мітка оплати в рядку: спершу те, що каже реєстр. */
  function payBadge(o: AdminOrder): { text: string; tone: 0 | 1 | 2 } | undefined {
    const mark = gifts === undefined ? null : giftBadge(orderMoney(o, gifts, moneyOf(o)));
    if (mark) return mark;
    const r = payOf(o);
    return r ? { text: payLabel(r.state), tone: payTone(r.state) } : undefined;
  }

  /* ---------- Залежності для зміни статусу ---------- */

  const dialogs: OrderDialogs = useMemo(
    () => ({
      confirmAsk: async (q) => (await askDialog(q)) === true,
      ask: async (q) => {
        const r = await askDialog(q);
        if (r === 'alt') return 'alt';
        return r === true ? 'ok' : null;
      },
      askText: async (q) => {
        const r = await askDialog({
          title: q.title,
          text: q.text,
          okText: q.okText,
          input: '',
          label: q.label,
          placeholder: q.placeholder
        });
        return typeof r === 'string' ? r : null;
      },
      askWriteoff: async (q) => {
        const r = await askDialog({
          title: q.title,
          text: q.text,
          okText: q.okText,
          danger: q.danger,
          input: '',
          label: q.label,
          placeholder: q.placeholder,
          select: { label: q.label, options: [...q.reasons], value: q.reason }
        });
        return r && typeof r === 'object' ? (r as { reason: string; note: string }) : null;
      }
    }),
    [askDialog]
  );

  /* Перевізник знає про посилку раніше за нас, тож нехай сам і
     рухає статус: забрали — «Виконано», поїхала — «Відправлено».

     Рухаємо тільки ВПЕРЕД і тільки два переходи. Повернення,
     відмови й помилкові номери лишаються людині: за ними стоїть
     рішення про склад і гроші, якого не можна вгадувати.

     Записуємо від імені перевізника, а не менеджера: у журналі
     має бути видно, хто саме це зробив, інакше через тиждень
     ніхто не згадає, чому статус змінився сам. */
  const syncStatuses = useCallback(
    async (m: Map<string, Parcel>) => {
      const d = db();
      if (!d) return;
      for (const o of orders) {
        const parcel = m.get(String(o.ttn || '').trim());
        if (!parcel) continue;
        const want = statusFromTracker(parcel);
        const now = o.status || 'new';
        if (!want || want === now) continue;
        if (now === 'cancelled' || now === 'done') continue;
        if (want === 'shipped' && now !== 'confirmed' && now !== 'packing') continue;
        /* Менеджер міг свідомо відкотити «Відправлено →
           Підтверджено»: домовились переоформити, покупець
           передумав. Слід цього рішення є в журналі — і воно
           важить більше за те, що посилка ще фізично лежить у
           відділенні. */
        if (
          want === 'shipped' &&
          (o.statusLog || []).some((e) => e.status === 'shipped')
        ) {
          continue;
        }
        if (want === 'done' && now !== 'shipped') continue;

        const res = await applyStatus(o, want as OrderStatus, {
          db: d,
          c,
          ask: dialogs,
          now: new Date(),
          by: 'Нова Пошта',
          silent: true,
          /* Трекер рухає статус тільки вперед, тож замок його не
             стосується. Але передаємо чесно: правило одне для
             всіх, і виняток довелось би памʼятати. */
          carrier: parcel
        });
        if (res.ok) {
          toast(
            want === 'done'
              ? 'Нова Пошта: посилку №' + (o.num || '') + ' забрали — замовлення закрито'
              : 'Нова Пошта: посилка №' + (o.num || '') + ' вирушила — статус «Відправлено»',
            'success'
          );
        }
      }
    },
    [orders, c, dialogs, toast]
  );


  function deps(silent = false, o?: AdminOrder) {
    const d = db();
    if (!d) {
      toast('Немає звʼязку з базою');
      return null;
    }
    /* Каталог іде разом із залишками: за ним applyStatus рахує
       нестачу й списує товар — саме тим самим кодом, що й
       сторінка складу.

       Разом із ним — те, що каже трекер: за цим applyStatus
       вирішує, чи можна ще відкотити статус назад. */
    return {
      db: d,
      c,
      ask: dialogs,
      now: new Date(),
      by: user.email ?? '',
      silent,
      carrier: o ? tracked.get(String(o.ttn || '').trim()) || null : null,
      carriers: tracked
    };
  }

  /* Номер накладної покупцеві. Раніше він осідав в адмінці й
     нікуди далі не йшов — людина писала «а де посилка?», хоча
     посилка вже їхала. */
  const sendTtnLetter = useCallback(
    async (o: AdminOrder, ttn: string) => {
      const who = trustedOrder(o, giftsRef.current).customer;
      const mail = who?.email || o.email || '';
      if (!mail) {
        toast('ТТН збережено, але надіслати нема куди — покупець не лишив пошти');
        return;
      }
      const res = await sendTtn({ workerUrl: settings.workerUrl }, workerKey, {
        to: mail,
        name: who?.name || '',
        orderNum: o.num || '',
        ttn: ttn,
        delivery: [who?.carrier, who?.city, who?.branch]
          .filter(Boolean)
          .join(', '),
        lang: (o.lang as 'uk' | 'en') || 'uk'
      });
      if (res.ok) {
        const d = db();
        if (d) void updateDoc(doc(d, 'orders', o._id), { ttnSentAt: new Date().toISOString() });
        toast('ТТН надіслано покупцеві на ' + mail + ' ✓', 'success');
      } else {
        toast('ТТН збережено, але лист не пішов: ' + res.error);
      }
    },
    [toast, settings.workerUrl, workerKey]
  );


  /* Ці три дії однакові на обох екранах, тож живуть тут, а не в
     розмітці картки: інакше довелося б тримати дві копії, які
     розійдуться при першій же правці. */

  const saveField = useCallback(
    async (o: AdminOrder, field: 'ttn' | 'note', value: string, letter = true) => {
      const d = db();
      if (!d) return;
      try {
        await updateDoc(doc(d, 'orders', o._id), { [field]: value });
        if (field === 'ttn') {
          /* Номер накладної має доїхати й до публічного запису —
             саме його читає гість у відстеженні. */
          void trackUpdate({ ...o, ttn: value } as never, { ttn: value });
          toast('ТТН збережено — покупець бачить його в кабінеті й у відстеженні ✓', 'success');
          // посилка вже в дорозі — номер має піти покупцеві одразу
          if (letter && value.trim() && o.status === 'shipped') void sendTtnLetter(o, value.trim());
        } else {
          toast('Нотатку збережено ✓', 'success');
        }
      } catch {
        toast(field === 'ttn' ? 'Не вдалося зберегти ТТН' : 'Не вдалося зберегти нотатку');
      }
    },
    [toast, sendTtnLetter]
  );

  /* Накладна є — замовлення вже не «просто підтверджене»: воно
     зібране, підписане й чекає на перевізника. Статус має
     сказати це сам, бо номер зʼявляється по-різному: його
     створюють у кабінеті, вписують руками, приносять із
     телефонної розмови. Просити після кожного з цих шляхів ще й
     натиснути статус — значить домовитись, що колись забудуть.

     Рухаємо тільки з «Підтверджено». У «Новому» товар ще не
     списаний, і тихо списати його за менеджера не можна: там
     своє питання про склад, на яке відповідає людина.

     Пам'ять у ref, бо список замовлень приходить новим обʼєктом
     після кожного знімка бази — без неї ефект ганявся б за
     власним записом. */
  const packedRef = useRef(new Set<string>());
  useEffect(() => {
    const d = db();
    if (!d) return;
    let stop = false;
    void (async () => {
      for (const o of orders) {
        if (stop) return;
        if ((o.status || 'new') !== 'confirmed') continue;
        const ttn = String(o.ttn || '').trim();
        /* Накладну скасували — забуваємо про замовлення зовсім,
           інакше наступний номер уже нікуди не зрушить статус. */
        if (!ttn) {
          packedRef.current.delete(o._id);
          continue;
        }
        if (goneLock(o, giftsRef.current, 'packing')) continue;
        if (packedRef.current.has(o._id)) continue;
        packedRef.current.add(o._id);
        const res = await applyStatus(o, 'packing', {
          db: d,
          c,
          ask: dialogs,
          now: new Date(),
          by: user.email ?? '',
          silent: true,
          carrier: tracked.get(ttn) || null
        });
        if (res.ok) {
          toast('№' + (o.num || '') + ': накладна є — «Підготовка до відправлення»', 'success');
          /* Номер вписали руками — лист із ним досі нікуди не
             йшов: раніше його слав перехід у «Відправлено», а
             тепер туди веде трекер, який листів не пише.
             Покупцеві номер потрібен у мить, коли він зʼявився,
             а не коли машина доїде до сортування. */
          if (!o.ttnSentAt) void sendTtnLetter(o, ttn);
        }
      }
    })();
    return () => {
      stop = true;
    };
  }, [orders, c, dialogs, tracked, user.email, toast, sendTtnLetter]);

  const copyOrder = useCallback(
    async (o: AdminOrder) => {
      /* Збережений текст склав браузер. Для купівлі складаємо свій:
         людина й контакт — з реєстру. */
      const map = giftsRef.current;
      const doubts = giftAlarms(o, map, twins).map((a) => '⚠️ ' + a.text);
      const known = buyVerified(o, map);
      if (isGiftBuy(o) && !known) doubts.push('⚠️ Не звірено з реєстром сертифікатів');
      const text = known
        ? buildOrderMessage(trustedOrder(o, map) as never, c)
        : /* Сертифікат списали чи прибрали вже після оформлення —
             збережений текст просив би не ту суму. */
          (!o.giftLog?.length && o.message) || buildOrderMessage(o as never, c, map);
      const done = await copyText([text, ...doubts].join('\n'));
      toast(done ? 'Скопійовано ✓' : 'Не вдалося скопіювати', done ? 'success' : 'plain');
    },
    [c, toast, twins]
  );

  const removeOrder = useCallback(
    async (o: AdminOrder) => {
      /* Попередження з червоною кнопкою виявилось недостатнім:
         тестові замовлення видалили разом з активним списанням,
         і мінус назавжди лишився без самого замовлення. Тепер
         активне списання — жорстка заборона, а не порада. */
      if (o.stockApplied || (consumesStock(o.status) && !isGiftBuy(o))) {
        await askDialog({
          title: 'Спершу поверніть товар',
          text:
            `№${o.num} ще списує товар зі складу. ` +
            'Переведіть замовлення у «Скасовано» й підтвердьте повернення товару. ' +
            'Після цього його можна буде видалити без залишкового мінуса.',
          okText: 'Зрозуміло',
          notice: true,
          danger: true
        });
        return;
      }

      const map = usesGift(o, giftsRef.current) ? await askGift(o) : giftsRef.current;
      const money = orderMoney(o, map, sumOf(o));
      const buy = buyView(o, map);
      const gone = goneOf(o, map);
      const alarms = giftAlarms(o, map, twins).filter((a) => !a.gone && !a.shut);
      const plan = forgetPlan(o, map, giftsRef.current, alarms.length > 0);
      if (plan === 'wait') {
        await askDialog({
          title: 'Замовлення не видалено',
          text:
            'Реєстр сертифікатів не відповів, і невідомо, чи оплачено купівлю №' + o.num +
            '. Спробуйте за хвилину. Не допоможе — перевірте в налаштуваннях адресу воркера й ключ.',
          okText: 'Зрозуміло',
          notice: true
        });
        return;
      }
      const yes = await askDialog({
        title: 'Видалити замовлення?',
        text:
          `№${o.num} зникне назавжди.\n\nДію не можна скасувати.` +
          (gone ? '\n\nЙого замінено на №' + gone + ': покупець платить за ним, тут повертати нічого.' : '') +
          (money.state === 'unknown'
            ? '\n\nРеєстр сертифікатів не відповів: невідомо, чи списано гроші з ' + money.code +
              '. Краще зачекати й спробувати ще раз: без замовлення їх уже не буде видно.'
            : '') +
          (isGiftBuy(o) && !map
            ? '\n\nРеєстр сертифікатів не відповів: невідомо, чи оплачено цю купівлю й чи діє код.'
            : '') +
          (plan === 'forget'
            ? '\n\nСертифікат не оплачено: він зникне й зі списку сертифікатів, а рахунок у банку погасне.'
            : '') +
          (money.held && !alarms.length
            ? '\n\nВідкладені ' + fmt(money.held) + ' грн повернуться на сертифікат, а рахунок погасне.'
            : '') +
          (buy?.state === 'active'
            ? '\n\nСертифікат ' + buy.code + ' діятиме й далі, на ньому ' + fmt(buy.left) +
              ' грн. Щоб він перестав діяти, спершу поверніть кошти або заблокуйте його.'
            : '') +
          (alarms.length
            ? '\n\n' + alarms.map((a) => a.text).join('\n\n') +
              '\n\nГрошей на сертифікат видалення не поверне.' +
              (buy?.state === 'waiting' ? ' Неоплачений сертифікат із цим номером лишиться в списку.' : '')
            : ''),
        okText: 'Видалити',
        danger: true
      });
      if (yes !== true) return;
      /* Гроші на сертифікат — ДО видалення. Навпаки не можна: не
         вдалось би повернути, а замовлення, де це видно, вже
         зникло б. */
      const q = alarms.length ? null : backQuestion(o, money);
      if (q) {
        const back = await askDialog({
          title: q.title,
          text: q.text,
          okText: 'Повернути ' + fmt(q.amount) + ' грн',
          altText: 'Видалити без повернення'
        });
        if (back !== true && back !== 'alt') return;
        if (back === true && !(await doGiftBack(o, q.amount, true, money.returned, { gone: true }))) return;
      }
      /* Не звільнилось — отже, саме платять або немає звʼязку. Видалити
         зараз означало б узяти гроші за замовлення, якого немає. */
      if (
        money.held &&
        !alarms.length &&
        !(await doGiftBack(o, money.held, true, money.returned, { free: true, gone: true }))
      ) {
        return;
      }
      const d = db();
      if (!d) return;
      /* Реєстр — ДО бази. Навпаки замовлення вже зникло б, а рахунок лишався
         б живим, і заплатити за ним ще могли б. */
      if (plan === 'forget') {
        const why = await doGiftForget(String(o.num || ''));
        if (why === BUSY_MONEY) return;
        if (why) {
          await askDialog({ title: 'Замовлення не видалено', text: '№' + o.num + ': ' + why, okText: 'Зрозуміло', notice: true });
          return;
        }
      }
      let stockBlocked = false;
      try {
        /* Між діалогом і кліком інший адміністратор міг устигнути
           підтвердити замовлення. Перечитуємо документ у тій
           самій транзакції, яка його видаляє. */
        await runTransaction(d, async (transaction) => {
          const ref = doc(d, 'orders', o._id);
          const snap = await transaction.get(ref);
          if (!snap.exists()) return;
          const fresh = snap.data() as AdminOrder;
          // за купівлею сертифіката складу немає — її статус не заважає
          if (!isGiftBuy(fresh) && (fresh.stockApplied || consumesStock(fresh.status))) {
            stockBlocked = true;
            throw new Error('stock-active');
          }
          transaction.delete(ref);
        });

        setSelection((sel) => {
          const next = new Set(sel);
          next.delete(o._id);
          return next;
        });
        // разом із замовленням прибираємо й публічне відстеження
        if (o.trackKey) void trackDelete(o.trackKey);
      } catch {
        toast(
          stockBlocked
            ? 'Замовлення вже списує товар — спершу скасуйте його й поверніть залишки'
            : plan === 'forget'
              ? 'Сертифікат прибрано, а замовлення не видалилось. Натисніть «Видалити» ще раз'
              : 'Немає прав видаляти'
        );
      }
    },
    [askDialog, askGift, doGiftBack, doGiftForget, sumOf, toast, twins]
  );

  /* Скільки справ у черзі — тим самим кодом, що й сама черга.
     Інакше на вкладці «14», а робити треба три речі: решта
     спокійно їде, і черга справами їх не вважає. На такий
     лічильник перестають дивитися за тиждень. */
  const todo = useMemo(
    () =>
      queue(orders as never, tracked as never, new Date())
        .filter((s) => s.band.id !== 'transit' && s.band.id !== 'pickup')
        .reduce((n, s) => n + s.rows.length, 0),
    [orders, tracked]
  );

  /** Що каже перевізник — для рядка списку. */
  function parcelForRow(o: AdminOrder) {
    const ttn = String(o.ttn || '').trim();
    const parcel = tracked.get(ttn);
    if (parcel) {
      return { text: shortLabel(parcel), tone: alarm(parcel), state: parcelState(parcel.code) };
    }
    /* Накладна є, а перевізник ще не відповів — між створенням і
       першою відповіддю проходять хвилини. Мовчати про це не
       можна: менеджер щойно її створив і мусить бачити, що вона
       на місці, інакше зробить другу. */
    if (ttn) return { text: 'Накладна є', tone: 0 as const, state: 'created' };

    /* Накладної немає — і це теж новина, а не порожнє місце.
       Порожнеча в цій колонці читалась однаково і як «ще не
       робили», і як «зробили, але не видно». Скасованим не
       кажемо нічого: там її вже й не буде. */
    if (o.status === 'cancelled' || noParcel(o)) return undefined;
    return { text: 'Без ТТН', tone: (o.status === 'shipped' ? 2 : 0) as 0 | 2 };
  }

  /** Коли це було — коротко, для рядка списку. */
  function shortWhen(o: AdminOrder): string {
    const d = orderDate(o);
    return d.getTime()
      ? d.toLocaleDateString('uk-UA', { day: 'numeric', month: 'short' })
      : '';
  }

  /* Скасувати накладну. Доки посилку не прийняли у відділенні,
     перевізник дозволяє це — і саме тоді замовлення ще можна
     виправити: розмір, склад, адресу. Після скасування статус
     відкочуємо на «Підтверджено», інакше замовлення лишалося б
     «Відправленим» без жодної посилки. */
  const cancelWaybill = useCallback(
    async (o: AdminOrder) => {
      const ttn = String(o.ttn || '').trim();
      if (!ttn) return;

      const yes = await askDialog({
        title: 'Скасувати накладну?',
        text:
          'Накладна ' + ttn + ' буде видалена в кабінеті Нової Пошти, а замовлення ' +
          'повернеться в «Підтверджено» — його знову можна буде редагувати.' +
          '\n\nЦе працює, доки посилку не прийняли у відділенні. Якщо вона вже в дорозі, ' +
          'перевізник відмовить.',
        okText: 'Скасувати накладну',
        danger: true
      });
      if (yes !== true) return;

      const res = await deleteWaybill(
        { workerUrl: settings.workerUrl, adminKey: workerKey },
        ttn,
        o.ttnRef
      );
      if (!res.ok) {
        toast('Накладну не скасовано: ' + res.error);
        return;
      }

      const d = db();
      if (d) {
        try {
          await updateDoc(doc(d, 'orders', o._id), { ttn: '', ttnRef: '', ttnSentAt: '' });
          void trackUpdate({ ...o, ttn: '' } as never, { ttn: '' });
        } catch {
          /* У кабінеті вже видалено, а в нас номер лишився —
             мовчати про це не можна: далі трекер шукав би
             неіснуючу накладну й ставив замовлення в
             «Повернення й помилки» з вигаданою причиною. */
          toast('Накладну в кабінеті видалено, але номер у замовленні не стерся — зітріть його вручну');
          return;
        }
      }
      if (['packing', 'shipped'].includes(o.status || 'new')) {
        /* Саме 'confirmed', а не 'new': товар уже підтверджений і
           списаний, і повертати його на склад тут нема потреби —
           замовлення просто чекає нової накладної. */
        packedRef.current.delete(o._id);
        await onStatus({ ...o, ttn: '' } as AdminOrder, 'confirmed');
      }
      toast('Накладну скасовано — замовлення знову можна редагувати ✓', 'success');
    },
    [askDialog, toast, settings.workerUrl, workerKey]
  );

  const syncRef = useRef(syncStatuses);
  syncRef.current = syncStatuses;

  /* ---------- Памʼять трекера ----------
     Нову відповідь перевізника записуємо в замовлення: за кілька
     місяців він накладну забуде, а картка має й далі показувати,
     чим усе скінчилось. Пишемо лише зміни — і в транзакції:
     адмінка буває відкрита у двох людей одразу, і без неї кожен
     крок історії записувався б двічі. */
  const saveParcels = useCallback(
    async (m: Map<string, Parcel>) => {
      const d = db();
      if (!d) return;
      for (const o of orders) {
        const ttn = String(o.ttn || '').replace(/\D/g, '');
        const live = ttn ? m.get(ttn) : undefined;
        /* Спершу дешева перевірка на тому, що вже є в пам'яті
           вкладки: здебільшого нового нічого, і базу не чіпаємо. */
        if (!live || !remember(o.np, o.npLog, live)) continue;
        try {
          await runTransaction(d, async (tx) => {
            const ref = doc(d, 'orders', o._id);
            const snap = await tx.get(ref);
            if (!snap.exists()) return;
            const cur = snap.data() as AdminOrder;
            /* Поки питали перевізника, номер могли замінити — тоді
               ця відповідь уже не про це замовлення. */
            if (String(cur.ttn || '').replace(/\D/g, '') !== ttn) return;
            const patch = remember(cur.np, cur.npLog, live);
            if (patch) tx.update(ref, patch);
          });
        } catch {
          /* Не записалось — запишеться з наступною відповіддю: її
             порівнюватимуть із тим самим старим станом. */
        }
      }
    },
    [orders]
  );
  const saveRef = useRef(saveParcels);
  saveRef.current = saveParcels;

  /* Накладна вже в кабінеті перевізника, а форма редагування
     переписує імʼя, телефон і адресу — у накладній вони
     лишаються старими. Тихо це робити не можна. */
  const editOrder = useCallback(
    async (o: AdminOrder) => {
      if (String(o.ttn || '').trim()) {
        const yes = await askDialog({
          title: 'Накладна вже створена',
          text:
            'У замовленні є накладна ' + o.ttn + '. Зміни в імені, телефоні чи адресі в неї ' +
            'НЕ потраплять — там лишиться те, що вже надруковано.' +
            '\n\nЯкщо міняється саме доставка — спершу скасуйте накладну, а потім створіть нову.',
          okText: 'Все одно редагувати'
        });
        if (yes !== true) return;
      }
      setManual(o);
    },
    [askDialog]
  );

  confirmPaid.current = (o: AdminOrder) => onStatus(o, 'confirmed');

  /** Реєстр про купівлю, код якої на екрані не діє: за пів хвилини
   *  покупець міг і заплатити. Мовчить — лишаємо, що знали. */
  async function sureBuy(o: AdminOrder): Promise<GiftMap | null | undefined> {
    const known = giftsRef.current;
    return buyView(o, known)?.state === 'active' ? known : (await askGift(o)) ?? known;
  }

  async function onStatus(o: AdminOrder, next: string) {
    const locked = goneLock(o, giftsRef.current, next);
    if (locked) return toast(locked);
    const dd = deps(false, o);
    if (!dd) return;
    const alarms = giftAlarms(o, giftsRef.current, twins);
    if (alarms.length && (next === 'shipped' || next === 'done')) {
      const yes = await askDialog({
        title: 'Це замовлення під питанням',
        text:
          alarms.map((a) => a.text).join('\n\n') +
          '\n\nПеревели в «' + statusInfo(next).title + '» — отже, товар або код уже віддано. Продовжити?',
        okText: 'Продовжити',
        danger: true
      });
      if (yes !== true) return;
    }
    /* Реєстр питаємо ДО скасування й саме про це замовлення: екран
       міг ще не знати, що за ним щойно списали. */
    let fresh: GiftMap | null = giftsRef.current ?? null;
    if (next === 'cancelled' && o.status !== 'cancelled' && usesGift(o, giftsRef.current)) {
      fresh = await askGift(o);
      if (!fresh) {
        const yes = await askDialog({
          title: 'Реєстр не відповів',
          text:
            (isGiftBuy(o)
              ? 'Невідомо, чи оплачено купівлю №' + (o.num || '') + ' і чи діє її код.'
              : 'За замовленням №' + (o.num || '') + ' розраховувались сертифікатом' +
                (giftPayOf(o) ? ' ' + giftPayOf(o)!.code : '') + ', але чи списано з нього гроші — невідомо.') +
            ' Самі вони не повернуться: після скасування перевірте картку або «Промокоди → Сертифікати».' +
            '\n\nСкасувати однаково?',
          okText: 'Скасувати однаково',
          cancelText: 'Зачекати',
          danger: true
        });
        if (yes !== true) return;
      }
    }
    /* Сертифікат надсилають одним дотиком — тож саме тут ловимо
       головну помилку: надсилати ще або вже нічого. */
    if (buyAsks(o, next)) {
      const q = buyQuestion(o, await sureBuy(o), next);
      if (q && (await askDialog(q)) !== true) return;
    }
    const res = await applyStatus(o, next as OrderStatus, dd);
    if (res.toast) toast(res.toast.text, res.toast.success ? 'success' : 'plain');
    /* Накладну вписали просто в мить відправлення — тоді ж її й
       надсилаємо: другого підходу до цього замовлення може вже
       не бути. */
    /* Номер могли вписати руками ще до відправлення — тоді лист
       не йшов узагалі: збереження шле його лише для вже
       відправлених, а перехід — лише для щойно введеного. */
    const num = res.ttn || String(o.ttn || '').trim();
    if (res.ok && next === 'shipped' && num && !o.ttnSentAt) void sendTtnLetter(o, num);
    if (res.ok && res.reason !== 'same' && next === 'cancelled') await afterCancel(o, fresh);
  }

  async function onBulk(next: string) {
    const dd = deps(true);
    if (!dd) return;
    const live = list.filter((o) => selection.has(o._id) && o.status !== 'cancelled');
    const doubt = live.filter((o) => giftAlarms(o, giftsRef.current, twins).length);
    if (doubt.length && next !== 'cancelled') {
      return toast(
        'Під питанням: ' + doubt.map((o) => '№' + o.num).join(', ') +
          ' — червона мітка в рядку. Такі замовлення ведіть по одному'
      );
    }
    /* Поодинці про це питає onStatus — гуртом те саме, поіменно. */
    const buys: { o: AdminOrder; map: GiftMap | null | undefined }[] = [];
    for (const o of live) if (buyAsks(o, next)) buys.push({ o, map: await sureBuy(o) });
    const q = bulkBuyQuestion(buys, next);
    if (q && (await askDialog(q)) !== true) return;

    /* Гуртом — один підсумок на всіх, і ДО скасування: після нього
       замовлення зникають із черги, і про гроші вже ніхто не згадає. */
    const rows: { o: AdminOrder; map: GiftMap | null; row: ReturnType<typeof cancelRow> }[] = [];
    let giveBack = false;
    if (next === 'cancelled') {
      for (const o of live.filter((x) => usesGift(x, giftsRef.current))) {
        const map = await askGift(o);
        const paid = isGiftBuy(o) && netPaid(o) > 0;
        rows.push({ o, map, row: cancelRow(o, map, giftAlarms(o, map, twins).some((a) => !a.gone && !a.shut), paid, netPaid(o)) });
      }
      const sum = cancelSummary(rows.map((x) => x.row));
      if (sum) {
        const yes = await askDialog({
          title: sum.title,
          text: sum.text,
          okText: sum.okText,
          altText: sum.altText,
          cancelText: 'Не скасовувати',
          danger: true
        });
        if (yes !== true && yes !== 'alt') return;
        giveBack = yes === true;
      }
    }

    const res = await bulkStatus(list, [...selection], next as OrderStatus, dd);
    if ('toast' in res) toast(res.toast.text, res.toast.success ? 'success' : 'plain');
    if (res.kind === 'done' || res.kind === 'already') setSelection(new Set());
    if (res.kind !== 'done' || !rows.length) return;

    /* Котрі саме не скасувались, гурт не каже — а повертати гроші за
       живим замовленням не можна. */
    if (res.done < res.total) {
      if (rows.some((x) => x.row.spent || x.row.held)) {
        toast('Не всі замовлення скасовано — гроші на сертифікати поверніть із карток');
      }
      return;
    }
    for (const { o, map, row } of rows) {
      const back = orderMoney(o, map).returned;
      if (row.held) await doGiftBack(o, row.held, true, back, { free: true });
      else if (row.spent && giveBack) await doGiftBack(o, row.spent, true, back);
    }
  }

  /* Друкуємо окремим вікном: інакше на аркуш ішли б смуги
     фільтрів, чіпи й кнопки, а зі згорнутої картки — жодної
     позиції, і зібрати посилку за таким аркушем неможливо. */
  const printPicked = useCallback(
    (picked: AdminOrder[]) => {
      if (!picked.length) return;
      const w = window.open('', '_blank', 'width=780,height=900');
      if (!w) {
        toast('Браузер заблокував вікно друку — дозвольте спливаючі вікна');
        return;
      }
      w.document.write(printSheet(printOrders(picked, c, giftsRef.current)));
      w.document.close();
      w.focus();
      w.print();
    },
    [c, toast]
  );

  const download = useCallback(
    (name: string, text: string, type: string) => {
      const url = URL.createObjectURL(new Blob([text], { type }));
      const a = document.createElement('a');
      a.href = url;
      a.download = name;
      a.click();
      URL.revokeObjectURL(url);
    },
    []
  );

  return (
    <>
      <PublishControl
        user={user}
        onSettings={() => setSettingsOpen(true)}
        newOrders={orders.filter((o) => (o.status ?? 'new') === 'new').length}
      />

      {/* Розкладка — як в admin.html: .admin-wrap це дві колонки
          каталогу з бічним списком категорій, і сторінці замовлень
          вона не підходить. */}
      <div className="a-page">
        <div className="a-page__head a-page__head--row">
          <div>
            <h2>Замовлення</h2>
            <p>
              Оформлені замовлення надходять сюди автоматично. Змінюйте статус — покупець
              бачить його у своєму кабінеті.
            </p>
          </div>
          <button className="btn btn--primary" type="button" onClick={() => setManual(null)}>
            + Нове замовлення
          </button>
        </div>

        {/* Пояс керування стоїть НАД .a-orders, а не всередині, і
            це не косметика: .a-orders — грид, а грид-елементу
            липнути нікуди, бо його вмістилищем є власна комірка
            заввишки з нього самого. Тут же вмістилище — уся
            сторінка, і пояс має куди їхати.

            Два екрани одного вікна: у черзі — те, що треба
            зробити сьогодні; в архіві — усе, що вже сталося,
            разом із фільтрами, статистикою, CSV і друком. */}
        <div className="a-sticky" ref={tabsBox}>
          <div className="ao-tabs">
            <button
              type="button"
              className={'ao-tab' + (view === 'queue' ? ' is-on' : '')}
              onClick={() => pickView('queue')}
            >
              Черга
              {todo ? <i>{todo}</i> : null}
            </button>
            <button
              type="button"
              className={'ao-tab' + (view === 'archive' ? ' is-on' : '')}
              onClick={() => pickView('archive')}
            >
              Архів і пошук
            </button>
            {/* Аналітика — третьою, а не першою: щоденна робота
                це черга, а сюди заходять подумати. */}
            <button
              type="button"
              className={'ao-tab' + (view === 'insights' ? ' is-on' : '')}
              onClick={() => pickView('insights')}
            >
              Аналітика
            </button>
            {/* Клієнти — останніми: сюди заходять не щодня, а
                тоді, коли думають, кому написати. */}
            <button
              type="button"
              className={'ao-tab' + (view === 'clients' ? ' is-on' : '')}
              onClick={() => pickView('clients')}
            >
              Клієнти
            </button>

            {/* Статуси з Нової Пошти. Вимикач тут, а не в
                налаштуваннях: це рішення міняють не раз на рік, а
                тоді, коли перевізник почав помилятися. */}
            <label className="ao-auto" title="Забрали — «Виконано», поїхала — «Відправлено». Повернення й помилки завжди лишаються вам.">
              <input
                type="checkbox"
                checked={autoStatus}
                onChange={(e) => toggleAuto(e.target.checked)}
              />
              <span>Статуси з Нової Пошти</span>
            </label>
          </div>

          {/* Пошук і фільтри — у тому ж поясі, що й вкладки.
              Порізно вони прилипали б двома смугами й з'їдали пів
              екрана; разом це один рядок керування, який завжди
              під рукою. */}
          {view === 'archive' ? (
            <ArchiveBar
              f={f}
              set={(p) => setF((v) => ({ ...v, ...p }))}
              scope={scope}
              today={todayISO(new Date())}
            />
          ) : null}
        </div>

        <div className="a-orders a-orders--page">
          {/* Помилка читання бази має бути видна на ОБОХ екранах:
              інакше черга бадьоро малює «Усе зроблено» саме тоді,
              коли замовлення є, а їх не видно. */}
          {error ? <p className="ao-note ao-error">{error}</p> : null}

          {view === 'insights' ? (
            <Insights orders={orders as never} c={c} sales={sales} />
          ) : view === 'clients' ? (
            <ClientsAdmin
              orders={orders as never}
              c={c}
              workerUrl={String(settings.workerUrl || '')}
              workerKey={workerKey}
            />
          ) : view === 'queue' ? (
            <OrdersQueue
              orders={orders as never}
              c={c}
              parcels={tracked}
              payOf={(o) => payOf(o as never)}
              onPayLink={(o) => void sendPayLink(o as never)}
              onPayBack={(o) => void refund(o as never)}
              onReceipt={(o) => void showReceipt(o as never)}
              onSendReceipt={(o) => void mailReceipt(o as never)}
              payTwice={(o) => doubleOf(o as never)}
              onRefundDouble={(o) => void refundDouble(o as never)}
              payMoney={(o) => moneyOf(o as never)}
              onRefundExtra={(o) => void refundExtra(o as never)}
              onFindPay={(o) => void findPayment(o as never)}
              gifts={gifts}
              twins={twins}
              moneyBusy={moneyBusy}
              onGiftBack={(o, n) => void giftBack(o as never, n)}
              onGiftApply={(o) => void giftApply(o as never)}
              onGiftTake={(o) => void giftTake(o as never)}
              onGiftFree={(o) => void giftFree(o as never)}
              onGiftDrop={(o) => void giftDrop(o as never)}
              onGiftWrite={(o) => void giftWrite(o as never)}
              onGiftPrice={(o) => void giftPrice(o as never, true)}
              onGiftMail={(o) => void giftMail(o as never)}
              onStatus={(o, next) => void onStatus(o as never, next)}
              onEdit={(o) => void editOrder(o as never)}
              onField={(o, field, value) => void saveField(o as never, field, value)}
              onSendTtn={(o) => void sendTtnLetter(o as never, String(o.ttn || '').trim())}
              onMakeTtn={(o) => setTtnFor(o as never)}
              onDropTtn={(o) => void cancelWaybill(o as never)}
              onCopy={(o) => void copyOrder(o as never)}
              onPrint={(o) => printPicked([o as never])}
              onDelete={(o) => void removeOrder(o as never)}
            />
          ) : (
          <>

          {/* НЕ «Виручка». Так було, і поруч, в «Аналітиці», під тим
              самим словом стояло інше число — менше на доставку й
              на незавершені замовлення. Два різні показники під
              одним іменем читаються як помилка в одному з них, і
              власник іде шукати, котрий бреше; не бреше жоден.

              Тут — усе, що має пройти через касу за цими
              замовленнями: разом із незавершеними й разом із
              доставкою, яку покупець платить нам, а ми
              перевізникові. Це не заробіток, і слово «виручка»
              лишається аналітиці. */}
          <div className="ao-sum">
            {/* «підпис: число» — так не треба узгоджувати число з
                іменником і зрозуміло, що саме показано. */}
            <span>
              Замовлень: <b>{stats.count}</b>
            </span>
            <span>
              Сума замовлень: <b>{fmt(stats.revenue)} грн</b>
              <i className="ao-sum__hint">без скасованих, із доставкою; закрите сертифікатом не входить</i>
            </span>
            <span>
              Середній чек: <b>{fmt(stats.avg)} грн</b>
            </span>
            <span>
              Одиниць товару: <b>{stats.units}</b>
            </span>
          </div>

          <BulkBar
            visible={visible.length}
            selected={selection.size}
            onSelectAll={(on) => setSelection(on ? new Set(visible.map((o) => o._id)) : new Set())}
            onBulkStatus={(id) => void onBulk(id)}
            onExport={() =>
              download(
                csvName(new Date()),
                exportCSV(exportList(list, selection), c, gifts),
                'text/csv;charset=utf-8'
              )
            }
            onPrint={() => printPicked(exportList(list, selection))}
            onClear={() => setSelection(new Set())}
          />


          {/* Смужка зліва фарбується статусом — в архіві саме він і
              потрібен оку. Тривога перевізника (u-1/u-2) цей колір
              перебиває: те, що горить, має лишатись помітним і
              серед виконаних. */}
          <div className="ao-list">
          {visible.length ? (
            visible.map((o) => (
              <div
                key={o._id}
                className={
                  'aq-item st-' +
                  (o.status || 'new') +
                  ' u-' +
                  (parcelForRow(o)?.tone ?? 0) +
                  (openId === o._id ? ' is-open' : '')
                }
              >
                <OrderRow
                  num={o.num || ''}
                  name={String((trustedOrder(o, gifts).customer as Record<string, unknown>)?.name ?? '')}
                  place={placeOf(o)}
                  badge={{ id: o.status || 'new', title: statusInfo(o.status || 'new').title }}
                  parcel={
                    o.pickup ? { text: 'Самовиніс', tone: 0 as const } : parcelForRow(o)
                  }
                  pay={payBadge(o)}
                  alarms={giftAlarms(o, gifts, twins)}
                  meta={shortWhen(o)}
                  sum={o.total || 0}
                  picked={selection.has(o._id)}
                  onPick={(on) =>
                    setSelection((sel) => {
                      const next = new Set(sel);
                      if (on) next.add(o._id);
                      else next.delete(o._id);
                      return next;
                    })
                  }
                  open={openId === o._id}
                  onToggle={() => setOpen(openId === o._id ? '' : o._id)}
                />

                {openId === o._id ? (
                  <div className="aq-details">
                    <OrderCard
                      o={o as never}
                      c={c}
                      embedded
                      parcel={tracked.get(String(o.ttn || '').trim())}
                      onStatus={(next) => void onStatus(o, next)}
                      onEdit={() => void editOrder(o)}
                      onField={(field, value) => void saveField(o, field, value)}
                      pay={payOf(o)}
                      onPayLink={() => void sendPayLink(o)}
                      onPayBack={() => void refund(o)}
                      onReceipt={() => void showReceipt(o)}
                      onSendReceipt={() => void mailReceipt(o)}
                      payTwice={doubleOf(o)}
                      onRefundDouble={() => void refundDouble(o)}
                      payMoney={moneyOf(o)}
                      onRefundExtra={() => void refundExtra(o)}
                      onFindPay={() => void findPayment(o)}
                      gifts={gifts}
                      twins={twins}
                      moneyBusy={moneyBusy}
                      onGiftBack={(n) => void giftBack(o, n)}
                      onGiftApply={() => void giftApply(o)}
                      onGiftTake={() => void giftTake(o)}
                      onGiftFree={() => void giftFree(o)}
                      onGiftDrop={() => void giftDrop(o)}
                      onGiftWrite={() => void giftWrite(o)}
                      onGiftPrice={() => void giftPrice(o, true)}
                      onGiftMail={() => void giftMail(o)}
                      onSendTtn={() => void sendTtnLetter(o, String(o.ttn || '').trim())}
                      onMakeTtn={() => setTtnFor(o)}
                      onDropTtn={() => void cancelWaybill(o)}
                      onCopy={() => void copyOrder(o)}
                      onPrint={() => printPicked([o])}
                      onDelete={() => void removeOrder(o)}
                    />
                  </div>
                ) : null}
              </div>
            ))
          ) : (
            /* Порожньо через фільтр і порожньо взагалі — різні речі,
               і підказка має бути різна */
            <div className="a-empty">
              {!orders.length
                ? 'Замовлень поки немає. Щойно покупець оформить кошик — воно зʼявиться тут.'
                : orders.length >= ORDERS_LIMIT
                  ? `Нічого не знайдено серед ${ORDERS_LIMIT} найновіших замовлень — саме стільки завантажується. Якщо шукаєте давнє, спробуйте точний номер, телефон або пошту.`
                  : 'За цими фільтрами нічого не знайдено. Спробуйте розширити період або скинути пошук.'}
            </div>
          )}
          </div>

          {list.length > visible.length ? (
            <button
              className="btn btn--ghost ao-more"
              type="button"
              onClick={() => setLimit((n) => n + PAGE_SIZE)}
            >
              Показати ще {Math.min(PAGE_SIZE, list.length - visible.length)} із{' '}
              {list.length - visible.length}
            </button>
          ) : list.length ? (
            /* «Показано всі» — обіцянка, яку ми не завжди можемо
               дотримати: з бази приїжджають лише ORDERS_LIMIT
               найновіших замовлень. Коли їх рівно стільки, за
               ними майже напевно є ще, і мовчати про це не можна —
               людина шукає старе замовлення й вирішує, що його не
               існує. */
            <p className="ao-note ao-count">
              {orders.length >= ORDERS_LIMIT
                ? `Показано ${list.length} із ${ORDERS_LIMIT} найновіших — старіші замовлення не завантажені`
                : `Показано всі ${list.length}`}
            </p>
          ) : null}
          </>
          )}
        </div>
      </div>
      {ttnFor ? (
        <TtnCreate
          /* Отримувача вікно бере один раз, коли відкрилось. Реєстр
             відповів пізніше — відкриваємо його наново. */
          key={ttnFor._id + (buyVerified(ttnFor, gifts) ? ':ok' : '')}
          order={trustedOrder(ttnFor, gifts)}
          warnings={[
            ...giftAlarms(ttnFor, gifts, twins).map((a) => a.text),
            ...[buyWarning(ttnFor, gifts)].filter(Boolean),
            ...(isGiftBuy(ttnFor) && !buyVerified(ttnFor, gifts)
              ? ['Отримувача не звірено з реєстром — він узятий із замовлення.']
              : [])
          ]}
          catalogue={c}
          cabinet={{ workerUrl: settings.workerUrl, adminKey: workerKey }}
          sender={{
            city: settings.npCity || '',
            cityRef: settings.npCityRef || '',
            warehouse: settings.npWarehouse || '',
            warehouseRef: settings.npWarehouseRef || ''
          }}
          weight={parcelWeight(
            c,
            /* Позиції замовлення мають той самий вигляд, що й
               рядки кошика, — вага рахується тим самим кодом. */
            ((ttnFor.items || []) as never[]).map((i) => i as never)
          )}
          description={settings.npDescription || 'Чоловіча білизна'}
          onSaveSender={(v) => {
            const d = db();
            setSettings((n) => ({
              ...n,
              npCity: v.city,
              npCityRef: v.cityRef,
              npWarehouse: v.warehouse,
              npWarehouseRef: v.warehouseRef
            }));
            /* Відділення відправлення міняють раз на рік, тож
               памʼятаємо його в налаштуваннях, а не питаємо
               щоразу. */
            if (d) void setDoc(doc(d, 'settings', 'notify'), {
              npCity: v.city, npCityRef: v.cityRef,
              npWarehouse: v.warehouse, npWarehouseRef: v.warehouseRef
            }, { merge: true });
          }}
          onDone={async (ttn, ref, declared, payer) => {
            const o = ttnFor;
            setTtnFor(null);
            // лист надішлемо наприкінці самі — інакше їх буде два
            await saveField(o, 'ttn', ttn, false);
            /* Ідентифікатор документа знадобиться, якщо накладну
               доведеться скасувати: видаляють саме за ним. */
            const d0 = db();
            if (d0) {
              void updateDoc(doc(d0, 'orders', o._id), {
                ...(ref ? { ttnRef: ref } : {}),
                /* Що саме пішло в накладну. Через тиждень
                   «скільки ми оголосили?» і «хто платить?» —
                   питання без відповіді, якщо їх ніде не
                   записати: у кабінеті перевізника вони є, але
                   поруч із замовленням їх немає. */
                ttnCost: Math.max(0, Math.round(declared)),
                ttnPayer: payer
              });
            }

            /* Далі — з ОНОВЛЕНОЮ копією замовлення. Зі старою
               перевірка не бачила щойно створеного номера й
               питала його вдруге, просто у вікні поверх щойно
               створеної накладної. */
            const fresh = { ...o, ttn } as AdminOrder;
            /* Накладна створена — але посилка ще на столі, її
               ніхто нікуди не повіз. Тому «Підготовка до
               відправлення», а не «Відправлено»: у «Відправлено»
               замовлення переведе сама Нова Пошта, коли справді
               візьме посилку.

               Виконане замовлення накладна не відкочує назад:
               для нього її створюють на обмін або дослання. */
            if (['new', 'confirmed'].includes(o.status || 'new')) {
              packedRef.current.add(o._id);
              await onStatus(fresh, 'packing');
            }

            /* І лист. Сам він не пішов би: зберігання надсилає
               його лише тоді, коли замовлення вже «Відправлено»,
               а в цю мить воно ще не було. */
            void sendTtnLetter(fresh, ttn);
            toast('Накладну ' + ttn + ' створено ✓', 'success');
          }}
          onClose={() => setTtnFor(null)}
        />
      ) : null}

      <ManualOrder
        open={manual !== undefined}
        order={manual ?? null}
        c={c}
        orders={orders}
        by={user.email ?? ''}
        onGift={(o, code) => void giftApply(o, code)}
        onGiftDrop={(o) => void giftDrop(o)}
        onSaved={(was, now) => {
          if (priceMoved(was, now, giftsRef.current)) void giftPrice(now);
        }}
        gifts={gifts}
        onClose={() => setManual(undefined)}
        onDone={() => setManual(undefined)}
      />

      <SettingsDialog
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        user={user.email ?? ''}
      />
    </>
  );
}
