/* Дорога між браузером і воркером: затримка мережі та обрив.

   Тутешній workerd доводить роботу до кінця, навіть коли сторінку
   закрили. Cloudflare — не зобовʼязаний: після відʼєднання живе лише
   те, що віддали в ctx.waitUntil. Тому макет обриває сам: клієнт
   пішов, у waitUntil порожньо — решту запитів воркера не випускаємо. */
import { createServer, request as send } from 'node:http';
import { connect, createServer as createTcp } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';

/** Обгортка довкола справжнього воркера: кожен його запит назовні
 *  несе номер виклику, а кожен waitUntil стає відомий стенду. */
export const wrapper = (entry) => `
import { AsyncLocalStorage } from 'node:async_hooks';
import app from './${entry}';
export * from './${entry}';
const call = new AsyncLocalStorage();
const real = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const id = call.getStore();
  if (!id) return real(input, init);
  const r = new Request(input, init);
  r.headers.set('x-stand-call', id);
  return real(r);
};
const tell = (id, n) => real('http://stand.internal/held?id=' + id + '&n=' + n).then((r) => r.text()).catch(() => {});
export default {
  ...app,
  fetch(request, env, ctx) {
    const id = request.headers.get('x-stand-call');
    if (!id) return app.fetch(request, env, ctx);
    return call.run(id, () => app.fetch(request, env, {
      passThroughOnException() {},
      waitUntil(p) {
        const told = tell(id, 1);
        ctx.waitUntil(Promise.resolve(p).catch(() => {}).then(() => told).then(() => tell(id, -1)));
      }
    }));
  }
};`;

export async function openLink({ port, to }) {
  const link = {
    /** Мережа туди й назад, мс. */
    latency: 0,
    /** Обривати роботу воркера, коли клієнт пішов. */
    cut: true,
    /** Запити, що дійшли до воркера: { id, method, type, left, dead }. */
    calls: []
  };
  const byId = new Map();
  let seq = 0;

  const server = createServer(async (req, res) => {
    const half = link.latency / 2;
    const parts = [];
    for await (const part of req) parts.push(part);
    const body = Buffer.concat(parts);
    const one = { id: String(++seq), method: req.method, type: '', held: 0, left: false, dead: false, keepalive: false };
    try {
      one.type = JSON.parse(body.toString() || '{}').type || '';
    } catch {
      /* не наш формат */
    }
    byId.set(one.id, one);
    link.calls.push(one);
    res.on('close', async () => {
      if (res.writableFinished) return;
      // звістка про відʼєднання їде тією самою дорогою, що й запит
      await sleep(half + 30);
      one.left = true;
      if (link.cut && one.held <= 0) one.dead = true;
    });
    await sleep(half);
    const out = send({ host: '127.0.0.1', port: to, method: req.method, path: req.url, headers: { ...req.headers, 'x-stand-call': one.id } }, async (back) => {
      const chunks = [];
      for await (const c of back) chunks.push(c);
      await sleep(half);
      if (res.destroyed) return;
      const h = { ...back.headers };
      delete h['transfer-encoding'];
      delete h.connection;
      const answer = Buffer.concat(chunks);
      // у 204 тіла немає, і довжини теж не буває
      if (back.statusCode !== 204) h['content-length'] = String(answer.length);
      res.writeHead(back.statusCode, h).end(answer);
    });
    out.on('error', () => res.destroy());
    out.end(body);
  });
  await new Promise((ok, no) => server.on('error', no).listen(port, '127.0.0.1', ok));

  return Object.assign(link, {
    held(id, n) {
      const one = byId.get(id);
      if (!one) return;
      one.held += n;
      if (link.cut && one.left && one.held <= 0) one.dead = true;
    },
    /** Чи цей виклик воркера вже обірвано. */
    dead: (id) => !!byId.get(id)?.dead,
    close() {
      server.closeAllConnections();
      server.close();
    }
  });
}

/** Затримка до бази: байти йдуть у тому самому порядку, лише пізніше. */
export async function openDelay({ port, to }) {
  const line = { latency: 0 };
  const open = new Set();
  const server = createTcp((a) => {
    const b = connect(to, '127.0.0.1');
    for (const [from, into] of [[a, b], [b, a]]) {
      open.add(from);
      from.setNoDelay(true);
      let tail = Promise.resolve();
      const later = (fn) => {
        const due = sleep(line.latency / 2);
        tail = tail.then(() => due).then(fn);
      };
      from.on('data', (x) => later(() => into.destroyed || into.write(x)));
      from.on('end', () => later(() => into.end()));
      from.on('error', () => into.destroy());
      from.on('close', () => {
        open.delete(from);
        later(() => into.destroy());
      });
    }
  });
  await new Promise((ok, no) => server.on('error', no).listen(port, '127.0.0.1', ok));
  return Object.assign(line, {
    close() {
      for (const s of open) s.destroy();
      server.close();
    }
  });
}
