/* ============================================================
   Різдвяне вікно з промокодом XMAS10 — правила показу
   ------------------------------------------------------------
   Сезонне, як і гірлянда (components/Holiday.tsx). Тут лише
   рахунок без DOM, щоб його можна було перевірити окремо
   (tools/xmas-popup-check.ts). Показ — components/XmasPopup.tsx.

   Власник, 18.12.2026: «коли клієнт заходить на сайт, нехай йому
   спливає вікно з даним фото. має зникати за 5 секунд та через
   хрестик. повторно зʼявляється через раз».

   «Через раз» — на кожному другому візиті: 1-й, 3-й, 5-й…
   Візит — це нова сесія браузера (вкладку закрили й відкрили
   знову). Перехід між сторінками й перезавантаження в межах
   візиту вікно не повертають.
   ============================================================ */

/** Останній момент показу: кінець 26 грудня за Києвом (узимку UTC+2).
 *  Після нього вікно не зʼявляється взагалі — і його можна прибрати:
 *  рядок <XmasPopup /> у app/(shop)/layout.tsx, components/XmasPopup.tsx,
 *  styles/xmas-popup.css, цей файл, tools/xmas-popup-check.ts і
 *  public/assets/images/Xmas2026/. */
export const XMAS_POPUP_END = Date.parse('2026-12-27T00:00:00+02:00');

/** Скільки секунд вікно висить, якщо його не закрили самі. */
export const XMAS_POPUP_SECONDS = 5;

/** Позначка «цей візит уже враховано» — живе до кінця сесії. */
export const XMAS_SESSION_KEY = 'reyter:xmas-seen';
/** Скільки візитів було за кампанію — живе в браузері. */
export const XMAS_VISITS_KEY = 'reyter:xmas-visits';

export function xmasPopupLive(now: number): boolean {
  return now < XMAS_POPUP_END;
}

/** Новий візит: рахує його й каже, чи показувати вікно. Зіпсоване
 *  або порожнє значення лічильника — як нуль, тобто перший візит. */
export function nextXmasVisit(stored: string | null): { visits: number; show: boolean } {
  const prev = Number(stored);
  const base = Number.isFinite(prev) && prev > 0 ? Math.floor(prev) : 0;
  const visits = base + 1;
  return { visits, show: visits % 2 === 1 };
}

/** Де вікно заважало б: оформлення, купівля сертифіката, подяка за
 *  замовлення, відстеження посилки й чернетки для власника. */
const QUIET = ['/checkout', '/gift', '/thanks', '/track', '/preview'];

export function xmasPopupPath(path: string): boolean {
  const bare = path === '/en' ? '/' : path.startsWith('/en/') ? path.slice(3) : path;
  return !QUIET.some((q) => bare === q || bare.startsWith(q + '/'));
}
