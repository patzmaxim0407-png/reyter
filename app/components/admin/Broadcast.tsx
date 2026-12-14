'use client';

import { useEffect, useMemo, useState } from 'react';
import { useToast } from '../Toasts';
import { useAsk } from './AskProvider';
import { LOYALS, SEGMENTS, byLoyal, type Client, type Loyal, type Segment } from '@/lib/admin/clients';
import { inClub } from '@/lib/admin/loyalty-db';
import {
  CONTACTS_MAX,
  EMPTY_LETTER,
  cancelPlan,
  checkPlanTime,
  contactsOf,
  dropRun,
  editPlan,
  kyivLabel,
  kyivLocal,
  loadPlans,
  manyLetters,
  planBroadcast,
  planState,
  previewLetter,
  overLimit,
  reachable,
  saveRun,
  sendBroadcast,
  type Letter,
  type MailRun,
  type Plan,
  type PlanWho
} from '@/lib/admin/mailing';
import { db } from '@/lib/firebase';
import { getStorage } from 'firebase/storage';
import Combobox from '../Combobox';
import { useAdminUser } from './AdminGate';
import { uploadPhotos } from '@/lib/admin/photos';
import { catTitle, type Catalogue } from '@/lib/catalog';

/* ============================================================
   Розсилки
   ------------------------------------------------------------
   Шлях рівно один і в один бік: обрати кому → написати що →
   надіслати. Кожен крок видно згори, і на кожному видно число
   людей: розсилка — єдина дія в адмінці, яку не можна відкотити,
   і людина має бачити масштаб до натискання, а не після.

   ЛИСТ ЗБИРАЄ ВОРКЕР. Звідси йдуть тема, заголовок, абзаци й
   кнопка — не HTML. Через це лист завжди схожий на REYTER і
   завжди має посилання на відписку: Resend його сам НЕ додає,
   а лист без нього — це скарги на спам, після яких псується
   доставність усіх листів магазину, зокрема й про замовлення.

   ЗАПЛАНОВАНІ. Лист можна поставити на дату й час за Києвом і до
   відправлення змінити чи скасувати. «Змінити» відкриває його в
   цій самій формі — другої форми немає, як і другого шаблону.
   ============================================================ */

const ALL = 'all';
/* Ближче до відправлення воркер змінювати не дасть — кнопку
   гасимо трохи раніше, щоб не обіцяти неможливого. */
const FREEZE_MS = 3 * 60_000;

export default function Broadcast({
  clients,
  c,
  picked,
  onPicked,
  onSent,
  workerUrl,
  workerKey
}: {
  clients: Client[];
  /** Каталог — щоб узяти фото товару, а не шукати посилання. */
  c: Catalogue;
  /** Людина, з чиєї картки натиснули «написати». */
  picked: Client | null;
  onPicked(): void;
  /** Розсилка пішла — звіт має про це дізнатись. */
  onSent(): void;
  workerUrl: string;
  workerKey: string;
}) {
  const toast = useToast();
  const ask = useAsk();
  const user = useAdminUser();
  const cab = useMemo(() => ({ workerUrl, adminKey: workerKey }), [workerUrl, workerKey]);

  const [who, setWho] = useState<Segment | typeof ALL>(ALL);
  const [loyal, setLoyal] = useState<Loyal>('any');
  const [letter, setLetter] = useState<Letter>(EMPTY_LETTER);
  const [busy, setBusy] = useState(false);
  const [busyPic, setBusyPic] = useState(false);
  /* Готовий HTML листа — рівно той, що піде покупцеві. */
  const [preview, setPreview] = useState('');
  const [previewErr, setPreviewErr] = useState('');
  /* Назва товару, чиє фото взяли, — щоб поле не було порожнім
     після вибору. */
  const [pick, setPick] = useState('');
  const [error, setError] = useState('');

  /* Заплановані розсилки й та, яку зараз змінюють. */
  const [plans, setPlans] = useState<Plan[]>([]);
  const [plansErr, setPlansErr] = useState('');
  const [editing, setEditing] = useState<Plan | null>(null);
  /* Дата й час відправлення — київський годинник, «2026-12-20T10:00». */
  const [when, setWhen] = useState('');
  /* Лист одній людині, відкритий через «Змінити»: картка клієнта
     тут ні до чого, людину знаходимо за поштою. */
  const [solo, setSolo] = useState<Client | null>(null);

  async function refreshPlans() {
    const r = await loadPlans(cab);
    if (r.ok) {
      setPlans(r.plans || []);
      setPlansErr('');
    } else {
      setPlansErr(r.error || 'Не вдалося дізнатись, що заплановано');
    }
  }

  useEffect(() => {
    void refreshPlans();
  }, [cab]);

  /* Своє зображення. Лягає в те саме сховище, що й фото товарів,
     і тим самим шляхом: стискається у WebP, зменшується до
     розумного боку. Лист із фотографією на десять мегабайтів не
     відкриє ніхто. */
  async function putPicture(file: File) {
    setBusyPic(true);
    try {
      const res = await uploadPhotos({ storage: getStorage(), user }, [file], 'mailing');
      if (!res.ok || !res.urls[0]) {
        toast(res.error || 'Не вдалося вивантажити зображення');
        return;
      }
      set({ image: res.urls[0] });
      setPick('');
    } finally {
      setBusyPic(false);
    }
  }

  /* Людина прийшла з картки конкретного клієнта — лист буде їй
     одній. Групу в такому разі не питаємо. */
  const one = solo || picked;

  /* Зразок збирає воркер — той самий код, що й надсилає. Другого
     шаблону в адмінці немає навмисно: два розійшлись би тихо, і
     зразок почав би показувати не те, що надходить людям.

     З паузою: людина набирає текст, і смикати воркер на кожну
     літеру ні до чого. Півсекунди тиші — і зразок оновився. */
  useEffect(() => {
    if (!letter.subject.trim() && !letter.text.trim()) {
      setPreview('');
      setPreviewErr('');
      return;
    }
    const id = setTimeout(() => {
      void previewLetter(cab, letter, one?.name || 'Богдан').then((r) => {
        if (r.ok && r.html) {
          setPreview(r.html);
          setPreviewErr('');
        } else {
          setPreview('');
          setPreviewErr(r.error || 'Не вдалося зібрати зразок');
        }
      });
    }, 500);
    return () => clearTimeout(id);
  }, [cab, letter, one]);

  /* Два незалежні зрізи: стан клієнта і програма лояльності.
     «Постійні» і «третій рівень» — різні питання про ту саму
     людину, і зводити їх в один перелік означало б показувати
     сімнадцять кнопок замість восьми. */
  const chosen = useMemo(() => {
    if (one) return [one];
    const byState = who === ALL ? clients : clients.filter((x) => x.segment === who);
    return byLoyal(byState, loyal, (m) => inClub(m));
  }, [clients, who, loyal, one]);

  const people = useMemo(() => reachable(chosen), [chosen]);
  const tooMany = overLimit(people.length);
  /* Скільки лишилось за бортом — і чому. Мовчазна різниця між
     «обрано 340» і «піде 300» була б найгіршим, що тут можна
     зробити. */
  const noMail = chosen.length - people.length;

  /** Що спільне для всіх способів надіслати: є кому, влазить у
   *  тариф, є тема й текст. */
  function ready(): boolean {
    if (!people.length) {
      toast('Нема кому писати: у цих людей немає пошти');
      return false;
    }
    if (tooMany) {
      toast(`Безкоштовний тариф вміщає ${CONTACTS_MAX} контактів, а тут ${people.length}`);
      return false;
    }
    if (!letter.subject.trim() || !letter.text.trim()) {
      toast('Потрібні тема й текст листа');
      return false;
    }
    return true;
  }

  function audience(): string {
    return one ? one.email : labelOf(who) + (loyal === 'any' ? '' : ' · ' + labelOfLoyal(loyal));
  }

  function whoNow(): PlanWho {
    return { who: one ? '' : who, loyal: one ? 'any' : loyal, one: one ? one.email : '', audience: audience() };
  }

  /* Запамʼятовуємо, кому саме пішов лист. Без цього переліку
     конверсію не порахувати ніяк: замовлення не знає, що йому
     передувала розсилка. Запланована пише сюди свій час — і
     переписує його при зміні: id той самий. */
  async function remember(id: string, at: string) {
    const d = db();
    if (!d) return;
    const run: Omit<MailRun, '_id'> = {
      id,
      subject: letter.subject,
      audience: audience(),
      at,
      to: people.map((x) => x.email),
      by: ''
    };
    await saveRun(d, run).catch(() => {});
  }

  function reset() {
    setLetter(EMPTY_LETTER);
    setEditing(null);
    setSolo(null);
    setWhen('');
    setPick('');
    onPicked();
  }

  async function send() {
    if (!ready()) return;
    const yes = await ask({
      title: 'Надіслати зараз?',
      text:
        `Лист «${letter.subject}» піде ${manyLetters(people.length)}.\n\n` +
        'Скасувати надіслане неможливо. Перевірте тему й текст ще раз.',
      okText: 'Надіслати'
    });
    if (yes !== true) return;

    setBusy(true);
    try {
      /* Один запит робить усе: заводить групу, зводить її рівно
         до цього добору й відправляє. Раніше тут було три кроки
         руками — вони існували не для людини, а тому, що так
         влаштований Resend. */
      const r = await sendBroadcast(cab, contactsOf(people), letter);
      if (!r.ok) {
        toast(r.error || 'Resend не прийняв розсилку');
        return;
      }
      toast(
        'Розсилка пішла ✓' + (r.failed ? ` · ${r.failed} адрес Resend не прийняв` : ''),
        'success'
      );
      await remember(String(r.id || ''), new Date().toISOString());
      onSent();
      reset();
    } finally {
      setBusy(false);
    }
  }

  /** Поставити в розклад. iso — момент за Гринвічем, label — як
   *  його назвати людині. */
  async function schedule(iso: string, label: string) {
    if (!ready()) return;
    const yes = await ask({
      title: 'Запланувати?',
      text:
        `Лист «${letter.subject}» піде ${manyLetters(people.length)} ${label}.\n\n` +
        'До відправлення його можна змінити або скасувати — він буде в списку «Заплановані».',
      okText: 'Запланувати'
    });
    if (yes !== true) return;

    setBusy(true);
    try {
      const r = await planBroadcast(cab, contactsOf(people), letter, iso, whoNow());
      if (!r.ok) {
        toast(r.error || 'Resend не прийняв розсилку');
        return;
      }
      toast(
        `Заплановано на ${kyivLabel(r.at || iso)} ✓` +
          (r.failed ? ` · ${r.failed} адрес Resend не прийняв` : ''),
        'success'
      );
      /* Заплановано, але адмінка не запамʼятала — сказати, а не
         змовчати: змінювати таку доведеться в кабінеті Resend. */
      if (r.error) toast(r.error);
      await remember(String(r.id || ''), r.at || iso);
      reset();
      await refreshPlans();
    } finally {
      setBusy(false);
    }
  }

  /* «Через 15 хвилин» лишилась: це не запізнення, а можливість
     передумати. Тепер вона — та сама запланована розсилка, тож
     за ці чверть години її можна і змінити, і скасувати. */
  function soon() {
    void schedule(new Date(Date.now() + 15 * 60_000).toISOString(), 'за 15 хвилин');
  }

  function atTime() {
    const t = checkPlanTime(when, new Date());
    if (!t.ok) {
      toast(t.error);
      return;
    }
    void schedule(t.iso, kyivLabel(t.iso) + ' (за Києвом)');
  }

  /** Відкрити заплановану в цій самій формі. */
  function startEdit(p: Plan) {
    setLetter({ ...EMPTY_LETTER, ...p.letter });
    setPick('');
    setWhen(kyivLocal(Date.parse(p.at)));
    if (p.one) {
      const person = clients.find((x) => x.email.trim().toLowerCase() === p.one);
      if (!person) {
        toast('Цієї людини вже немає серед клієнтів — оберіть, кому писати');
      }
      setSolo(person || null);
    } else {
      setSolo(null);
      onPicked();
      setWho(p.who === ALL || SEGMENTS.some((s) => s.id === p.who) ? (p.who as Segment | typeof ALL) : ALL);
      setLoyal(LOYALS.some((l) => l.id === p.loyal) ? (p.loyal as Loyal) : 'any');
    }
    setEditing(p);
    if (typeof window !== 'undefined') window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  async function saveEdit() {
    if (!editing || !ready()) return;
    const t = checkPlanTime(when, new Date());
    if (!t.ok) {
      toast(t.error);
      return;
    }
    const yes = await ask({
      title: 'Зберегти зміни?',
      text:
        `Лист «${letter.subject}» піде ${manyLetters(people.length)} ${kyivLabel(t.iso)} (за Києвом).\n\n` +
        'Піде лише нова версія — попередня не надійде нікому.',
      okText: 'Зберегти'
    });
    if (yes !== true) return;

    setBusy(true);
    try {
      const r = await editPlan(cab, editing.id, contactsOf(people), letter, t.iso, whoNow());
      if (!r.ok) {
        /* paused — розсилку знято з розкладу, а поставити знову
           не вдалося. Людина має знати, що лист зараз НЕ піде;
           форма лишається відкритою, щоб можна було повторити. */
        toast(r.error || 'Resend не прийняв зміни');
        await refreshPlans();
        return;
      }
      toast(`Збережено: піде ${kyivLabel(r.at || t.iso)} ✓`, 'success');
      await remember(editing.id, r.at || t.iso);
      reset();
      await refreshPlans();
    } finally {
      setBusy(false);
    }
  }

  async function cancel(p: Plan) {
    const yes = await ask({
      title: 'Скасувати розсилку?',
      text:
        `Лист «${p.letter.subject}», запланований на ${kyivLabel(p.at)}, не піде нікому.\n\n` +
        'Повернути скасовану не можна — лише написати заново.',
      okText: 'Скасувати розсилку',
      danger: true
    });
    if (yes !== true) return;

    setBusy(true);
    try {
      const r = await cancelPlan(cab, p.id);
      if (!r.ok) {
        toast(r.error || 'Resend не скасував розсилку');
        await refreshPlans();
        return;
      }
      toast(r.partial && r.error ? r.error : 'Розсилку скасовано — лист не піде', r.partial ? undefined : 'success');
      /* Звіт про лист, якого не було, лише плутав би. Якщо ж
         частина встигла піти, звіт лишаємо. */
      const d = db();
      if (d && !r.partial) await dropRun(d, p.id).catch(() => {});
      if (editing?.id === p.id) reset();
      await refreshPlans();
    } finally {
      setBusy(false);
    }
  }

  function labelOf(id: Segment | typeof ALL): string {
    if (id === ALL) return 'усі клієнти';
    return SEGMENTS.find((s) => s.id === id)?.title || String(id);
  }

  function labelOfLoyal(id: Loyal): string {
    return LOYALS.find((l) => l.id === id)?.title || String(id);
  }

  const set = (p: Partial<Letter>) => setLetter((v) => ({ ...v, ...p }));

  return (
    <div className="mk">
      {error ? <p className="ao-note ao-error">{error}</p> : null}

      {/* ---------- Заплановані ----------
          Згори, а не під формою: перед тим як писати новий лист,
          людина має бачити, що вже стоїть у черзі. */}
      {plans.length || plansErr ? (
        <section className="mk-step">
          <h4>Заплановані</h4>
          {plansErr ? <p className="ao-note ao-error">{plansErr}</p> : null}
          {plans.length ? (
            <ul className="mk-plans">
              {plans.map((p) => {
                const late = Date.parse(p.at) < Date.now() + FREEZE_MS;
                const canEdit = (p.status === 'scheduled' && !late) || p.status === 'draft';
                const canCancel = p.status === 'scheduled' || p.status === 'draft' || p.status === 'queued';
                return (
                  <li key={p.id} className={editing?.id === p.id ? 'is-on' : ''}>
                    <div className="mk-plan__head">
                      <b>{p.letter?.subject || 'без теми'}</b>
                      <span>
                        {kyivLabel(p.at)} · {p.one || p.audience || 'обрані'} ·{' '}
                        {manyLetters(p.count || 0)}
                      </span>
                      <span className={'mk-plan__state' + (p.status === 'scheduled' ? '' : ' is-bad')}>
                        {planState(p)}
                      </span>
                    </div>
                    <div className="mk-acts">
                      <button
                        className="btn btn--ghost btn--sm"
                        type="button"
                        disabled={busy || !canEdit || editing?.id === p.id}
                        title={canEdit ? '' : 'До відправлення лічені хвилини — змінити вже не встигнемо'}
                        onClick={() => startEdit(p)}
                      >
                        Змінити
                      </button>
                      <button
                        className="btn btn--ghost btn--sm ao-danger"
                        type="button"
                        disabled={busy || !canCancel}
                        onClick={() => void cancel(p)}
                      >
                        Скасувати
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : null}
          <p className="mk-note">
            Час — за Києвом. Кожна запланована розсилка має свою групу людей у Resend, тож лист
            піде саме тим, кого ви обрали, навіть якщо до того надішлете іншим щось ще.
          </p>
        </section>
      ) : null}

      {editing ? (
        <p className="mk-edit">
          Змінюєте розсилку «{editing.letter?.subject}», заплановану на{' '}
          <b>{kyivLabel(editing.at)}</b>. Збережете — піде лише нова версія.
          <button className="btn btn--ghost btn--sm" type="button" disabled={busy} onClick={reset}>
            Не змінювати
          </button>
        </p>
      ) : null}

      {/* ---------- 1. Кому ---------- */}
      <section className="mk-step">
        <h4>
          <i>1</i> Кому
        </h4>
        {one ? (
          <p className="mk-one">
            Окремий лист для <b>{one.name || one.email}</b> · {one.email}
            <button
              className="btn btn--ghost btn--sm"
              type="button"
              onClick={() => {
                setSolo(null);
                onPicked();
              }}
            >
              обрати групу натомість
            </button>
          </p>
        ) : (
          <div className="cl-segs">
            <button
              type="button"
              className={'cl-seg' + (who === ALL ? ' is-on' : '')}
              onClick={() => setWho(ALL)}
            >
              Усі <i>{clients.length}</i>
            </button>
            {SEGMENTS.map((s) => (
              <button
                key={s.id}
                type="button"
                title={s.hint}
                className={'cl-seg cl-' + s.id + (who === s.id ? ' is-on' : '')}
                onClick={() => setWho(s.id)}
              >
                {s.title} <i>{clients.filter((x) => x.segment === s.id).length}</i>
              </button>
            ))}
          </div>
        )}

        {/* Другий зріз — програма лояльності. Незалежний від
            першого: «постійні» і «третій рівень» це різні
            питання про ту саму людину. */}
        {one ? null : (
          <div className="cl-segs mk-loyal">
            {LOYALS.map((l) => (
              <button
                key={l.id}
                type="button"
                title={l.hint}
                className={'cl-seg' + (loyal === l.id ? ' is-on' : '')}
                onClick={() => setLoyal(l.id)}
              >
                {l.title}
              </button>
            ))}
          </div>
        )}

        <p className={'mk-count' + (tooMany ? ' is-bad' : '')}>
          Піде <b>{manyLetters(people.length)}</b>
          {noMail ? ` · ${noMail} без пошти — їм написати нічим` : ''}
          {tooMany
            ? ` · це більше за ${CONTACTS_MAX}, які вміщає безкоштовний тариф: Resend відмовить усій розсилці, а не зайвим`
            : ''}
        </p>
      </section>

      {/* ---------- 2. Що ---------- */}
      <section className="mk-step">
        <h4>
          <i>2</i> Що написати
        </h4>
        <div className="mk-form">
          <label className="ao-field">
            <span>Тема листа</span>
            <input
              value={letter.subject}
              maxLength={180}
              placeholder="напр.: Нова колекція вже в наявності"
              onChange={(e) => set({ subject: e.target.value })}
            />
          </label>
          <label className="ao-field">
            <span>Заголовок у листі</span>
            <input
              value={letter.title}
              maxLength={120}
              placeholder="можна лишити порожнім"
              onChange={(e) => set({ title: e.target.value })}
            />
          </label>
          <label className="ao-field ao-field--wide">
            <span>
              Текст <em>абзаци розділяйте порожнім рядком</em>
            </span>
            <textarea
              value={letter.text}
              rows={7}
              maxLength={4000}
              placeholder={'Ми зробили те, чого ви просили…\n\nДругий абзац.'}
              onChange={(e) => set({ text: e.target.value })}
            />
          </label>
          <label className="ao-field">
            <span>Напис на кнопці</span>
            <input
              value={letter.button}
              maxLength={60}
              placeholder="Перейти до магазину"
              onChange={(e) => set({ button: e.target.value })}
            />
          </label>
          <label className="ao-field">
            <span>Куди веде кнопка</span>
            <input
              value={letter.url}
              maxLength={300}
              placeholder="https://reyter.men/"
              onChange={(e) => set({ url: e.target.value })}
            />
          </label>
          <label className="ao-field">
            <span>Промокод</span>
            <input
              value={letter.code}
              maxLength={30}
              placeholder="без нього — просто лишіть порожнім"
              onChange={(e) => set({ code: e.target.value.toUpperCase() })}
            />
          </label>
          <label className="ao-field">
            <span>Умови промокоду</span>
            <input
              value={letter.codeNote}
              maxLength={120}
              placeholder="напр.: −10% до 31 серпня"
              onChange={(e) => set({ codeNote: e.target.value })}
            />
          </label>
          {/* Картинка. Доти сюди треба було вставити пряме
              посилання — тобто піти в сховище, знайти файл,
              скопіювати адресу. Це робота, якої не має бути:
              майже завжди потрібне фото товару, про який і лист.

              Тому два простих шляхи: обрати товар (беремо його
              перше фото й заразом ставимо посилання на нього ж у
              кнопку) або перетягнути файл. Поле з адресою
              лишилось — але вже як запасний варіант. */}
          <div className="ao-field ao-field--wide mk-pic">
            <span>Картинка згори</span>
            <div className="mk-pic__ways">
              <Combobox
                id="mk-pic"
                label=""
                className="acombo a-nopick"
                value={pick}
                placeholder="обрати фото товару — назва або артикул"
                empty="Нічого не знайдено"
                minChars={0}
                openOnFocus
                search={async (q) => {
                  const needle = q.trim().toLowerCase();
                  return (c.products || [])
                    .filter(
                      (x) =>
                        !needle ||
                        (x.name + ' ' + x.id + ' ' + catTitle(c, x.category))
                          .toLowerCase()
                          .includes(needle)
                    )
                    .filter((x) => !!x.images?.[0])
                    .map((x) => ({
                      ref: x.id,
                      text: x.name,
                      value: x.name,
                      cls: 'a-pick',
                      node: (
                        <>
                          <img
                            className="a-pick__img"
                            src={x.images?.[0] ?? ''}
                            alt=""
                            width={34}
                            height={44}
                            loading="lazy"
                            decoding="async"
                          />
                          <span className="a-pick__body">
                            <b>{x.name}</b>
                            <i>
                              {x.id} · {catTitle(c, x.category)}
                            </i>
                          </span>
                        </>
                      )
                    }));
                }}
                onPick={(item) => {
                  const p = (c.products || []).find((x) => x.id === item.ref);
                  if (!p) return;
                  setPick(p.name);
                  /* Заразом ставимо кнопці посилання на цей самий
                     товар: лист про річ, у якому кнопка веде на
                     головну, — половина втраченого сенсу. */
                  set({
                    image: p.images?.[0] ?? '',
                    url: letter.url || 'https://reyter.men/p/' + p.id
                  });
                }}
                onType={setPick}
              />

              <label className="btn btn--ghost btn--sm mk-pic__file">
                {busyPic ? 'Вивантажуємо…' : '↑ Свій файл'}
                <input
                  type="file"
                  accept="image/*"
                  hidden
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    e.target.value = '';
                    if (f) void putPicture(f);
                  }}
                />
              </label>
            </div>

            {letter.image ? (
              <div className="mk-pic__got">
                <img src={letter.image} alt="" />
                <button
                  className="btn btn--ghost btn--sm ao-danger"
                  type="button"
                  onClick={() => {
                    set({ image: '' });
                    setPick('');
                  }}
                >
                  Прибрати
                </button>
              </div>
            ) : (
              <input
                value={letter.image}
                maxLength={400}
                placeholder="або вставте пряме посилання на зображення"
                onChange={(e) => set({ image: e.target.value })}
              />
            )}
          </div>
        </div>

        <p className="mk-note">
          Звертання на імʼя, шапку, підвал і посилання на відписку лист отримає сам. Без відписки
          його не буде надіслано — це не примха, а те, від чого залежить, чи дійдуть узагалі всі
          інші листи магазину.
        </p>
      </section>

      {/* ---------- Як це побачить покупець ----------
          Не «схоже на лист», а САМЕ той лист: розмітку зібрав той
          самий воркер, що його й надішле. */}
      <section className="mk-step">
        <h4>Як це побачить покупець</h4>
        {preview ? (
          <>
            <iframe
              className="mk-eye"
              title="Зразок листа"
              /* sandbox без allow-scripts: усередині лише розмітка
                 листа, і виконувати там нічого не треба. */
              sandbox=""
              srcDoc={preview}
            />
            <p className="mk-note">
              Імʼя підставлено для прикладу — кожен отримає своє. Посилання на відписку в зразку
              нікуди не веде; у справжньому листі Resend дає кожному власне.
            </p>
          </>
        ) : previewErr ? (
          <p className="ao-note ao-error">{previewErr}</p>
        ) : (
          <p className="mk-note">
            Впишіть тему й текст — і тут зʼявиться лист рівно в тому вигляді, у якому він
            прийде людині.
          </p>
        )}
      </section>

      {/* ---------- 3. Надіслати ---------- */}
      <section className="mk-step">
        <h4>
          <i>3</i> {editing ? 'Коли надіслати' : 'Надіслати'}
        </h4>
        {editing ? (
          <div className="mk-acts">
            <input
              className="mk-when"
              type="datetime-local"
              aria-label="Дата й час відправлення, за Києвом"
              value={when}
              onChange={(e) => setWhen(e.target.value)}
            />
            <button
              className="btn btn--primary"
              type="button"
              disabled={busy || !people.length || tooMany}
              onClick={() => void saveEdit()}
            >
              {busy ? 'Зберігаємо…' : 'Зберегти зміни'}
            </button>
            <button className="btn btn--ghost" type="button" disabled={busy} onClick={reset}>
              Не змінювати
            </button>
          </div>
        ) : (
          <>
            <div className="mk-acts">
              <button
                className="btn btn--primary"
                type="button"
                disabled={busy || !people.length || tooMany}
                onClick={() => void send()}
              >
                {busy ? 'Надсилаємо…' : 'Надіслати ' + manyLetters(people.length)}
              </button>
              <button
                className="btn btn--ghost"
                type="button"
                disabled={busy || !people.length || tooMany}
                onClick={soon}
              >
                Через 15 хвилин
              </button>
            </div>
            <div className="mk-acts">
              <span className="mk-when__label">або на дату й час</span>
              <input
                className="mk-when"
                type="datetime-local"
                aria-label="Дата й час відправлення, за Києвом"
                value={when}
                onChange={(e) => setWhen(e.target.value)}
              />
              <button
                className="btn btn--ghost"
                type="button"
                disabled={busy || !people.length || tooMany || !when}
                onClick={atTime}
              >
                Запланувати
              </button>
            </div>
          </>
        )}
        <p className="mk-note">
          Час — за Києвом, хоч би який годинник на цьому компʼютері. Заплановану розсилку до
          відправлення можна змінити чи скасувати; надіслану — ні.
        </p>
        <p className="mk-note">
          Розсилки не витрачають добову межу в 100 листів — вона лише для листів про замовлення.
          Тут обмежений розмір бази: {CONTACTS_MAX} контактів. Групу в Resend воркер бере сам і
          щоразу зводить її рівно до обраних — заводити чи чистити щось руками не треба. Груп на
          безкоштовному тарифі три, і кожна запланована займає свою, поки не піде.
        </p>
      </section>

    </div>
  );
}
