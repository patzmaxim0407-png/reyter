import { execFileSync } from 'node:child_process';
import { boss, office } from '../office.mjs';
import { buyCard, enterCode, settled } from './steps.mjs';
import { ready, sleep } from '../gift-steps.mjs';
import { pays } from './base-stopped.mjs';

/* «Назад» повертає сторінку з памʼяті браузера. На iOS 14–16 SDK, коли
   сторінку покидають, зупиняє базу назавжди; деінде — закриває її кеш, і
   поруч із другою вкладкою про свій запис вона вже не дізнається. */
const IOS = 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1';
const asIos = (page) => page.always(`for (const [k, v] of [['userAgent', ${JSON.stringify(IOS)}], ['appVersion', ${JSON.stringify(IOS.slice(8))}]]) Object.defineProperty(Navigator.prototype, k, { configurable: true, get: () => v });`);
const WATCH = "addEventListener('pageshow', (e) => { window.__back = e.persisted; }); window.__same = 1;";

/** Зʼєднань до емулятора. Їх щонайбільше шість на браузер (HTTP/1.1; у
 *  справжньої бази HTTP/2, межі немає), і тримають їх навіть покинуті
 *  сторінки — тому кожному випадкові тут свій браузер. */
const lines = (s) => {
  try {
    const to = ':' + s.db.host.split(':')[1];
    return execFileSync('lsof', ['-nP', '-iTCP' + to, '-sTCP:ESTABLISHED'], { encoding: 'utf8' }).split('\n').filter((l) => l.includes('->') && l.split('->')[1].includes(to + ' ')).length;
  } catch {
    return 0;
  }
};

export default {
  title: '«назад» із памʼяті браузера: база жива — iPhone на iOS 16, дві вкладки, адмінка',
  size: 'phone',
  limit: 700_000,
  async run(s, t) {
    const { bank } = s;
    /** Піти в банк і вернутись кнопкою «назад». Браузер не завжди лишає
     *  сторінку в памʼяті — тоді все спочатку. */
    const away = async (tab, name, prepare, meanwhile) => {
      let same = false;
      const why = [];
      for (let i = 0; i < 8 && !same; i++) {
        await prepare();
        // сусідка пише у спільну базу за годинником — не влучаймо щоразу в ту саму мить
        await sleep(i * 700);
        same = await once(tab, meanwhile);
        if (!same) why.push(await tab.eval("JSON.stringify(performance.getEntriesByType('navigation')[0]?.notRestoredReasons?.reasons?.map((x) => x.reason) ?? '')"));
      }
      if (why.length) t.note(`${name}: не з памʼяті ${why.length}: ${why.join(' ')}`);
      t.ok(`${name}: сторінка вернулась із памʼяті`, same || !!process.env.STAND_NO_BFCACHE);
    };
    const once = async (tab, meanwhile) => {
      await tab.eval(WATCH);
      await tab.eval(`location.assign(${JSON.stringify(bank.url)})`);
      await tab.waitUrl(bank.url).catch(() => {});
      await meanwhile?.();
      await sleep(1500);
      await tab.back();
      await tab.ready();
      await sleep(500);
      return tab.eval('window.__same === 1 && window.__back === true');
    };

    /* --- звичайний браузер ---
       Вкладки ділять одну базу, і в мережу ходить лише головна. */
    const beside = async (page) => {
      const two = await page.tab();
      // у кабінеті база сусідки точно працює — і стає головною
      await two.open('/account');
      await two.waitText('Мої замовлення');
      return two;
    };
    const CASES = {
      'сусідня відкрита раніше': async (page) => {
        const two = await beside(page);
        await sleep(1500);
        await ready(s, { page });
        return { back: () => sleep(1000), two };
      },
      'сусідня відкрита пізніше': async (page) => {
        await ready(s, { page });
        const two = await beside(page);
        return { back: () => sleep(6000), two };
      },
      'сусідню закрили, поки були в банку': async (page) => {
        const two = await beside(page);
        await sleep(1500);
        await ready(s, { page });
        return { away: () => two.kill(), back: () => sleep(1000), two };
      },
      'одна вкладка': async (page) => {
        await ready(s, { page });
        return { back: () => sleep(1000) };
      }
    };
    for (const [kind, prepare] of Object.entries(CASES)) for (const gift of [false, true]) {
      const name = `${kind}, ${gift ? 'сертифікат' : 'картка'}`;
      const code = gift ? await buyCard(s, s.product.price * 2) : '';
      const page = await s.person(name, 'phone');
      const on = { ...s, page };
      let now = {};
      await away(page, name, async () => {
        await now.two?.kill();
        await page.open('/');
        await page.eval('localStorage.clear(); sessionStorage.clear()');
        if (kind !== 'одна вкладка') await page.login({ email: 'olena@example.com', uid: 'uid-olena', name: 'Олена' });
        now = await prepare(page);
      }, () => now.away?.());
      await now.back();
      if (code) {
        await enterCode(on, code);
        await page.waitText('До сплати');
      }
      await settled(on, { shipNow: false });
      t.note(`${name}: зʼєднань ${lines(s)}`);
      await pays(on, t, name, code);
      await now.two?.kill();
    }

    /* --- iPhone --- */
    for (const gift of [false, true]) {
      const name = gift ? 'iOS 16, сертифікат' : 'iOS 16, картка';
      const code = gift ? await buyCard(s, s.product.price * 2) : '';
      const page = await s.person(name, 'phone');
      const on = { ...s, page };
      await asIos(page);
      await away(page, name, () => ready(s, { page }));
      if (code) {
        await enterCode(on, code);
        await page.waitText('До сплати');
      }
      await settled(on, { shipNow: false });
      t.note(`${name}: зʼєднань ${lines(s)}`);
      await pays(on, t, name, code);
    }

    /* --- адмінка: черга оживає сама --- */
    await office(s);
    const { id: _, ...any } = (await s.db.list('orders'))[0];
    const put = async (num) => {
      await s.db.set('orders/' + num, { ...any, num });
      const { fields } = await (await fetch(`${s.db.base}/orders/${num}`, { headers: { authorization: 'Bearer owner' } })).json();
      await s.db.setRaw('orders/' + num, { ...fields, created: { timestampValue: new Date().toISOString() } });
    };
    await put('R-261224-77777');
    const queue = async (a) => {
      await a.open('/admin/orders');
      await a.waitText('R-261224-77777', 30_000);
    };
    const comes = async (a, name, num) => {
      await put(num);
      await a.waitText(num, 15_000).catch(() => {});
      t.ok(`${name}: нове замовлення прийшло саме`, await a.has(num));
    };
    const a = await boss(s);
    const b = await a.tab();
    await queue(b);
    await away(a, 'адмінка у двох вкладках', () => queue(a));
    await comes(a, 'адмінка у двох вкладках', 'R-261224-88888');
    await b.kill();

    /* Нова база в памʼяті порожня. Звʼязку немає — список лишається, а
       зі звʼязком «нове замовлення» каже лише про нове. */
    const c = await boss(s);
    await asIos(c);
    await away(c, 'адмінка на iOS 16', async () => {
      await c.mute(s.db.host, false);
      await queue(c);
      await c.eval(`new MutationObserver((l) => { for (const m of l) for (const n of m.addedNodes) { const x = /Нове замовлення[^\\n]*/i.exec(n.innerText || n.data || ''); if (x) (window.__news ||= []).push(x[0]); } }).observe(document.body, { subtree: true, childList: true })`);
    }, () => c.mute(s.db.host));
    await sleep(13_000);
    t.ok('адмінка на iOS 16, без звʼязку: черга на місці', await c.has('R-261224-77777'));
    await c.mute(s.db.host, false);
    await comes(c, 'адмінка на iOS 16', 'R-261224-99999');
    const news = await c.eval('window.__news || []');
    t.ok('адмінка на iOS 16: сповіщення лише про нове', news.length > 0 && news.every((x) => x.includes('99999')), JSON.stringify(news));
  }
};
