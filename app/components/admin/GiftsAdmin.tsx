'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { GiftCabinet, GiftCode, GiftContact } from './GiftBlock';
import { useAsk } from './AskProvider';
import { useToast } from '../Toasts';
import { fmt } from '@/lib/catalog';
import { db } from '@/lib/firebase';
import { collection, getDocsFromServer, query, where } from 'firebase/firestore';
import { giftList, giftSet, type GiftCert, type GiftOp, type GiftSpend, type GiftTotals } from '@/lib/gift-api';
import {
  CERT_GROUPS,
  askedSum,
  buysToCheck,
  certGroup,
  blockText,
  findCerts,
  forgetRefusal,
  idleToCheck,
  listTrouble,
  lostPhones,
  lostSpends,
  mailPlan,
  mailRefusal,
  noteTellsHeld,
  patchCerts,
  spendsToCheck,
  unsentBuys,
  type CertGroup
} from '@/lib/admin/gifts';
import { PAGE_SIZE, logGift, type GiftLogEntry } from '@/lib/admin/orders';
import { ORDERS_COL } from '@/lib/admin/live';
import { workerAccess } from '@/lib/admin/settings';

/* ============================================================
   Сертифікати
   ------------------------------------------------------------
   Усе тут — слова реєстру воркера. Замовлення в базі для цього
   екрана не джерело: залишок, порахований із них, розійшовся б
   із тим, що справді можна витратити.
   ============================================================ */

type Load =
  | { kind: 'wait' }
  | { kind: 'nokey' }
  | { kind: 'nourl' }
  | { kind: 'error'; text: string }
  | { kind: 'ok'; certs: GiftCert[]; totals: GiftTotals };

export default function GiftsAdmin({ by }: { by: string }) {
  const [load, setLoad] = useState<Load>({ kind: 'wait' });
  const [access, setAccess] = useState<{ url: string; key: string } | null>(null);

  useEffect(() => {
    const d = db();
    if (!d) {
      setLoad({ kind: 'error', text: 'Немає звʼязку з базою' });
      return;
    }
    let alive = true;
    void workerAccess(d).then((a) => {
      if (alive) setAccess(a);
    });
    return () => {
      alive = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    if (!access) return;
    if (!access.url) return setLoad({ kind: 'nourl' });
    if (!access.key) return setLoad({ kind: 'nokey' });
    const r = await giftList(access.url, access.key);
    setLoad(
      r.ok
        ? { kind: 'ok', certs: r.certs, totals: r.totals }
        : { kind: 'error', text: listTrouble(r.error) }
    );
  }, [access]);

  useEffect(() => {
    void refresh();
    const wake = () => {
      if (!document.hidden) void refresh();
    };
    document.addEventListener('visibilitychange', wake);
    return () => document.removeEventListener('visibilitychange', wake);
  }, [refresh]);

  /* Списання без замовлення: людина закрила вкладку, перш ніж сайт
     його записав. Питаємо базу прямо про ці номери, а не шукаємо в
     завантаженому списку: там лише найновіші, і давнє замовлення
     здалось би зниклим. База не відповіла — мовчимо. Про неоплачені
     питаємо щоразу: їхнє замовлення могли щойно видалити. */
  const [missing, setMissing] = useState<ReadonlySet<string>>(() => new Set());
  const present = useRef(new Set<string>());
  const certs = load.kind === 'ok' ? load.certs : null;
  useEffect(() => {
    const d = db();
    if (!certs || !d) return;
    let alive = true;
    void (async () => {
      const now = new Date();
      const idle = new Set(idleToCheck(certs, now));
      const nums = [...new Set([...spendsToCheck(certs, now), ...buysToCheck(certs, now), ...idle])].filter(
        (x) => !present.current.has(x)
      );
      const found = new Set<string>();
      try {
        for (let i = 0; i < nums.length; i += 30) {
          const snap = await getDocsFromServer(
            query(collection(d, ORDERS_COL), where('num', 'in', nums.slice(i, i + 30)))
          );
          snap.docs.forEach((x) => found.add(String(x.data().num)));
        }
        found.forEach((x) => !idle.has(x) && present.current.add(x));
        if (alive) setMissing(new Set(nums.filter((x) => !found.has(x))));
      } catch {
        /* немає звʼязку чи прав — це не «замовлення немає» */
      }
    })();
    return () => {
      alive = false;
    };
  }, [certs]);

  const act = useCallback(
    async (op: GiftOp) => {
      if (!access) return { ok: false, error: 'Немає доступу до воркера', reason: '', lost: false };
      if (op.op === 'forget') {
        /* Замовлення таки є — без сертифіката воно лишилось би сиротою. */
        const no = (error: string) => ({ ok: false, error, reason: '', lost: false });
        const d = db();
        if (!d) return no('Немає звʼязку з базою');
        try {
          const snap = await getDocsFromServer(query(collection(d, ORDERS_COL), where('num', '==', op.orderNum)));
          if (!snap.empty) return no('Замовлення №' + op.orderNum + ' ще є в базі. Видаліть його — сертифікат зникне разом із ним');
        } catch {
          return no('База не відповіла, чи є ще замовлення №' + op.orderNum + '. Спробуйте за хвилину');
        }
      }
      const r = await giftSet(access.url, access.key, op);
      if (r.ok && op.op === 'forget') {
        setLoad((l) => {
          const certs = l.kind === 'ok' ? l.certs.filter((c) => c.orderNum !== op.orderNum) : [];
          return l.kind !== 'ok' || certs.length === l.certs.length
            ? l
            : { ...l, certs, totals: { ...l.totals, waiting: Math.max(0, l.totals.waiting - 1) } };
        });
      }
      /* Суми — з відповіді, одразу: список міг би й не дійти, а
         стара сума поруч із живою кнопкою просить натиснути ще. */
      if (r.ok) setLoad((l) => (l.kind === 'ok' ? { ...l, certs: patchCerts(l.certs, r.cert, r.spend) } : l));
      return { ok: r.ok, error: r.error, reason: r.reason, lost: r.lost };
    },
    [access]
  );

  const log = useCallback(
    async (num: string, op: GiftLogEntry['op'], amount: number) => {
      const d = db();
      if (d) await logGift(d, num, { op, amount, by });
    },
    [by]
  );

  return <GiftsView load={load} missing={missing} onRefresh={refresh} act={act} log={log} />;
}

const NONE: ReadonlySet<string> = new Set();

/** Сам екран — окремо від того, звідки беруться дані. */
export function GiftsView({
  load,
  missing = NONE,
  onRefresh,
  act,
  log
}: {
  load: Load;
  /** Номери, яких у базі точно немає. */
  missing?: ReadonlySet<string>;
  onRefresh(): void | Promise<void>;
  act(op: GiftOp): Promise<{ ok: boolean; error: string; reason: string; lost: boolean }>;
  log(num: string, op: GiftLogEntry['op'], amount: number): Promise<void>;
}) {
  const ask = useAsk();
  const toast = useToast();
  const [search, setSearch] = useState('');
  const [group, setGroup] = useState<CertGroup | 'all'>('all');
  const [limit, setLimit] = useState(PAGE_SIZE);
  /* Поки одна дія йде, решту блокуємо: друге натискання повернуло
     б ті самі гроші вдруге. */
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);

  const certs = load.kind === 'ok' ? load.certs : null;
  const found = useMemo(
    () =>
      findCerts(certs ?? [], search).filter((c) => group === 'all' || certGroup(c) === group),
    [certs, search, group]
  );
  const shown = found.slice(0, limit);

  /* На телефоні картка далеко під тривогою й підсумками: сам пошук
     виглядав би як мертва кнопка. Обʼєкт — щоб спрацювало й удруге. */
  const [target, setTarget] = useState<{ num: string } | null>(null);
  useEffect(() => {
    const el = target && document.getElementById('cert-' + target.num);
    if (!el) return;
    const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    el.focus({ preventScroll: true });
    el.scrollIntoView({ block: 'start', behavior: calm ? 'auto' : 'smooth' });
  }, [target]);
  function onShow(c: GiftCert) {
    setSearch(c.orderNum);
    setGroup('all');
    setLimit(PAGE_SIZE);
    setTarget({ num: c.orderNum });
  }

  async function run(op: Exclude<GiftOp, { op: 'price' }>, amount: number, done: string, free = false) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    try {
      const r = await act(op);
      if (!r.ok) {
        toast(
          op.op === 'mail'
            ? mailRefusal(r)
            : op.op === 'forget'
              ? 'Не прибрано. ' + forgetRefusal(r)
            : r.lost && op.op === 'handed'
              ? 'Відповідь не дійшла. Якщо рядок лишився — натисніть «Уже надіслано» ще раз'
              : r.lost
                ? 'Відповідь не дійшла. Перевірте суми на сертифікаті, перш ніж повторювати'
                : 'Не вийшло. ' + r.error
        );
        // на екрані старі числа — показуємо свіжі, а не просимо оновити
        if (r.lost || r.reason === 'stale' || r.reason === 'paid') await onRefresh();
        return;
      }
      toast(done, 'success');
      // у прибраного замовлення немає — писати нема куди
      if (op.op !== 'forget') {
        await log(op.orderNum, free ? 'free' : op.op, amount).catch(() =>
          toast('Зроблено, але запис в історію замовлення не ліг')
        );
      }
      await onRefresh();
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  async function onBack(c: GiftCert, s: GiftSpend) {
    const max = Math.max(0, s.amount - s.returned);
    const answer = await ask({
      title: 'Повернути гроші на ' + c.code + '?',
      text:
        'За замовлення №' + s.orderNum + ' списано ' + fmt(max) + ' грн. Порожнє поле — повернути всі ' +
        fmt(max) + ' грн; щоб повернути частину, впишіть суму.' +
        (missing.has(s.orderNum) && s.due
          ? '\n\nЩе ' + fmt(s.due) + ' грн покупець доплатив карткою — їх поверніть окремо, у кабінеті банку.'
          : ''),
      okText: 'Повернути',
      danger: true,
      input: '',
      label: 'Сума, грн',
      placeholder: String(max)
    });
    if (typeof answer !== 'string') return;
    const part = answer.trim() ? askedSum(answer, max) : max;
    if (!part) return toast('Впишіть цілу суму від 1 до ' + fmt(max) + ' грн');
    await run(
      { op: 'back', orderNum: s.orderNum, returned: s.returned, ...(part < max ? { amount: part } : {}) },
      part,
      fmt(part) + ' грн повернуто на ' + c.code + ' ✓'
    );
  }

  async function onFree(c: GiftCert, s: GiftSpend) {
    const sum = Math.max(0, s.amount - s.returned);
    const yes = await ask({
      title: 'Звільнити ' + fmt(sum) + ' грн на ' + c.code + '?',
      text:
        'Замовлення №' + s.orderNum + (s.due ? ' чекає доплати ' + fmt(s.due) + ' грн карткою' : ' ще не дійшло до списання') +
        (c.state === 'blocked'
          ? '. Сертифікат закрито: після звільнення розрахуватись цими грошима не вийде'
          : '. Після звільнення цими грошима можна буде розрахуватись деінде') +
        (s.due ? ', а рахунок на доплату погасне.' : ', а за замовленням доведеться платити заново.'),
      okText: 'Звільнити ' + fmt(sum) + ' грн',
      danger: true
    });
    if (yes !== true) return;
    await run(
      { op: 'back', orderNum: s.orderNum, returned: s.returned },
      sum,
      fmt(sum) + ' грн звільнено на ' + c.code + ' ✓',
      true
    );
  }

  async function onBlock(c: GiftCert) {
    const answer = await ask({
      title: 'Заблокувати ' + c.code + '?',
      text: blockText(c),
      okText: c.left ? 'Заблокувати ' + fmt(c.left) + ' грн' : 'Заблокувати',
      danger: true,
      input: '',
      label: 'Причина (необовʼязково)',
      placeholder: 'напр.: загубили, код побачив хтось інший'
    });
    if (typeof answer !== 'string') return;
    await run({ op: 'block', orderNum: c.orderNum, note: answer.trim() }, 0, c.code + ' заблоковано ✓');
  }

  async function onMail(c: GiftCert) {
    const answer = await ask({
      title: 'Пошта кабінету',
      text: 'До якої пошти привʼязати ' + c.code + '? Порожнє поле — відвʼязати.',
      okText: 'Далі',
      input: c.mail ?? '',
      label: 'Пошта',
      placeholder: 'olena@example.com'
    });
    if (typeof answer !== 'string') return;
    const plan = mailPlan(answer, c);
    if ('error' in plan) return toast(plan.error);
    if ((await ask({ title: plan.title, text: plan.text, okText: plan.okText, danger: true })) !== true) return;
    await run({ op: 'mail', orderNum: c.orderNum, mail: plan.mail }, 0, plan.done);
  }

  async function onHanded(c: GiftCert) {
    const yes = await ask({
      title: 'Сертифікат уже надіслано?',
      text:
        '№' + c.orderNum + ' · ' + c.code + '. Рядок зникне звідси. Подарунок зʼявиться в кабінеті отримувача, ' +
        'якщо відома його пошта.',
      okText: 'Уже надіслано'
    });
    if (yes !== true) return;
    await run({ op: 'handed', orderNum: c.orderNum }, 0, 'Позначено: сертифікат надіслано ✓');
  }

  async function onForget(c: GiftCert) {
    const yes = await ask({
      title: 'Прибрати неоплачений сертифікат?',
      text:
        '№' + c.orderNum + ' на ' + fmt(c.nominal) + ' грн' + (c.info.buyer.name ? ', ' + c.info.buyer.name : '') +
        '. Замовлення в базі вже немає. Спершу спитаємо банк, чи не заплатили, — тоді рахунок погасне, а рядок зникне.',
      okText: 'Прибрати',
      danger: true
    });
    if (yes !== true) return;
    await run({ op: 'forget', orderNum: c.orderNum }, 0, '№' + c.orderNum + ' прибрано ✓');
  }

  async function onUnblock(c: GiftCert) {
    const yes = await ask({
      title: 'Розблокувати сертифікат?',
      text:
        'Ним знову можна буде розрахуватись: на балансі ' + fmt(c.left) + ' грн.' +
        (c.note ? '\n\nЗаблоковано через: ' + c.note + '.' : '') +
        '\n\nЯкщо гроші за нього вже повернули покупцеві — не розблоковуйте.',
      okText: 'Розблокувати ' + fmt(c.left) + ' грн',
      danger: true
    });
    if (yes !== true) return;
    await run({ op: 'unblock', orderNum: c.orderNum, note: '' }, 0, 'Сертифікат знову діє ✓');
  }

  if (load.kind === 'wait') {
    return <div className="a-empty">Питаємо реєстр сертифікатів…</div>;
  }
  if (load.kind === 'nourl' || load.kind === 'nokey') {
    return (
      <div className="a-empty">
        {load.kind === 'nourl'
          ? 'Не вказано адресу воркера. Впишіть її в налаштуваннях — сертифікати живуть там.'
          : 'Не вписано ключ адміністратора. Додайте його в налаштуваннях: коди сертифікатів без ключа воркер не віддає.'}
      </div>
    );
  }
  if (load.kind === 'error') {
    return (
      <div className="a-empty gf-trouble">
        <p>Сертифікати не завантажились. {load.text}</p>
        <button className="btn btn--ghost btn--sm" type="button" onClick={() => void onRefresh()}>
          Спробувати ще раз
        </button>
      </div>
    );
  }

  const { totals } = load;
  const lost = lostSpends(load.certs, missing);
  const unsent = unsentBuys(load.certs, missing);
  return (
    <>
      {lost.length ? (
        <div className="ao-error gf-lost" role="alert">
          <b>Гроші із сертифіката списано, а замовлення немає в базі — поверніть їх</b>
          <ul>
            {lost.map(({ cert, spend }) => (
              <li key={spend.orderNum}>
                <span>
                  №{spend.orderNum} · {cert.code} · {fmt(spend.amount - spend.returned)} грн
                  {lostPhones(cert, spend) ? <i>{lostPhones(cert, spend)}</i> : null}
                </span>
                <button
                  className="btn btn--primary btn--sm"
                  type="button"
                  disabled={busy}
                  onClick={() => void onBack(cert, spend)}
                >
                  Повернути {fmt(spend.amount - spend.returned)} грн
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {unsent.length ? (
        <div className="ao-error gf-lost" role="alert">
          <b>Сертифікат оплачено, а замовлення немає в базі — покупець досі чекає</b>
          <ul>
            {unsent.map((c) => (
              <li key={c.orderNum}>
                <span>
                  №{c.orderNum} · {c.code} · {fmt(c.nominal)} грн
                  {c.info.buyer.name ? ' · ' + c.info.buyer.name : ''}
                  {c.info.buyer.phone ? ' · ' + c.info.buyer.phone : ''}
                </span>
                <button className="btn btn--ghost btn--sm" type="button" onClick={() => onShow(c)}>
                  Показати сертифікат
                </button>
                <button
                  className="btn btn--ghost btn--sm"
                  type="button"
                  disabled={busy}
                  onClick={() => void onHanded(c)}
                >
                  Уже надіслано
                </button>
              </li>
            ))}
          </ul>
          <span>
            Напишіть покупцеві, надішліть код за даними нижче й натисніть «Уже надіслано». Якщо замовлення видалили навмисно, а гроші
            повернули — заблокуйте сертифікат, і він звідси зникне.
          </span>
        </div>
      ) : null}
      <div className="ao-stats">
        <div className="ao-stat">
          <b>{fmt(totals.sold)} грн</b>
          <span>продано · {totals.count} шт</span>
        </div>
        <div className="ao-stat">
          <b>{fmt(totals.spent)} грн</b>
          <span>використано</span>
        </div>
        <div className="ao-stat">
          <b>{fmt(totals.left)} грн</b>
          <span>на балансах — ще прийдуть товаром</span>
        </div>
        {/* Старий воркер цих трьох не рахує — тоді й не показуємо. */}
        {totals.held ? (
          <div className="ao-stat">
            <b>{fmt(totals.held)} грн</b>
            <span>відкладено під неоплачені замовлення</span>
          </div>
        ) : null}
        {totals.frozen ? (
          <div className="ao-stat">
            <b>{fmt(totals.frozen)} грн</b>
            <span>на заблокованих</span>
          </div>
        ) : null}
        {totals.refunded ? (
          <div className="ao-stat">
            <b>{fmt(totals.refunded)} грн</b>
            <span>повернуто покупцям — у «продано» не входить</span>
          </div>
        ) : null}
        <div className="ao-stat">
          <b>{fmt(totals.waiting)}</b>
          <span>не оплачено</span>
        </div>
      </div>

      {load.certs.length ? (
        <>
          <div className="gf-bar">
            <input
              className="ao-search"
              type="search"
              aria-label="Пошук сертифіката"
              placeholder="Код, імʼя, телефон або номер замовлення"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setLimit(PAGE_SIZE);
              }}
            />
            <select
              className="gf-bar__state"
              aria-label="Стан"
              value={group}
              onChange={(e) => {
                setGroup(e.target.value as CertGroup | 'all');
                setLimit(PAGE_SIZE);
              }}
            >
              <option value="all">Усі стани</option>
              {(Object.keys(CERT_GROUPS) as CertGroup[]).map((id) => (
                <option value={id} key={id}>
                  {CERT_GROUPS[id].title} ({load.certs.filter((c) => certGroup(c) === id).length})
                </option>
              ))}
            </select>
          </div>

          <div className="ao-list">
            {shown.map((c) => (
              <CertCard
                key={c.orderNum}
                c={c}
                missing={missing}
                busy={busy}
                onBack={(s) => void onBack(c, s)}
                onFree={(s) => void onFree(c, s)}
                onMail={() => void onMail(c)}
                onBlock={() => void onBlock(c)}
                onUnblock={() => void onUnblock(c)}
                onForget={() => void onForget(c)}
              />
            ))}
            {!shown.length ? (
              <div className="a-empty">
                Нічого не знайдено. Перевірте код або виберіть «Усі стани».
              </div>
            ) : null}
            {found.length > shown.length ? (
              <button
                className="btn btn--ghost ao-more"
                type="button"
                onClick={() => setLimit((n) => n + PAGE_SIZE)}
              >
                Показати ще {Math.min(PAGE_SIZE, found.length - shown.length)} із{' '}
                {found.length - shown.length}
              </button>
            ) : null}
          </div>
        </>
      ) : (
        <div className="a-empty">
          Сертифікатів ще не купували. Щойно хтось оформить перший, він зʼявиться тут, а код —
          після оплати.
        </div>
      )}
    </>
  );
}

const orderHref = (num: string) => '/admin/orders?q=' + encodeURIComponent(num);

/* Нерозривний пробіл: інакше «р.» лишається саме в рядку. */
function dayOf(iso: string): string {
  const d = new Date(iso);
  return iso && !Number.isNaN(d.getTime())
    ? d.toLocaleDateString('uk-UA', { day: 'numeric', month: 'short', year: 'numeric' }).replace(/ (?=р\.)/, '\u00a0')
    : '';
}

function CertCard({
  c,
  missing,
  busy,
  onBack,
  onFree,
  onMail,
  onBlock,
  onUnblock,
  onForget
}: {
  c: GiftCert;
  missing: ReadonlySet<string>;
  busy: boolean;
  onBack(s: GiftSpend): void;
  onFree(s: GiftSpend): void;
  onMail(): void;
  onBlock(): void;
  onUnblock(): void;
  onForget(): void;
}) {
  const group = CERT_GROUPS[certGroup(c)];
  const online = c.kind === 'online';
  const { info } = c;
  const ready = c.state === 'active';
  const orphan = c.state === 'waiting' && missing.has(c.orderNum);

  return (
    <article id={'cert-' + c.orderNum} tabIndex={-1} className={'ao-card a-promo gf-card ' + group.cls}>
      <div className="gf-card__top">
        {/* Заблокований показуємо без кнопки «Копіювати»: код
            потрібен, щоб упізнати його, а не щоб роздати. */}
        {ready && c.code ? (
          <GiftCode code={c.code} />
        ) : (
          <span className="gf-code">
            <b className={c.code ? 'is-dead' : 'is-none'}>{c.code || 'Код — після оплати'}</b>
          </span>
        )}
        <i className={'gf-state ' + group.cls}>{group.title}</i>
        <span className="gf-card__sum">
          <b>{fmt(c.left)} грн</b>
          <i>із {fmt(c.nominal)}</i>
        </span>
      </div>

      {c.held && !noteTellsHeld(c.note) ? (
        <p className="ao-note">
          Ще {fmt(c.held)} грн відкладено під неоплачені замовлення.
        </p>
      ) : null}
      {c.note ? <p className="ao-note">Примітка: {c.note}</p> : null}

      <dl className="gf-facts">
        <dt>На імʼя</dt>
        <dd>
          <b>{c.toName || '—'}</b>
        </dd>
        <dt>{online ? 'Електронний' : 'Друкований'}</dt>
        <dd>
          {online ? (
            <GiftContact via={info.via} at={info.at} />
          ) : (
            <>
              {info.delivery || '—'}
              {info.receiver
                ? ' · отримувач ' + [info.receiver.name, info.receiver.phone].filter(Boolean).join(', ')
                : ''}
            </>
          )}
        </dd>
        <GiftCabinet c={{ ...c, who: info.who }} busy={busy} onMail={onMail} />
        <dt>Покупець</dt>
        <dd>
          {info.buyer.name || '—'}
          {info.buyer.phone ? (
            <>
              {' · '}
              <a href={'tel:' + info.buyer.phone.replace(/[^\d+]/g, '')}>{info.buyer.phone}</a>
            </>
          ) : null}
        </dd>
        <dt>Замовлення</dt>
        <dd>
          {orphan ? <b>№{c.orderNum}</b> : <a href={orderHref(c.orderNum)}>№{c.orderNum}</a>}
          {dayOf(c.paid || c.made) ? ' · ' + (c.paid ? 'оплачено ' : 'оформлено ') + dayOf(c.paid || c.made) : ''}
          {orphan ? ' · у базі вже немає' : ''}
        </dd>
      </dl>

      {c.spends.length ? (
        <ul className="gf-spends" aria-label="Історія списань">
          {c.spends.map((s) => {
            const net = Math.max(0, s.amount - s.returned);
            const lost = s.state === 'spent' && net > 0 && missing.has(s.orderNum);
            return (
              <li key={s.orderNum} className={lost ? 'is-lost' : undefined}>
                {/* посилання вело б у порожній пошук */}
                {lost ? <b>№{s.orderNum}</b> : <a href={orderHref(s.orderNum)}>№{s.orderNum}</a>}
                <span>
                  {s.state === 'held'
                    ? s.due
                      ? 'відкладено, чекає доплати ' + fmt(s.due) + ' грн'
                      : 'відкладено, ще не списано'
                    : s.state === 'back' || !net
                      ? s.gone
                        ? 'замінено на №' + s.gone
                        : 'повернуто'
                      : s.returned
                        ? 'списано, ' + fmt(s.returned) + ' грн повернуто'
                        : 'списано'}
                  {dayOf(s.changed || s.made) ? ' · ' + dayOf(s.changed || s.made) : ''}
                  {lost ? <em>Замовлення немає в базі — поверніть гроші на сертифікат</em> : null}
                </span>
                <b>{fmt(s.state === 'back' ? s.amount : net)} грн</b>
                {s.state === 'held' && net > 0 ? (
                  <button className="btn btn--ghost btn--sm" type="button" disabled={busy} onClick={() => onFree(s)}>
                    Звільнити
                  </button>
                ) : null}
                {s.state === 'spent' && net > 0 ? (
                  <button
                    className={'btn btn--sm ' + (lost ? 'btn--primary' : 'btn--ghost')}
                    type="button"
                    disabled={busy}
                    onClick={() => onBack(s)}
                  >
                    Повернути
                  </button>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}

      {orphan ? (
        <div className="ao-card__actions">
          <button className="btn btn--ghost btn--sm ao-danger" type="button" disabled={busy} onClick={onForget}>
            Прибрати
          </button>
        </div>
      ) : null}
      {c.state !== 'waiting' ? (
        <div className="ao-card__actions">
          {ready ? (
            <button
              className="btn btn--ghost btn--sm ao-danger"
              type="button"
              disabled={busy}
              onClick={onBlock}
            >
              Заблокувати
            </button>
          ) : (
            <button className="btn btn--ghost btn--sm" type="button" disabled={busy} onClick={onUnblock}>
              Розблокувати
            </button>
          )}
        </div>
      ) : null}
    </article>
  );
}
