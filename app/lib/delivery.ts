/* ============================================================
   REYTER — вартість доставки
   ------------------------------------------------------------
   Два перевізники, дві різні системи, спільне правило: покупець
   має побачити число ще до того, як натисне «Підтвердити».

   • Нова Пошта по Україні — метод getDocumentPrice того самого
     API, з якого сайт уже бере міста й відділення. Ключ не
     потрібен: розрахунок відкритий так само, як адресні методи.
     Перевірено 11.08.2026: Київ→Львів, 0,5 кг, оголошена 500 —
     90 грн, копійка в копійку з опублікованим прайсом.

   • Nova Post за кордон — окрема система: старе API міжнародку
     рахувати не вміє взагалі, параметр країни воно мовчки
     ігнорує. Рахуємо тим самим відкритим калькулятором, що
     працює на сайті перевізника. Перевірено того ж дня:
     Київ→Варшава 540 грн, Київ→Берлін 860 грн.

   Обидва запити можуть не відповісти — мережа, ліміт, зміна на
   боці перевізника. Тому під кожним лежить таблиця тарифів, і
   рядок доставки не зникає ніколи: він просто стає «орієнтовно».

   ЩО ВАЖЛИВО ЗНАТИ ПРО ЦІНИ. По Україні тариф до 2 кг плаский —
   0,1 кг і 2 кг коштують однаково, тож похибка у вазі нам не
   шкодить. За кордоном навпаки: ціну робить обʼєм, а не вага.
   Ті самі 0,5 кг у коробці 20×30×10 см до Німеччини — 860 грн,
   а в коробці 40×60×30 см — уже 2550. Звідси й точні розміри
   пакунка нижче: змінювати їх наосліп не можна.
   ============================================================ */

import type { CarrierId } from './address';
import { FREE_DELIVERY_FROM, getProduct, type Catalogue } from './catalog';
import type { CartLine } from './types';

/* ---------- Сталі магазину ---------- */

/** Місто, з якого REYTER відправляє (Київ). */
const SENDER_NP = '8d5a980d-391c-11dd-90d9-001a92567626';
/** Він же в довіднику міжнародного калькулятора. */
const SENDER_INTL = 118064;

/** Пакунок: мала коробка, вага з запасом. */
const PARCEL = { weight: 0.5, length: 30, width: 20, height: 10 };

/* Категорії, на які поширюється безкоштовна доставка. Обіцянка в
   рухомому рядку — «на білизну по Україні», тож домашній одяг
   (свічки, дифузори) і сорочки сюди не входять. Список навмисно
   в коді, а не в базі: він міняється разом із асортиментом, і
   мовчазна зміна тут коштувала б грошей. */
export const UNDERWEAR = [
  'boxers',
  'briefs',
  'slips',
  'jocks',
  'ribbed',
  'royal',
  'sets',
  'tanks',
  /* Плавки власник рахує білизною — і має рацію: для покупця це
     та сама категорія, що й труси, а не «пляжний одяг». */
  'swim'
];

/* ---------- Що показуємо ---------- */

export interface Quote {
  /** Скільки коштує доставка, грн. */
  cost: number;
  /** Спрацював поріг безкоштовної. */
  free: boolean;
  /** Рахували таблицею, а не в перевізника, — число приблизне. */
  estimate: boolean;
  /** Перевізник ще не знає, куди везти: бракує міста чи країни. */
  unknown: boolean;
}

const UNKNOWN_QUOTE: Quote = { cost: 0, free: false, estimate: false, unknown: true };

/* Позиції приходять аргументом, а не читаються з кошика: той
   живе в сховищі браузера, і модуль, який туди лізе, неможливо
   ні перевірити, ні порахувати на сервері. */

/** Сума позицій, на які діє безкоштовна доставка. */
export function underwearSum(c: Catalogue, lines: CartLine[]): number {
  return lines.reduce((s, i) => {
    const p = getProduct(c, i.id);
    if (!p || !UNDERWEAR.includes(String(p.category))) return s;
    return s + p.price * i.qty;
  }, 0);
}

/** Чи дотягнув кошик до безкоштовної доставки по Україні.
 *
 *  Поріг задає магазин у налаштуваннях і їде разом із каталогом;
 *  без нього — число з коду. Передавати його ЯВНО важливо: інакше
 *  кошик рахував би за одним числом, а картка товару обіцяла інше. */
export function freeReached(sum: number, from = FREE_DELIVERY_FROM): boolean {
  return sum >= from;
}

/** Скільки ще додати білизни до безкоштовної доставки. */
export function freeLeft(sum: number, from = FREE_DELIVERY_FROM): number {
  return Math.max(0, from - sum);
}

/* ---------- Нова Пошта, Україна ---------- */

const NP_URL = 'https://api.novaposhta.ua/v2.0/json/';

/* Тариф на випадок, коли перевізник не відповів. Числа з
   опублікованої сітки, чинної з 13.04.2026: мала посилка до 2 кг —
   90 грн, поштомат дорожчий на 10, страхування 0,5% від суми
   понад 500. Село дорожче ще на 30, але чи село це — з боку
   сайту не видно, тому не вгадуємо: краще показати менше й
   написати «орієнтовно», ніж вигадати надбавку. */
function tableNp(declaredCost: number, postomat: boolean): number {
  const base = 90 + (postomat ? 10 : 0);
  const insurance = declaredCost > 500 ? Math.round((declaredCost - 500) * 0.005) : 0;
  return base + insurance;
}

async function priceNp(cityRef: string, declaredCost: number, postomat: boolean): Promise<number | null> {
  try {
    const res = await fetch(NP_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        apiKey: '',
        modelName: 'InternetDocument',
        calledMethod: 'getDocumentPrice',
        methodProperties: {
          CitySender: SENDER_NP,
          CityRecipient: cityRef,
          Weight: String(PARCEL.weight),
          ServiceType: postomat ? 'WarehousePostomat' : 'WarehouseWarehouse',
          Cost: String(Math.max(300, Math.round(declaredCost))),
          CargoType: 'Parcel',
          SeatsAmount: '1'
        }
      })
    });
    const json = (await res.json()) as { success?: boolean; data?: { Cost?: number }[] };
    const cost = json?.data?.[0]?.Cost;
    /* Перевізник іноді відповідає копійками — 94,4 грн. У
       відділенні з покупця однаково візьмуть гривнями, а «94,4»
       в підсумку виглядає як помилка рахунку. Округлюємо вгору:
       краще пообіцяти на копійку більше, ніж здивувати на касі. */
    return json.success && typeof cost === 'number' && cost > 0 ? Math.ceil(cost) : null;
  } catch {
    return null;
  }
}

/* ---------- Nova Post, за кордон ---------- */

const NP_INTL = 'https://api.novapost.com/ui/site/v.1.0';

/* Нижні межі з офіційної сторінки тарифів — на випадок, коли
   калькулятор мовчить. Це саме «від», тому поруч завжди має
   стояти слово «орієнтовно». */
const EUROPE = ['PL','DE','CZ','SK','HU','RO','BG','AT','IT','ES','PT','FR','NL','BE','LU','DK','SE','NO','FI','EE','LV','LT','IE','GB','CH','GR','HR','SI','RS','MD','ME','MK','AL','BA','IS','CY','MT'];
function tableIntl(country: string): number {
  if (EUROPE.includes(country)) return 385;
  if (country === 'CN' || country === 'HK') return 2035;
  return 2145;
}

/** Місто в довіднику перевізника. Шукає латинкою, тож кирилиця
 *  тут не спрацює — і це не поламка, а межа їхнього довідника. */
async function intlCityId(country: string, name: string): Promise<number | null> {
  try {
    const url = `${NP_INTL}/settlements?countryCode=${encodeURIComponent(country)}&search=${encodeURIComponent(name)}&limit=1`;
    const json = (await (await fetch(url)).json()) as { items?: { id?: number }[] };
    return json?.items?.[0]?.id ?? null;
  } catch {
    return null;
  }
}

async function priceIntl(
  country: string,
  settlementId: number,
  declaredCost: number,
  deliveryType: string,
  weightText?: number
): Promise<number | null> {
  try {
    const res = await fetch(`${NP_INTL}/shipments/delivery-calculations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sender: { countryCode: 'UA', settlementId: SENDER_INTL, deliveryType: 'branch' },
        recipient: { countryCode: country, settlementId, deliveryType: deliveryType },
        parcels: [
          {
            cargoCategory: 'parcel',
            insuranceCost: Math.max(300, Math.round(declaredCost)),
            // калькулятор чекає грами й міліметри
            // грами, і перевізник округлює їх до десятків униз
            actualWeight: Math.round((weightText || PARCEL.weight) * 100) * 10,
            length: PARCEL.length * 10,
            width: PARCEL.width * 10,
            height: PARCEL.height * 10
          }
        ]
      })
    });
    const json = (await res.json()) as { services?: { cost?: number }[] };
    if (!Array.isArray(json?.services) || !json.services.length) return null;
    /* Сума всіх послуг, а не лише перевезення: до ціни окремим
       рядком додається надбавка, яку відділення однаково візьме. */
    const sum = json.services.reduce((s, x) => s + (Number(x.cost) || 0), 0);
    return sum > 0 ? Math.round(sum) : null;
  } catch {
    return null;
  }
}

/* ---------- Головне ---------- */

/** Скільки чекаємо на перевізника. Довше — і людина з кошиком
 *  дивиться на кнопку, яка нічого не робить. */
const PATIENCE = 5000;
/** За кордон таблиця помиляється на сотні гривень, а різницю платить
 *  магазин або покупець: чекаємо довше. */
const PATIENCE_INTL = 15_000;

/** Не встиг — те саме, що відмовив: далі рахує таблиця. */
async function inTime(price: Promise<number | null>, ms = PATIENCE): Promise<number | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((done) => {
    timer = setTimeout(() => done(null), ms);
  });
  try {
    return await Promise.race([price, late]);
  } finally {
    clearTimeout(timer);
  }
}

/* Ті самі питання повторюються на кожну зміну форми, а перевізник
   не любить, коли його смикають на кожну літеру. Памʼять живе до
   перезавантаження сторінки — тарифи за цей час не міняються. */
const cache = new Map<string, Quote>();

export interface QuoteInput {
  carrier: CarrierId;
  /** Нова Пошта: ідентифікатор міста з підказки. */
  cityRef?: string;
  /** Обрано поштомат, а не відділення. */
  postomat?: boolean;
  /** Міжнародна: ISO-код країни й місто, як його написав покупець. */
  country?: string;
  city?: string;
  /** Місто з довідника перевізника — точніше за пошук за назвою. */
  cityId?: string;
  /** branch | postomat | pudo | address — від цього залежить тариф. */
  intlType?: string;
  /** Оголошена вартість — від неї залежить страхування. */
  declared: number;
  /** Вага посилки, кг. Без неї беремо типову. */
  weight?: number;
  /** Кошик дотягнув до безкоштовної доставки по Україні. */
  free?: boolean;
}

/** onLate — точна ціна за кордон, що прийшла вже після табличної. */
export async function quote(input: QuoteInput, onLate?: (q: Quote) => void): Promise<Quote> {
  const { carrier, declared } = input;

  if (carrier === 'np') {
    // Поріг діє лише по Україні — так написано і в обіцянці на сайті
    if (input.free) return { cost: 0, free: true, estimate: false, unknown: false };
    if (!input.cityRef) return UNKNOWN_QUOTE;

    const workerKey = `np:${input.cityRef}:${input.postomat ? 1 : 0}:${Math.round(declared)}`;
    const prev = cache.get(workerKey);
    if (prev) return prev;

    const live = await inTime(priceNp(input.cityRef, declared, !!input.postomat));
    const q: Quote = live
      ? { cost: live, free: false, estimate: false, unknown: false }
      : { cost: tableNp(declared, !!input.postomat), free: false, estimate: true, unknown: false };
    cache.set(workerKey, q);
    return q;
  }

  const country = String(input.country || '').toUpperCase();
  if (!country || country === 'OTHER') return UNKNOWN_QUOTE;

  const deliveryType = input.intlType || 'branch';
  const workerKey = `intl:${country}:${input.cityId || (input.city || '').toLowerCase()}:${deliveryType}:${Math.round(declared)}:${input.weight || 0}`;
  const prev = cache.get(workerKey);
  if (prev) return prev;
  return await intlQuote(workerKey, country, input.cityId || '', input.city || '', deliveryType, declared, input.weight, onLate);
}

async function intlQuote(
  workerKey: string,
  country: string,
  cityId: string,
  city: string,
  deliveryType: string,
  declared: number,
  weightText?: number,
  onLate?: (q: Quote) => void
): Promise<Quote> {
  /* Місто з довідника точніше за пошук назвою: покупець міг
     написати його як завгодно, а ціна залежить саме від пункту. */
  const ask = async () => {
    const id = Number(cityId) || (city ? await intlCityId(country, city) : null);
    return id ? priceIntl(country, id, declared, deliveryType, weightText) : null;
  };
  /* Памʼятаємо лише точну ціну: таблична — на цей раз, поки
     перевізник не відповів. */
  const exact = (cost: number): Quote => {
    const q = { cost, free: false, estimate: false, unknown: false };
    cache.set(workerKey, q);
    return q;
  };
  const price = ask();
  const live = await inTime(price, PATIENCE_INTL);
  if (live) return exact(live);
  void price.then((cost) => {
    if (cost) onLate?.(exact(cost));
  });
  return { cost: tableIntl(country), free: false, estimate: true, unknown: false };
}
