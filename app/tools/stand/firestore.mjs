/* Локальна база: емулятор Firestore зі СПРАВЖНІМИ правилами
   репозиторію. Номер проєкту — той самий, що в app/lib/firebase.ts:
   шляхи збігаються, а назовні емулятор не ходить.

   Засів і читання для перевірок ідуть «власником» (Bearer owner) —
   повз правила; сайт і воркер ходять як звичайні відвідувачі. */
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openDelay } from './link.mjs';
import { freePort, start, until } from './procs.mjs';

const DAY = 24 * 3600 * 1000;

export const wrap = (v) =>
  v === null || v === undefined ? { nullValue: null }
  : typeof v === 'boolean' ? { booleanValue: v }
  : typeof v === 'number' ? (Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v })
  : Array.isArray(v) ? { arrayValue: { values: v.map(wrap) } }
  : typeof v === 'object' ? { mapValue: { fields: fieldsOf(v) } }
  : { stringValue: String(v) };
const fieldsOf = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined).map(([k, v]) => [k, wrap(v)]));

export const unwrap = (v) =>
  'integerValue' in v ? Number(v.integerValue)
  : 'doubleValue' in v ? Number(v.doubleValue)
  : 'arrayValue' in v ? (v.arrayValue.values || []).map(unwrap)
  : 'mapValue' in v ? unwrapFields(v.mapValue.fields)
  : 'nullValue' in v ? null
  : Object.values(v)[0];
const unwrapFields = (f) => Object.fromEntries(Object.entries(f || {}).map(([k, v]) => [k, unwrap(v)]));

export async function openFirestore({ java, jar, port, dir, root, name = 'firestore' }) {
  const project = /projectId:\s*'([^']+)'/.exec(readFileSync(join(root, 'app/lib/firebase.ts'), 'utf8'))[1];
  /* Браузер ходить у базу через дорогу із затримкою (db.line.latency),
     засів і перевірки — навпростець. */
  const inner = await freePort();
  const line = await openDelay({ port, to: inner });
  const host = `127.0.0.1:${inner}`;
  const path = `v1/projects/${project}/databases/(default)/documents`;
  const base = `http://${host}/${path}`;
  const child = start(name, java, ['-jar', jar, '--host=127.0.0.1', '--port=' + inner, '--project_id=' + project], {
    dir,
    cwd: dir,
    // з українською мовою системи емулятор падає, щойно правило відмовляє
    env: { JAVA_TOOL_OPTIONS: '-Duser.language=en -Duser.country=US' }
  });

  await until('емулятор Firestore', async () => {
    if (child.gone) throw Object.assign(new Error('емулятор упав: ' + child.log()), { fatal: true });
    return (await fetch(`http://${host}/`)).ok;
  }, { timeout: 30_000 });

  const real = readFileSync(join(root, 'firebase/firestore.rules'), 'utf8');
  async function setRules(content = real) {
    const put = await fetch(`http://${host}/emulator/v1/projects/${project}:securityRules`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ rules: { files: [{ name: 'firestore.rules', content }] } })
    });
    if (!put.ok) throw new Error('правила не завантажились: ' + (await put.text()).slice(0, 600));
  }
  await setRules();

  async function call(method, url, body) {
    const r = await fetch(url, {
      method,
      headers: { authorization: 'Bearer owner', 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined
    });
    if (r.status === 404) return null;
    const json = await r.json();
    if (!r.ok) throw new Error(`база: ${method} ${r.status} ${JSON.stringify(json).slice(0, 300)}`);
    return json;
  }

  const db = {
    host: `127.0.0.1:${port}`,
    direct: host,
    line,
    /** Підмінити правила бази; без аргументу — вернути справжні. */
    rules: real,
    setRules,
    project,
    base,
    /** Записати документ цілком. */
    set: (doc, data) => call('PATCH', `${base}/${doc}`, { fields: fieldsOf(data) }),
    setRaw: (doc, fields) => call('PATCH', `${base}/${doc}`, { fields }),
    /** Прочитати документ; немає — null. */
    get: async (doc) => {
      const r = await call('GET', `${base}/${doc}`);
      return r?.fields ? unwrapFields(r.fields) : null;
    },
    /** Уся колекція: [{ id, … }]. */
    list: async (col) => {
      const r = await call('GET', `${base}/${col}?pageSize=300`);
      // назва документа — останньою: поле id усередині її не підмінить
      return (r?.documents || []).map((d) => ({ ...unwrapFields(d.fields), id: d.name.split('/').pop() }));
    },
    find: async (col, field, value) => (await db.list(col)).filter((x) => x[field] === value),
    /** Прибрати все, крім каталогу й налаштувань: першу базу читає
     *  сервер сайту, і порожньою він її побачити не має — навіть на
     *  мить, поки поруч іде інший сценарій. */
    clear: async () => {
      const { collectionIds = [] } = (await call('POST', `${base}:listCollectionIds`, { pageSize: 300 })) || {};
      for (const col of collectionIds.filter((x) => !['published', 'settings'].includes(x))) {
        for (const { id } of await db.list(col)) await call('DELETE', `${base}/${col}/${encodeURIComponent(id)}`);
      }
    }
  };
  return db;
}

/** Живий каталог: одне публічне читання на добу, далі — з диска. */
export async function liveCatalog({ dir, project, fresh }) {
  const file = join(dir, 'catalog.json');
  const read = () => JSON.parse(readFileSync(file, 'utf8')).fields;
  try {
    if (!fresh && Date.now() - statSync(file).mtimeMs < DAY) return read();
  } catch {
    /* ще не читали */
  }
  try {
    const r = await fetch(
      `https://firestore.googleapis.com/v1/projects/${project}/databases/(default)/documents/published/catalog`,
      { signal: AbortSignal.timeout(10_000) }
    );
    if (!r.ok) throw new Error('відповідь ' + r.status);
    const text = await r.text();
    if (!JSON.parse(text).fields?.products) throw new Error('у відповіді немає товарів');
    writeFileSync(file, text);
  } catch (e) {
    try {
      const old = read();
      console.log(`  ! живий каталог не прочитався (${e.message}) — беремо збережений раніше`);
      return old;
    } catch {
      throw new Error('живий каталог не прочитався, а збереженого немає: ' + e.message);
    }
  }
  return read();
}
