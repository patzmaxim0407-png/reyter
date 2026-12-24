/* ============================================================
   REYTER — трекер Нової Пошти
   ------------------------------------------------------------
   Доти менеджер дізнавався про долю посилки з телефонного дзвінка
   покупця. Тепер про неї розповідає сам перевізник: де вона,
   скільки днів лежить у відділенні, чи не повертається назад.

   Метод відкритий — ключ не потрібен, як і в розрахунку
   вартості. Перевірено 11.08.2026: apiKey '' дає success: true.
   Ключ усе одно передаємо змінною: якщо колись його зроблять
   обовʼязковим, поміняється один рядок, а не вся адмінка.

   За один запит — до ста накладних. Це не наша обережність, а
   їхня межа: на сто першій сервер відповідає помилкою.

   Телефон отримувача передаємо завжди. Без нього перевізник
   ховає частину полів і дописує в попередження, що для повної
   картки потрібен номер — а нам потрібна саме повна.
   ============================================================ */

const NP_URL = 'https://api.novaposhta.ua/v2.0/json/';
const KEY = '';
/** Межа перевізника на один запит. */
const BATCH = 100;

/** Що саме зараз із посилкою — рівно те, що потрібно менеджеру. */
export interface Parcel {
  ttn: string;
  /** Код стану від перевізника. */
  code: string;
  /** Його ж словами. */
  status: string;
  /** Коли отримали (порожньо, доки не отримали). */
  gotAt: string;
  /** Скільки днів лежить у відділенні; 0 — ще не доїхала. */
  waiting: number;
  /** Відділення, де лежить або куди прямує. */
  place: string;
  /** Гроші, які перевізник поверне за післяплатою. */
  backMoney: number;
  /** Коли перевізник обіцяє доставити. */
  scheduled: string;
  /** Місто отримувача. */
  city: string;
  /** Коли накладну створено. */
  createdAt: string;
  /** Ідентифікатор документа в кабінеті — за ним його й видаляють. */
  ref: string;
  /** Є лише тоді, коли перевізник накладну вже забув і показуємо
   *  збережене: коли ми це записали. */
  remembered?: string;
}

/* ---------- Що означають коди ----------
   Перелік не вигаданий: узятий із документації перевізника.
   Нас цікавлять не всі, а ті, від яких залежить дія менеджера,
   тому решта злипається в «у дорозі». */

export type ParcelState =
  | 'missing' // номер не знайдено — найчастіше помилка в цифрах
  | 'created' // накладну оформили, посилку ще не здали
  | 'moving' // їде
  | 'waiting' // прибула у відділення, лежить
  | 'received'
  | 'refused' // не забрали, повертається відправнику
  | 'returned'; // повернулась до нас

const CODES: Record<string, ParcelState> = {
  '1': 'created',
  /* Код 2 — «Видалено»: накладну скасували в кабінеті, а не
     покупець відмовився від посилки. */
  '2': 'missing',
  '3': 'missing',
  '4': 'moving',
  '41': 'moving',
  '5': 'moving',
  '6': 'moving',
  '7': 'waiting',
  '8': 'waiting',
  '9': 'received',
  '10': 'received',
  '11': 'received',
  '12': 'moving',
  '101': 'moving',
  '102': 'refused',
  '103': 'refused',
  '104': 'moving',
  '105': 'refused',
  /* 106 — «Одержано і створено накладну зворотної доставки»:
     посилку ЗАБРАЛИ, а назад їдуть гроші за післяплатою. Це
     доставка, а не повернення — інакше замовлення з післяплатою
     не закривалося б ніколи. */
  '106': 'received',
  '111': 'refused',
  '112': 'refused'
};

export function parcelState(code?: string | null): ParcelState {
  return CODES[String(code || '')] || 'moving';
}

/** Підпис для менеджера — коротко й дієсловом, а не кодом. */
export function label(parcel: Parcel): string {
  switch (parcelState(parcel.code)) {
    case 'missing':
      return 'Номер не знайдено';
    case 'created':
      return 'Накладну створено — посилку ще не здано';
    case 'waiting':
      return parcel.waiting > 0 ? 'У відділенні ' + parcel.waiting + ' дн.' : 'Прибула у відділення';
    case 'received':
      return 'Отримано';
    case 'refused':
      return 'Не забрали — повертається';
    case 'returned':
      return 'Повернулась до нас';
    default:
      return parcel.status || 'У дорозі';
  }
}

/** Те саме, але для рядка списку: там колонка вузька, а підпис
 *  на пів речення розпихає сусідні й ховає адресу під три
 *  крапки. Розлогий текст лишається в картці й у підказці. */
export function shortLabel(parcel: Parcel): string {
  switch (parcelState(parcel.code)) {
    case 'missing':
      return 'Номера немає';
    case 'created':
      return 'Ще не здано';
    case 'waiting':
      return parcel.waiting > 0 ? 'У відділенні ' + parcel.waiting + ' дн.' : 'У відділенні';
    case 'received':
      return 'Отримано';
    case 'refused':
      return 'Повертається';
    case 'returned':
      return 'Повернулась';
    default:
      return 'У дорозі';
  }
}

/** Дату перевізник віддає то через дефіс, то через крапку, ще й
 *  із секундами: «10-08-2026 20:11:35» і «11.08.2026 10:32:23» в
 *  одному й тому самому записі. Секунди менеджерові ні до чого, а
 *  два різні написання поруч виглядають як помилка. */
export function whenText(value?: string | null): string {
  const s = String(value || '').trim();
  if (!s) return '';
  const m = /^(\d{2})[.\-/](\d{2})[.\-/](\d{4})(?:[ T](\d{2}):(\d{2}))?/.exec(s);
  if (!m) return s;
  return m[1] + '.' + m[2] + '.' + m[3] + (m[4] ? ', ' + m[4] + ':' + m[5] : '');
}

/** Наскільки це терміново: 0 — усе гаразд, 2 — треба реагувати. */
export function alarm(parcel: Parcel, WARN_AT = 3, ALARM_AT = 5): 0 | 1 | 2 {
  const s = parcelState(parcel.code);
  if (s === 'missing' || s === 'refused' || s === 'returned') return 2;
  if (s === 'waiting') {
    if (parcel.waiting >= ALARM_AT) return 2;
    if (parcel.waiting >= WARN_AT) return 1;
  }
  if (s === 'created') return 1; // накладна є, а посилки перевізник не бачить
  return 0;
}

/** Чи посилка вже не в нас: перевізник її прийняв — везе, вона
 *  лежить у відділенні, її отримали чи вона повертається.
 *
 *  Порожній код — не «ні», а «не знаємо»: трекер міг не
 *  відповісти. Тому тут саме false, і жоден замок на цьому не
 *  тримається: краще дозволити зайве, ніж замкнути картку через
 *  мовчання чужого сервера. */
export function carrierHasIt(parcel?: { code?: string | null } | null): boolean {
  const code = String(parcel?.code || '').trim();
  if (!code) return false;
  const s = parcelState(code);
  return s !== 'created' && s !== 'missing';
}

/** Куди рухається замовлення за словами перевізника: 'shipped' —
 *  посилка вже в руках Нової Пошти, 'done' — її забрали.
 *  null — статус міняти не можна: або нічого не сталося, або
 *  сталося те, у чому має розібратись людина (повернення,
 *  помилковий номер). */
export function statusFromTracker(parcel: Parcel): 'shipped' | 'done' | null {
  const s = parcelState(parcel.code);
  if (s === 'received') return 'done';
  if (s === 'moving' || s === 'waiting') return 'shipped';
  return null;
}

/* ---------- Памʼять трекера ----------
   Перевізник памʼятає накладну близько трьох місяців, а далі на
   будь-який запит відповідає кодом 3 «Номер не знайдено» — навіть
   про посилку, яку давно забрали. Перевірено 15.11.2026: серпнева
   накладна, яка в серпні читалась повністю, разом із відділенням,
   тепер «не знайдена». Того ж дня сім виконаних серпневих
   замовлень разом упали в «Повернення й помилки».

   Тому останнє, що перевізник сказав про посилку, лежить у самому
   замовленні (np), а кожна зміна стану — у його історії (npLog).
   Поки перевізник накладну знає, головне — його свіже слово;
   коли забуде, картка покаже те, що він казав востаннє. */

/** Останні слова перевізника про посилку, записані в замовлення. */
export interface SavedParcel extends Parcel {
  /** Коли ми це записали. */
  savedAt: string;
}

/** Один крок історії: стан змінився — записали, на що й коли. */
export interface ParcelStep {
  code: string;
  status: string;
  /** Коли ми зміну помітили. */
  at: string;
  /** Час самого перевізника, якщо він його дає: коли створили
   *  накладну, коли забрали. Помітити зміну ми могли й пізніше —
   *  скажімо, коли адмінку відкрили наступного ранку. */
  when: string;
}

/** Скільки кроків історії тримати. Звичайна дорога — п'ять-сім. */
const LOG_MAX = 20;

const digits = (ttn?: string | null) => String(ttn || '').replace(/\D/g, '');

/** Чи сказав перевізник щось про саму посилку. Код 3 — не про
 *  посилку, а про його памʼять: накладної він не знає. */
function speaks(p?: Parcel | null): p is Parcel {
  return !!p && !!p.code && p.code !== '3';
}

/** Що знаємо про посилку: свіже слово перевізника, а якщо він
 *  накладну вже забув або цього разу не відповів — те, що він
 *  казав востаннє. Збережене від іншої накладної не годиться:
 *  номер могли замінити. */
export function knownParcel(
  ttn: string | null | undefined,
  live: Parcel | null | undefined,
  saved: SavedParcel | null | undefined
): Parcel | null {
  if (speaks(live)) return live;
  if (saved && saved.code && saved.ttn === digits(ttn)) {
    const { savedAt, ...p } = saved;
    return { ...p, remembered: savedAt };
  }
  return live || null;
}

/** Чи вже все скінчилось: посилку забрали, і відтоді тиждень
 *  нічого не мінялось. Такі накладні можна більше не питати —
 *  місце в запиті потрібніше тим, що їдуть. Тиждень — бо після
 *  «Отримано» з післяплатою ще приходить «гроші видано». */
export function settled(
  ttn: string | null | undefined,
  saved: SavedParcel | null | undefined,
  now: Date = new Date()
): boolean {
  if (!saved || saved.ttn !== digits(ttn) || parcelState(saved.code) !== 'received') return false;
  const at = new Date(saved.savedAt).getTime();
  return !Number.isNaN(at) && now.getTime() - at > 7 * 86_400_000;
}

/** Що дописати в замовлення після відповіді перевізника. null —
 *  нового нічого, писати в базу не треба. Кількість днів у
 *  відділенні росте щодня сама, тож за зміну її не вважаємо:
 *  інакше кожна посилка, що лежить, писалась би раз на добу. */
export function remember(
  saved: SavedParcel | null | undefined,
  log: ParcelStep[] | null | undefined,
  live: Parcel | null | undefined,
  now: Date = new Date()
): { np: SavedParcel; npLog: ParcelStep[] } | null {
  if (!speaks(live) || !live.ttn) return null;
  const same = !!saved && saved.ttn === live.ttn;
  const sig = (p: Parcel) =>
    [p.code, p.status, p.gotAt, p.place, p.city, p.createdAt, p.scheduled, p.backMoney, p.ref].join('|');
  if (same && sig(saved) === sig(live)) return null;

  const at = now.toISOString();
  /* Нова накладна — нова історія: стара була про іншу посилку. */
  const prev = same ? log || [] : [];
  const last = prev[prev.length - 1];
  const state = parcelState(live.code);
  const steps =
    last && last.code === live.code
      ? prev
      : [
          ...prev,
          {
            code: live.code,
            status: live.status,
            at,
            when: state === 'received' ? live.gotAt : state === 'created' ? live.createdAt : ''
          }
        ].slice(-LOG_MAX);

  /* Поле за полем, а не розгортанням: у базу не має потрапити
     нічого зайвого, а undefined Firestore взагалі не приймає. */
  const np: SavedParcel = {
    ttn: live.ttn,
    code: live.code,
    status: live.status,
    gotAt: live.gotAt,
    waiting: live.waiting,
    place: live.place,
    backMoney: live.backMoney,
    scheduled: live.scheduled,
    city: live.city,
    createdAt: live.createdAt,
    ref: live.ref,
    savedAt: at
  };
  return { np, npLog: steps };
}

/* ---------- Запит ---------- */

interface Row {
  Number?: string;
  StatusCode?: string;
  Status?: string;
  RecipientDateTime?: string;
  RefEW?: string;
  WarehouseRecipient?: string;
  WarehouseRecipientAddress?: string;
  CityRecipient?: string;
  DateFirstDayStorage?: string;
  ScheduledDeliveryDate?: string;
  ActualDeliveryDate?: string;
  DateCreated?: string;
  StorageAmount?: string | number;
  BackwardDeliverySubTypesActions?: unknown;
  RedeliverySum?: string | number;
}

function daysSince(since?: string | null, now = new Date()): number {
  const s = String(since || '').trim();
  if (!s) return 0;
  /* Перевізник віддає дати трьома різними способами в одній і
     тій самій відповіді: «10-08-2026 20:11:35», «11.08.2026
     10:32:23» і «2026-08-11 08:13:00». Розбираємо всі три —
     інакше «лежить пʼятий день» тихо виходило б нулем, і смуга,
     заради якої все це затівалось, ніколи б не спрацювала. */
  const m = s.match(/^(\d{2})[.\-](\d{2})[.\-](\d{4})/);
  const d = m ? new Date(+m[3], +m[2] - 1, +m[1]) : new Date(s.replace(' ', 'T'));
  if (Number.isNaN(d.getTime())) return 0;
  const diff = Math.floor((now.getTime() - d.getTime()) / 86_400_000);
  return diff > 0 ? diff : 0;
}

async function batch(items: { ttn: string; phone?: string }[]): Promise<Parcel[]> {
  const res = await fetch(NP_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      apiKey: KEY,
      modelName: 'TrackingDocument',
      calledMethod: 'getStatusDocuments',
      methodProperties: {
        Documents: items.map((x) => ({
          DocumentNumber: x.ttn,
          Phone: String(x.phone || '').replace(/\D/g, '')
        }))
      }
    })
  });
  const json = (await res.json()) as { success?: boolean; data?: Row[] };
  if (!json.success || !Array.isArray(json.data)) return [];

  return json.data.map((r) => ({
    ttn: String(r.Number || ''),
    code: String(r.StatusCode || ''),
    status: String(r.Status || ''),
    gotAt: String(r.RecipientDateTime || ''),
    waiting: daysSince(r.DateFirstDayStorage),
    place: String(r.WarehouseRecipient || r.WarehouseRecipientAddress || ''),
    backMoney: Number(r.RedeliverySum) || 0,
    scheduled: String(r.ScheduledDeliveryDate || ''),
    city: String(r.CityRecipient || ''),
    createdAt: String(r.DateCreated || ''),
    ref: String(r.RefEW || '')
  }));
}

/** Стан посилок за номерами. Порожні номери відсіюємо тут, щоб
 *  кожне місце виклику не робило це саме. */
export async function trackAll(
  items: { ttn?: string | null; phone?: string | null }[]
): Promise<Map<string, Parcel>> {
  const list = items
    /* Номер із пробілами перевізник не знаходить, а замовлення
       після цього вічно висить «у дорозі». Лишаємо самі цифри. */
    .map((x) => ({ ttn: String(x.ttn || '').replace(/\D/g, ''), phone: String(x.phone || '') }))
    .filter((x) => x.ttn.length >= 8);

  const out = new Map<string, Parcel>();
  if (!list.length) return out;

  for (let i = 0; i < list.length; i += BATCH) {
    try {
      const rows = await batch(list.slice(i, i + BATCH));
      for (const row of rows) if (row.ttn) out.set(row.ttn, row);
    } catch {
      /* мережа підвела — покажемо те, що вже знаємо */
    }
  }
  return out;
}

/* ============================================================
   КАБІНЕТ ДОГОВОРУ
   ------------------------------------------------------------
   Відстеження відкрите й ключа не потребує, а от створення
   накладної списує гроші з рахунку — і ключ від кабінету дає
   право це робити. У браузер він не потрапляє: адмінка віддає
   свою збірку будь-кому, хто відкриє її адресу.

   Тому всі такі запити йдуть через воркер сповіщень: ключ лежить
   там, поруч із ключем пошти й токеном Telegram, і воркер
   пропускає лише ті методи, які потрібні для накладної.
   ============================================================ */

export interface Cabinet {
  workerUrl?: string;
  adminKey?: string;
}

export async function npCall<T = Record<string, unknown>>(
  cab: Cabinet | null,
  model: string,
  method: string,
  props: Record<string, unknown> = {}
): Promise<{ ok: boolean; data: T[]; error: string }> {
  const url = String(cab?.workerUrl || '').trim().replace(/\/+$/, '');
  if (!url) return { ok: false, data: [], error: 'не вказано адресу Worker у налаштуваннях' };
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      /* Ключ підрізаємо: при копіюванні з панелі Cloudflare до
         нього легко чіпляється пробіл або перенос рядка, а
         порівняння у воркері точне — і виходить «ключ не
         збігається» там, де насправді збігається. */
      body: JSON.stringify({
        type: 'np',
        key: String(cab?.adminKey || '').trim(),
        model,
        method,
        props
      })
    });
    const d = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      data?: T[];
      error?: string;
    };
    const err = d.error || (d.ok ? '' : 'воркер відповів кодом ' + res.status);
    return { ok: !!d.ok, data: d.data || [], error: explain(err) };
  } catch {
    return { ok: false, data: [], error: 'не вдалося звʼязатися з воркером' };
  }
}

/* Воркер старої версії не знає типу «np» і провалює запит у гілку
   замовлення — звідти й береться «Порожнє замовлення». Сказати
   про це прямо дешевше, ніж дати менеджеру гадати над відповіддю,
   яка до накладної не має жодного стосунку. */
function explain(err: string): string {
  if (/порожнє замовлення/i.test(err)) {
    return 'воркер сповіщень ще не оновлено — викладіть його командою npx wrangler deploy із теки worker';
  }
  if (/NP_KEY/i.test(err)) {
    return 'у воркері не задано ключ кабінету Нової Пошти (NP_KEY) — додайте його як Secret і натисніть Deploy';
  }
  if (/ключ адміністратора/i.test(err)) {
    return 'ключ адміністратора не збігається з ADMIN_KEY у воркері — перевірте його в налаштуваннях';
  }
  return err;
}

/** Хто відправник за договором: контрагент і контактна особа.
 *  Їх у договорі зазвичай по одному, тож не питаємо — беремо. */
export async function senderFromContract(cab: Cabinet | null): Promise<
  { ok: true; ref: string; contact: string; phone: string; name: string } | { ok: false; error: string }
> {
  const party = await npCall<{ Ref?: string; Description?: string }>(
    cab, 'Counterparty', 'getCounterparties', { CounterpartyProperty: 'Sender', Page: '1' }
  );
  if (!party.ok || !party.data.length) return { ok: false, error: party.error || 'у договорі немає відправника' };
  const ref = String(party.data[0].Ref || '');

  const o = await npCall<{ Ref?: string; Phones?: string; Description?: string }>(
    cab, 'Counterparty', 'getCounterpartyContactPersons', { Ref: ref, Page: '1' }
  );
  if (!o.ok || !o.data.length) return { ok: false, error: o.error || 'у відправника немає контактної особи' };

  return {
    ok: true,
    ref,
    contact: String(o.data[0].Ref || ''),
    phone: String(o.data[0].Phones || ''),
    name: String(party.data[0].Description || '')
  };
}

export interface NewWaybill {
  /** Місто й відділення відправника — з налаштувань магазину. */
  citySender: string;
  senderWarehouse: string;
  /** Кому. */
  name: string;
  phone: string;
  cityRecipient: string;
  warehouseRecipient: string;
  /** Що всередині й скільки важить. */
  description: string;
  weight: number;
  cost: number;
  seats: number;
  /** Хто платить за доставку: 'Sender' або 'Recipient'. */
  payer: 'Sender' | 'Recipient';
  /** Габарити місця, см. Без них договір накладну не приймає. */
  box?: { length: number; width: number; height: number };
  /** Отримувач забирає з поштомата, а не з відділення. */
  postomat?: boolean;
  /** Посилання на місто й відділення із замовлення. Якщо вони є,
   *  назви беруться з довідника перевізника, а не з тексту
   *  адреси: для сіл текст його не влаштовує. */
  cityRef?: string;
  branchRef?: string;
  /** Скільки повернути грошей за післяплатою; 0 — без неї. */
  backMoney?: number;
}

/** Відділення так, як його називає сам перевізник.
 *
 *  НАВІЩО ЦЕЙ ЗАПИТ. Накладна оформлюється «новою адресою»: ми
 *  не заводимо отримувача контрагентом, а даємо перевізникові
 *  назву міста, номер відділення й телефон — і він створює все
 *  сам. Дешево й чисто, але назву він шукає по своєму довіднику.
 *
 *  Для міста цього досить, а для села — ні. «Поляниць» в Україні
 *  кілька, і на саму назву перевізник відповідає одразу чотирма
 *  відмовами: область не обрано, місто хибне, отримувача не
 *  створено, поштомата не знайдено. Виглядає як поломка, а
 *  насправді він просто не знає, котре село мається на увазі.
 *
 *  Замовлення ж зберігає ПОСИЛАННЯ на місто й відділення — ті
 *  самі, за якими рахувалась доставка в кошику. За ними питаємо
 *  довідник і беремо звідти назви його ж словами: область,
 *  населений пункт, номер. Далі помилятися вже нема в чому. */
export interface NpPlace {
  cityName: string;
  area: string;
  regions: string;
  number: string;
  postomat: boolean;
}

export async function placeByRef(
  cab: Cabinet | null,
  cityRef: string,
  branchRef: string,
  /** Номер відділення — щоб не гортати весь довідник міста. */
  hint = ''
): Promise<NpPlace | null> {
  if (!cityRef || !branchRef) return null;

  type Row = {
    Ref?: string;
    Number?: string;
    CategoryOfWarehouse?: string;
    CityDescription?: string;
    SettlementDescription?: string;
    SettlementAreaDescription?: string;
    SettlementRegionsDescription?: string;
  };

  const find = async (props: Record<string, string>) => {
    const res = await npCall<Row>(cab, 'AddressGeneral', 'getWarehouses', { CityRef: cityRef, Page: '1', ...props });
    return res.ok ? res.data.find((w) => String(w.Ref || '') === branchRef) || null : null;
  };

  /* У великому місті відділень більше, ніж влазить в одну
     сторінку, тож спершу звужуємо пошук номером — саме так шукає
     і покупець у кошику. Не знайшлось — беремо перелік цілком:
     у селі він короткий, а саме село нас і цікавить. */
  const row =
    (hint ? await find({ FindByString: hint, Limit: '50' }) : null) || (await find({ Limit: '500' }));
  if (!row) return null;

  return {
    cityName: String(row.SettlementDescription || row.CityDescription || ''),
    area: String(row.SettlementAreaDescription || ''),
    regions: String(row.SettlementRegionsDescription || ''),
    number: String(row.Number || ''),
    postomat: String(row.CategoryOfWarehouse || '') === 'Postomat'
  };
}

/** Чи посилання веде туди ж, що й текст адреси. */
export function placeMatches(place: NpPlace, city: string, number: string): boolean {
  return place.number === number && city.toLowerCase().includes(place.cityName.toLowerCase());
}

/** Створити накладну. Повертає її номер. */
export async function createWaybill(
  cab: Cabinet | null,
  n: NewWaybill
): Promise<{ ok: true; ttn: string; ref: string } | { ok: false; error: string }> {
  const sender = await senderFromContract(cab);
  if (!sender.ok) return { ok: false, error: sender.error };

  const box = n.box || { length: 30, width: 20, height: 10 };

  /* Назви — словами самого перевізника, коли є за чим питати.
     Не вийшло спитати — лишаємось із тим, що записано в
     замовленні: для міст цього вистачає, і краще спробувати
     створити накладну, ніж не створити зовсім. */
  const place = await placeByRef(cab, n.cityRef || '', n.branchRef || '', n.warehouseRecipient);
  const cityName = place?.cityName || n.cityRecipient;
  const addressName = place?.number || n.warehouseRecipient;
  const postomat = place ? place.postomat : !!n.postomat;

  const props: Record<string, unknown> = {
    NewAddress: '1',
    PayerType: n.payer,
    PaymentMethod: 'Cash',
    CargoType: 'Parcel',
    /* Вага в кілограмах; менше 0,1 перевізник не приймає. */
    Weight: String(Math.max(0.1, n.weight)),
    /* Поштомат — окремий тип послуги. З «відділення–відділення»
       перевізник посилку в поштомат не оформить. */
    ServiceType: postomat ? 'WarehousePostomat' : 'WarehouseWarehouse',
    SeatsAmount: String(Math.max(1, n.seats || 1)),
    Description: n.description.slice(0, 100),
    Cost: String(Math.max(1, Math.round(n.cost))),
    CitySender: n.citySender,
    Sender: sender.ref,
    SenderAddress: n.senderWarehouse,
    ContactSender: sender.contact,
    SendersPhone: sender.phone,
    /* Отримувача не заводимо контрагентом: за NewAddress перевізник
       створює його сам із назви міста, номера відділення й
       телефону. Інакше на кожне замовлення в кабінеті осідав би
       новий контрагент, і довідник за місяць став би непридатним. */
    RecipientCityName: cityName,
    RecipientAddressName: addressName,
    RecipientName: n.name,
    RecipientType: 'PrivatePerson',
    RecipientsPhone: String(n.phone || '').replace(/\D/g, ''),
    DateTime: todayStr(),
    /* Габарити місця. Перевізник вимагає їх окремо від ваги —
       «param OptionsSeat required», — бо за обʼємом він рахує
       свою вагу й може взяти більшу з двох. Розміри ті самі, що
       й у розрахунку доставки на сайті: одна коробка, одні
       числа. */
    OptionsSeat: [
      {
        volumetricVolume: String(volume(box)),
        volumetricWidth: String(box.width),
        volumetricLength: String(box.length),
        volumetricHeight: String(box.height),
        weight: String(Math.max(0.1, n.weight))
      }
    ]
  };

  /* Область і район — саме їх бракувало селам. Порожніми не
     передаємо: у місті вони зайві, а зайве поле перевізник теж
     уміє не зрозуміти. */
  if (place?.area) props.RecipientArea = place.area;
  if (place?.regions) props.RecipientAreaRegions = place.regions;

  if (n.backMoney && n.backMoney > 0) {
    props.BackwardDeliveryData = [
      { PayerType: 'Recipient', CargoType: 'Money', RedeliveryString: String(Math.round(n.backMoney)) }
    ];
  }

  const res = await npCall<{ IntDocNumber?: string; Ref?: string }>(
    cab, 'InternetDocument', 'save', props
  );
  if (!res.ok || !res.data.length) return { ok: false, error: res.error || 'перевізник не створив накладну' };

  const ttn = String(res.data[0].IntDocNumber || '');
  if (!ttn) return { ok: false, error: 'перевізник не повернув номер накладної' };
  return { ok: true, ttn, ref: String(res.data[0].Ref || '') };
}

/** Обʼєм коробки в кубометрах — саме в них його чекають. */
function volume(b: { length: number; width: number; height: number }): number {
  return Math.round(((b.length * b.width * b.height) / 1_000_000) * 10_000) / 10_000;
}

/** Скасувати накладну. Перевізник дозволяє це, доки посилку не
 *  прийняли у відділенні — далі вона вже їде, і скасувати нічого.
 *
 *  Видаляють за ідентифікатором документа, а не за номером. Якщо
 *  ідентифікатора немає (накладну вписали руками або створили до
 *  того, як ми почали його зберігати) — беремо з відстеження:
 *  воно віддає його полем RefEW. */
export async function deleteWaybill(
  cab: Cabinet | null,
  ttn: string,
  ref?: string | null
): Promise<{ ok: true } | { ok: false; error: string }> {
  let docRef = String(ref || '').trim();

  if (!docRef) {
    const found = await trackAll([{ ttn }]);
    docRef = found.get(String(ttn).trim())?.ref || '';
  }
  if (!docRef) {
    return { ok: false, error: 'перевізник не знає такої накладної — можливо, її вже видалено' };
  }

  const res = await npCall(cab, 'InternetDocument', 'delete', { DocumentRefs: [docRef] });
  if (!res.ok) return { ok: false, error: res.error || 'перевізник не видалив накладну' };
  return { ok: true };
}

/** Дата у вигляді, якого чекає перевізник: 11.08.2026 */
function todayStr(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return p(d.getDate()) + '.' + p(d.getMonth() + 1) + '.' + d.getFullYear();
}
