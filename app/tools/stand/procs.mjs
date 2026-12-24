/* Дочірні процеси стенда: запуск, журнали й прибирання.

   Кожен процес — у власній групі: next dev і Chrome плодять своїх
   дітей, і вбити треба всіх разом. Перелік пишемо на диск: якщо сам
   стенд убили без прощання (kill -9), наступний запуск прибере
   залишки. Номер процесу система роздає повторно, тому звіряємо ще
   й час його старту — чужого не чіпаємо. */
import { execFileSync, spawn } from 'node:child_process';
import { openSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const mine = new Map(); // pid → { name, born, group }
let book = '';

const bornAt = (pid) => {
  try {
    return execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
};

function write() {
  if (!book) return;
  writeFileSync(book, JSON.stringify({
    owner: { pid: process.pid, born: bornAt(process.pid) },
    list: [...mine].map(([pid, x]) => ({ pid, ...x }))
  }));
}

function kill(pid, group, signal) {
  try {
    process.kill(group ? -pid : pid, signal);
  } catch {
    /* уже немає */
  }
}

/** Прибрати те, що лишилось від убитого стенда. Живий стенд у цій
 *  самій теці — помилка: два next dev в одній теці не вживаються. */
export function sweep(dir) {
  book = join(dir, 'processes.json');
  let was = null;
  try {
    was = JSON.parse(readFileSync(book, 'utf8'));
  } catch {
    /* першого разу файла немає */
  }
  if (was?.owner?.born && bornAt(was.owner.pid) === was.owner.born) {
    throw new Error(`стенд уже піднято в цій теці (процес ${was.owner.pid}) — дочекайтесь або зупиніть його`);
  }
  for (const x of was?.list ?? []) if (x.born && bornAt(x.pid) === x.born) kill(x.pid, x.group, 'SIGKILL');
  write();
}

export function start(name, cmd, args, { dir, env, cwd } = {}) {
  const log = join(dir, 'logs', name + '.log');
  const fd = openSync(log, 'w');
  const child = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: ['ignore', fd, fd], detached: true });
  child.log = () => readFileSync(log, 'utf8').slice(-1500);
  child.on('error', () => {});
  child.on('exit', () => {
    child.gone = true;
  });
  if (child.pid) {
    mine.set(child.pid, { name, born: bornAt(child.pid), group: true });
    write();
  }
  return child;
}

/** workerd запускає miniflare, а не ми: беремо на облік, щоб він не
 *  пережив стенда. */
export function adopt(name) {
  let out = '';
  try {
    out = execFileSync('/usr/bin/pgrep', ['-P', String(process.pid)], { encoding: 'utf8' });
  } catch {
    return;
  }
  /* Воркер піднімається заново перед кожним сценарієм. Номер мертвого
     система віддасть комусь іншому — у переліку йому не місце. */
  for (const [pid, x] of mine) if (!x.group && bornAt(pid) !== x.born) mine.delete(pid);
  for (const pid of out.split(/\s+/).map(Number).filter(Boolean)) {
    const born = bornAt(pid);
    if (born && !mine.has(pid)) mine.set(pid, { name, born, group: false });
  }
  write();
}

const stop = (signal) => {
  for (const [pid, x] of mine) if (x.group || bornAt(pid) === x.born) kill(pid, x.group, signal);
};

export async function stopAll() {
  stop('SIGTERM');
  await sleep(400);
  killNow();
}

/** Без очікувань — для обробника 'exit', де чекати вже не можна. */
export function killNow() {
  stop('SIGKILL');
  mine.clear();
  write();
}

export const freePort = () =>
  new Promise((done, fail) => {
    const s = createServer();
    s.on('error', fail);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => done(port));
    });
  });

/** Чекати, доки fn поверне щось правдиве. */
export async function until(what, fn, { timeout = 15_000, every = 100 } = {}) {
  const end = Date.now() + timeout;
  let last = '';
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      if (e?.fatal) throw e;
      last = e?.message || String(e);
    }
    if (Date.now() > end) throw new Error(`не дочекались: ${what}${last ? ` (${last})` : ''}`);
    await sleep(every);
  }
}
