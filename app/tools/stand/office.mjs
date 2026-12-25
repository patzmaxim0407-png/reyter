/* Менеджер у своєму браузері: справжній вхід, справжня адмінка. */
import { sleep } from './gift-steps.mjs';
import { until } from './procs.mjs';
import { ADMIN_KEY } from './worker.mjs';

const BOSS = { email: 'manager@example.com', uid: 'uid-manager', name: 'Менеджер' };

/** Права, ключ воркера й товар на складі — раз на сценарій. */
export async function office(s) {
  const pub = await s.db.get('settings/public');
  await s.db.set('settings/notify', { workerUrl: pub.workerUrl, adminKey: ADMIN_KEY, freeFrom: pub.freeFrom });
  await s.db.set('admins/' + BOSS.email, { added: 'stand' });
  const { id, ...rest } = s.product;
  await s.db.set('catalog_categories/' + s.product.category, { title: 'Білизна', order: 1 });
  await s.db.set('catalog_products/' + id, { ...rest, order: 1 });
  // складу досить: про нестачу питати нема чого
  await s.db.set('inventory/' + id, { sizes: Object.fromEntries(s.product.sizes.map((x) => [x, 99])) });
}

export async function boss(s) {
  const a = await s.person('адмін');
  await a.login(BOSS);
  /** Картка одного замовлення. Перша відповідь реєстру — за секунду-дві. */
  a.card = async (num) => {
    await a.open('/admin/orders?q=' + num);
    await until('картка розкриється', () => a.eval(`!!document.querySelector('.ao-card__details')`), { timeout: 40_000 });
    await sleep(4000);
  };
  a.whole = () => a.text('.ao-card__details');
  a.alarm = () => a.eval(`[...document.querySelectorAll('.gf-alarm')].map((e) => e.innerText).join(' | ')`);
  /** Відкрите питання: порожнє вікно лежить у сторінці завжди, але сховане. */
  a.asked = () => a.eval(`(() => { const e = [...document.querySelectorAll('.a-ask')].find((x) => !x.hidden); return e ? e.innerText.replace(/\\s+/g, ' ').trim() : ''; })()`);
  /** Прочитати питання, зняти його, якщо просять, і відповісти. */
  a.answer = async (button, { input, shot } = {}) => {
    const text = await until('питання менеджерові', a.asked, { timeout: 15_000 });
    if (input !== undefined) await a.fill('#askInput', input);
    if (shot) await a.shot(shot);
    // за текстом кнопки: у заголовку вікна буває те саме слово
    await a.eval(`[...[...document.querySelectorAll('.a-ask')].find((x) => !x.hidden).querySelectorAll('button')].find((b) => b.innerText.replace(/\\s+/g, ' ').trim().startsWith(${JSON.stringify(button)})).click()`);
    return text;
  };
  a.status = (id) => a.clickOn(`.ao-setst__row .st-${id}`);
  /** Вкладка «Сертифікати» і кнопка в картці коду. */
  a.certs = async (code) => {
    await a.open('/admin/promos');
    await a.click('Сертифікати');
    await a.waitText(code, 20_000);
  };
  a.press = (code, button) =>
    a.eval(`[...[...document.querySelectorAll('article')].find((e) => e.innerText.includes(${JSON.stringify(code)})).querySelectorAll('button')].find((b) => b.innerText.trim() === ${JSON.stringify(button)}).click()`);
  return a;
}
