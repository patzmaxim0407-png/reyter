/* ============================================================
   REYTER — правила каталогу
   ------------------------------------------------------------
   Чисті функції без DOM і без мережі: однакові на сервері й
   у браузері. Тут живе вся логіка, від якої залежить, що покупець
   бачить на картці: наявність, розміри, комплекти, кольори.

   Портовано з js/catalog.js один в один — поведінка має збігатися,
   поки старий сайт іще працює поруч.
   ============================================================ */

import type { Availability, Category, Color, NoteId, Product, Stock } from './types';

export const ALL_SIZES = ['XS', 'S', 'M', 'L', 'XL'];
/** «Закінчується», коли лишилось стільки або менше. */
export const LOW_STOCK_AT = 2;

export type Catalogue = {
  products: Product[];
  stock: Stock;
  /** Потрібні лише там, де показуємо назву категорії (кошик,
   *  лист покупцеві). Розрахунки наявності без них обходяться. */
  categories?: Category[];
  /** Поріг безкоштовної доставки по Україні, грн.
   *
   *  Їде разом із каталогом, а не читається окремо: його треба і
   *  в кошику, і на сторінці товару, і в накладній — тобто там,
   *  де каталог уже є. Порожньо — беремо число з коду. */
  freeFrom?: number;
  /** Як поріг мінявся — найновіше згори. Потрібен лише адмінці:
   *  замовлення, оформлені до появи заморожування, свого числа не
   *  мають, і єдиний спосіб показати їхнє правило чесно — знайти
   *  його в історії за датою. */
  freeLog?: { at: string; value: number }[];
};

/** Який поріг діяв у цю мить.
 *
 *  Порядок відповідей: запис історії, що покриває цю дату →
 *  типове число з коду. Теперішній поріг сюди НЕ підставляємо:
 *  замовлення від чотирнадцятого числа не могло знати про
 *  сімнадцяте, і показати сьогоднішнє число як його правило
 *  означало б збрехати рівно там, де людина шукає правду.
 *
 *  Історії немає зовсім — тоді теперішній: іншого джерела просто
 *  не існує. */
export function freeFromAt(
  log: { at: string; value: number }[] | undefined,
  when: Date,
  now: number
): number {
  if (!log?.length) return now;
  const t = when.getTime();
  if (!Number.isFinite(t) || t <= 0) return now;

  const hit = [...log]
    .sort((a, b) => Date.parse(b.at || '') - Date.parse(a.at || ''))
    .find((x) => Date.parse(x.at || '') <= t);

  if (!hit) return FREE_DELIVERY_FROM;
  return hit.value > 0 ? hit.value : FREE_DELIVERY_FROM;
}

/** Три примітки під кнопкою «Додати в кошик». Один перелік на
 *  сайт і на адмінку: інакше вимикач у картці й картка на сайті
 *  розійшлись би порядком або складом. */
export const NOTES: { id: NoteId; key: string; title: string }[] = [
  { id: 'np', key: 'p.note1', title: 'Нова Пошта — відправимо сьогодні' },
  { id: 'free', key: 'p.note2', title: 'Безкоштовна доставка від порога' },
  { id: 'intl', key: 'p.note3', title: 'Міжнародна доставка' }
];

/** Підставити поріг у текст.
 *
 *  Число живе в одному місці, а згадується в багатьох: рядок, що
 *  біжить угорі, обіцянка на головній, примітка в картці товару.
 *  Доти воно було вписане в кожен із них окремо — і змінивши
 *  налаштування, магазин обіцяв би трьома різними числами
 *  водночас. */
export function withFree(text: string, from: number): string {
  return String(text || '').replaceAll('{free}', String(from));
}

/** Скільки треба набрати білизни для безкоштовної доставки.
 *
 *  Одне місце на весь проєкт: сайт, кошик, картка товару й
 *  адмінка мусять називати те саме число. Розійшовшись, вони
 *  пообіцяли б покупцеві одне, а порахували інше. */
export function freeFromOf(c?: { freeFrom?: number } | null): number {
  const n = Math.round(Number(c?.freeFrom) || 0);
  return n > 0 ? n : FREE_DELIVERY_FROM;
}

/** Назва категорії за id. Категорію могли видалити вже після
 *  того, як товар потрапив у кошик, — тоді просто нічого. */
export function catTitle(c: Catalogue, id?: string | null): string {
  if (!id) return '';
  return c.categories?.find((x) => x.id === id)?.title ?? '';
}

/** Каталог для кошика: він їде в браузер на кожній сторінці, тож
 *  тягне лише ті поля, які кошик і оформлення справді читають.
 *  Повний каталог утричі важчий, а описи, догляд і решта картинок
 *  там ні до чого.
 *
 *  Заховані товари лишаються: складник комплекту зазвичай саме
 *  захований, і без нього комплект у кошику розсипався б. */
export function cartCatalogue(
  products: Product[],
  stock: Stock,
  categories: Category[],
  freeFrom?: number
): Catalogue {
  return {
    stock,
    categories,
    ...(freeFrom ? { freeFrom } : {}),
    /* Закритих товарів тут немає й бути не може: цей перелік їде
       в розмітку КОЖНОЇ сторінки, і будь-хто прочитає його в
       мережевих запитах. Учасник дістане їх окремо — своїм
       входом, із документа, куди стороннього не пускають. */
    products: products.filter((p) => !p.friendly).map((p) => ({
      id: p.id,
      name: p.name,
      nameEn: p.nameEn,
      price: p.price,
      category: p.category,
      categories: p.categories,
      set: p.set,
      hidden: p.hidden,
      friendly: p.friendly,
      friendlyMark: p.friendlyMark,
      sale: p.sale,
      volume: p.volume,
      sizes: p.sizes,
      status: p.status,
      lowStock: p.lowStock,
      images: p.images.slice(0, 1)
    }))
  };
}

export function getProduct(c: Catalogue, id: string): Product | null {
  return c.products.find((p) => p.id === id) ?? null;
}

/** Що бачить звичайний відвідувач.
 *
 *  Закриті товари сюди не потрапляють — і саме тому сторінка,
 *  яку бачать усі, лишається однаковою для всіх. Це важливо:
 *  вітрина статична й спільна, сервер не знає, хто прийшов, тож
 *  «показати учасникам» можна тільки в браузері. */
export function visibleProducts(c: Catalogue): Product[] {
  return c.products.filter((p) => !p.hidden && !p.friendly);
}

/** Закриті товари для тих, кому вони належать. Малює їх уже
 *  браузер учасника — з того самого каталогу, що й так їде в
 *  сторінку для кошика. */
export function friendlyProducts(c: Catalogue): Product[] {
  return c.products.filter((p) => !p.hidden && p.friendly);
}

/** Товар може стояти в кількох категоріях одразу: наприклад
 *  Swimwear показується і в своїй категорії, і в «New drop».
 *  Поле category лишається головним. */
export function productCats(p: Product): string[] {
  const list = Array.isArray(p.categories) ? p.categories.filter(Boolean) : [];
  if (p.category && !list.includes(p.category)) list.unshift(p.category);
  return list;
}

export function inCategory(p: Product, catId: string): boolean {
  return productCats(p).includes(catId);
}

/** Розміри САМЕ ЦЬОГО товару, у сталому порядку.
 *
 *  Не всі речі шиються в усіх розмірах: бріфи бувають S–L, а
 *  чогось немає в XS зовсім. Показувати такому товару всю сітку —
 *  означає малювати XS і XL перекресленими, ніби вони закінчились,
 *  і покупець чекає на них замість того, щоб узяти свій.
 *
 *  Порядок беремо з ALL_SIZES, а не з того, як розміри записані в
 *  картці: у переліку вони мусять стояти від меншого до більшого
 *  завжди, хоч би в якій послідовності їх набрали.
 *
 *  Порожній перелік — спадок найперших товарів, у яких сітки не
 *  було зовсім. Їм лишаємо всю: краще зайвий розмір, ніж жодного. */
export function productSizes(p: Product): string[] {
  const own = Array.isArray(p.sizes) ? p.sizes.filter(Boolean) : [];
  if (!own.length) return [...ALL_SIZES];
  return ALL_SIZES.filter((s) => own.includes(s));
}

/** Чи має товар розмірну сітку (свічки й аромати її не мають). */
export function isSized(p: Product | null): boolean {
  return !!(p && !p.volume && p.sizes && p.sizes.length);
}

/* ============================================================
   КОМПЛЕКТИ
   Комплект — товар, зібраний з інших товарів каталогу.
   Власних залишків не має: скільки комплектів можна зібрати,
   рахується зі складників. Розміру «комплекту» теж не існує —
   покупець обирає розмір кожного складника окремо.
   ============================================================ */

export function isSet(p: Product | null): boolean {
  return !!(p && Array.isArray(p.set) && p.set.length);
}

/** Складники з каталогу.
 *  Схований складник ЛИШАЄТЬСЯ у комплекті: «сховати з сайту»
 *  означає «не продавати окремо», а не «вийняти з комплекту».
 *  Інакше покупець платив би за комплект, а отримував менше.
 *  Відкидаємо лише те, чого справді немає: видалений товар і
 *  складник, який сам став комплектом (це була б рекурсія). */
export function setParts(c: Catalogue, p: Product | null): Product[] {
  if (!isSet(p)) return [];
  return (p as Product).set!
    .map((id) => getProduct(c, id))
    .filter((x): x is Product => !!x && !isSet(x));
}

/** Комплект, з якого зник складник, зібрати неможливо. */
export function setBroken(c: Catalogue, p: Product): boolean {
  return isSet(p) && setParts(c, p).length !== (p.set as string[]).length;
}

/** Скільки штук товару в цьому розмірі. Без живих залишків
 *  орієнтуємось на статичні поля: точного числа там немає. */
export function stockQty(c: Catalogue, p: Product | null, size: string | null): number {
  if (!p) return 0;
  const s = c.stock?.[p.id];
  const sized = isSized(p);

  if (!s) {
    if (p.status === 'sold-out') return 0;
    if (!sized) return 99;
    return size && (p.sizes ?? []).includes(size) ? 99 : 0;
  }
  if (!sized) return Number(s.qty) || 0;
  return Number((s.sizes ?? {})[size ?? '']) || 0;
}

/** Скільки комплектів одного розміру можна зібрати: обмежує
 *  найдефіцитніший складник. */
export function setQty(c: Catalogue, p: Product, size: string | null): number {
  const parts = setParts(c, p);
  if (!parts.length) return 0;
  return (
    parts.reduce(
      (min, x) => Math.min(min, stockQty(c, x, isSized(x) ? size : null)),
      Infinity
    ) || 0
  );
}

function setAvailability(c: Catalogue, p: Product): Availability {
  const parts = setParts(c, p);

  // Складники зникли з каталогу — комплект не зібрати ні з чого.
  // Не можна вдавати звичайний товар: він показався б «у наявності».
  if (!parts.length) {
    return { live: false, isSet: true, soldOut: true, sizes: [], low: [], total: 0 };
  }

  const avs = parts.map((x) => availability(c, x));
  const soldOut = setBroken(c, p) || avs.some((a) => a.soldOut);

  /* Розміри, у яких комплект збирається «весь одного розміру» —
     для бейджів на картці. У самій картці товару покупець бачить
     сітку кожного складника окремо й може змішувати розміри.
     Якщо жоден складник не має сітки (свічка + дифузор), розмірів
     у комплекту немає зовсім — інакше бейдж «закінчується»
     перелічував би всі розміри, яких не існує. */
  const sized = parts.some(isSized);
  const sizes = sized
    ? ALL_SIZES.filter((s) => parts.every((x) => !isSized(x) || stockQty(c, x, s) > 0))
    : [];

  const low = sizes.filter((s) => setQty(c, p, s) <= LOW_STOCK_AT);
  const total = sized
    ? sizes.reduce((n, s) => n + setQty(c, p, s), 0)
    : setQty(c, p, null);

  return {
    live: avs.some((a) => a.live),
    isSet: true,
    soldOut,
    sizes: soldOut ? [] : sizes,
    low: soldOut ? [] : low,
    total
  };
}

/* ---------- Доступність товару ----------
   Якщо завантажено складські залишки — статус, розміри та
   «закінчується» рахуються з них. Інакше — зі статичних полів. */

export function availability(c: Catalogue, p: Product): Availability {
  if (isSet(p)) return setAvailability(c, p);

  const s = c.stock?.[p.id];

  if (s) {
    if (p.volume || !(p.sizes && p.sizes.length)) {
      const qty = Number(s.qty) || 0;
      return { live: true, soldOut: qty <= 0, sizes: [], low: [], total: qty };
    }
    const sz = s.sizes ?? {};
    const avail = Object.keys(sz).filter((k) => Number(sz[k]) > 0);
    const low = avail.filter((k) => Number(sz[k]) <= LOW_STOCK_AT);
    const total = Object.keys(sz).reduce((sum, k) => sum + (Number(sz[k]) || 0), 0);
    return { live: true, soldOut: total <= 0, sizes: avail, low, total };
  }

  return {
    live: false,
    soldOut: p.status === 'sold-out',
    sizes: p.sizes ?? [],
    low: p.lowStock ?? [],
    total: 0
  };
}

/* ---------- Кольори ----------
   Старий формат — просто масив відтінків, новий — обʼєкти
   {hex, id}, де id вказує на картку того самого товару в іншому
   кольорі. Читаємо обидва.

   Прив'язку до схованого товару відкидаємо: зразок вів би на
   картку, якої в каталозі немає, а сам відтінок означав би колір,
   який не купити. */
export function productColors(c: Catalogue, p: Product | null): Color[] {
  return ((p?.colors ?? []) as (string | { hex?: string; id?: string })[])
    .map((x) => (typeof x === 'string' ? { hex: x, id: '' } : { hex: x.hex ?? '', id: x.id ?? '' }))
    .filter((x) => {
      if (!x.hex) return false;
      if (!x.id) return true;
      const linked = getProduct(c, x.id);
      return !!linked && !linked.hidden;
    });
}

/* ---------- Гроші ---------- */

/* Форматувальник один на весь модуль. toLocaleString будує його
   наново на кожен виклик, а цін на сторінці каталогу — сотні:
   разом це третина мілісекунди процесора з десяти дозволених. */
const HRYVNIA = new Intl.NumberFormat('uk-UA');

export function fmt(n: number): string {
  return HRYVNIA.format(Number(n) || 0);
}

/** Сума з валютою. Пробіл між ними нерозривний: «820» в одному рядку й
 *  «грн» у наступному не читаються як одне число. */
export function uah(n: number, lang: 'uk' | 'en' = 'uk'): string {
  return lang === 'en' ? `UAH\u00a0${fmt(n)}` : `${fmt(n)}\u00a0грн`;
}

/* ---------- Налаштування магазину ----------
   Ті самі числа, що в data.js старого сайту. Живуть у коді, а не
   в базі: вони змінюються раз на рік, а зайвий запит на кожній
   сторінці коштував би дорожче. */

/** Від якої суми доставка по Україні безкоштовна, грн. */
export const FREE_DELIVERY_FROM = 1500;
