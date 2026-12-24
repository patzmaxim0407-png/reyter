/* Справжній код із worker/ у справжньому workerd (miniflare).
   Назовні він не виходить: кожен fetch воркера приходить сюди. */
import { execFileSync } from 'node:child_process';
import { createWriteStream, existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { openLink, wrapper } from './link.mjs';
import { adopt, freePort } from './procs.mjs';

export const ADMIN_KEY = 'stand-admin-key';
export const MONO_TOKEN = 'stand-mono-token';

const plain = (html) =>
  String(html).replace(/<style[\s\S]*?<\/style>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;|\u00a0/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();

let before = '';
/** Воркер, який ще не чув про сертифікати: worker.js перед комітом, що
 *  додав gifts.js. Сайт і воркер викладають окремо, тож день, коли
 *  сайт новий, а воркер такий, — справжній. */
export function oldWorker(root) {
  if (before) return before;
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 1e8 });
  const born = git('log', '--format=%H', '--diff-filter=A', '--', 'worker/gifts.js').trim().split('\n').pop();
  if (!born) throw new Error('в історії немає коміту, що додав worker/gifts.js');
  return (before = git('show', born + '^:worker/worker.js'));
}

export async function openWorker({ root, dir, port, site, db, bank, violation, name = 'worker', old = false }) {
  const { Miniflare, Response } = createRequire(join(root, 'app/package.json'))('miniflare');
  // STAND_WORKER — тека з іншою версією воркера: його пишуть окремою гілкою
  const src = process.env.STAND_WORKER || join(root, 'worker');
  // реєстр сертифікатів зʼявляється разом із worker/index.js; доти воркер — один файл
  const ledger = !old && existsSync(join(src, 'index.js')) && existsSync(join(src, 'gifts.js'));
  const module = (name) => ({ type: 'ESModule', path: join(src, name), contents: readFileSync(join(src, name), 'utf8') });

  const out = {
    /** Повідомлення в Telegram: { chat, text, entities }. */
    telegram: [],
    /** Листи: { to, subject, html, text }. */
    mails: [],
    /** Події Meta CAPI. */
    meta: [],
    /** Скільки наступних запитів зламати: out.fail.telegram = 1. */
    fail: { telegram: 0, resend: 0, meta: 0, firestore: 0 },
    /** Скільки мс відповідають Telegram і Resend. */
    slow: { telegram: 0, resend: 0 },
    /** Що обірвалось на півдорозі, бо покупець пішов: { who, text }. */
    cut: [],
    reset() {
      out.telegram.length = out.mails.length = out.meta.length = out.cut.length = 0;
      out.slow.telegram = out.slow.resend = 0;
      for (const k of Object.keys(out.fail)) out.fail[k] = 0;
    }
  };
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const broken = (who) => out.fail[who] > 0 && out.fail[who]-- > 0;

  async function outbound(req) {
    const u = new URL(req.url);
    const body = async () => JSON.parse((await req.text()) || '{}');
    if (u.host === 'stand.internal') {
      link.held(u.searchParams.get('id'), Number(u.searchParams.get('n')));
      return new Response('ok');
    }
    const call = req.headers.get('x-stand-call');
    if (link.dead(call)) {
      out.cut.push({ who: u.host, text: 'не почалось' });
      return json({ error: 'stand: обірвано' }, 499);
    }
    /** Дочекатись повільного сервісу; false — за цей час усе обірвалось. */
    const arrives = async (who, text) => {
      if (out.slow[who]) await sleep(out.slow[who]);
      if (!link.dead(call)) return true;
      out.cut.push({ who, text });
      return false;
    };

    if (u.host === 'firestore.googleapis.com') {
      if (req.method !== 'GET') {
        violation(`воркер пише в базу: ${req.method} ${u.pathname}`);
        return json({ error: 'stand' }, 403);
      }
      if (broken('firestore')) return json({ error: 'stand' }, 503);
      const auth = req.headers.get('authorization');
      const r = await fetch(`http://${db.direct}${u.pathname}${u.search}`, { headers: auth ? { authorization: auth } : {} });
      return new Response(await r.text(), { status: r.status, headers: { 'content-type': 'application/json' } });
    }
    if (u.host === 'api.monobank.ua' && u.pathname.startsWith('/api/merchant/')) {
      const r = bank.api(req.method, u.pathname.slice('/api/merchant'.length), u.searchParams, req.headers, req.method === 'POST' ? await body() : undefined);
      return json(r.json, r.status);
    }
    if (u.host === 'api.telegram.org' && u.pathname.endsWith('/sendMessage')) {
      if (broken('telegram')) return json({ ok: false, description: 'stand' }, 500);
      const m = await body();
      if (!(await arrives('telegram', m.text))) return json({ ok: false }, 499);
      out.telegram.push({ chat: String(m.chat_id), text: m.text, entities: m.entities });
      return json({ ok: true, result: { message_id: out.telegram.length } });
    }
    if (u.href === 'https://api.resend.com/emails' && req.method === 'POST') {
      if (broken('resend')) return json({ message: 'stand' }, 500);
      const m = await body();
      if (!(await arrives('resend', m.subject))) return json({ message: 'stand' }, 499);
      out.mails.push({ to: [m.to].flat().join(','), subject: m.subject, html: m.html, text: plain(m.html) });
      return json({ id: 'mail-' + out.mails.length });
    }
    if (u.host === 'graph.facebook.com') {
      if (broken('meta')) return json({ error: { message: 'stand' } }, 500);
      out.meta.push(...((await body()).data || []));
      return json({ events_received: 1 });
    }
    violation(`воркер пішов назовні: ${req.method} ${u.host}${u.pathname}`);
    return json({ error: 'stand' }, 502);
  }

  const log = createWriteStream(join(dir, `logs/${name}.log`), { flags: 'a' });
  const inner = await freePort();
  const link = await openLink({ port, to: inner });
  const entry = { type: 'ESModule', path: join(src, 'stand-entry.js'), contents: wrapper(ledger ? 'index.js' : 'worker.js') };
  const mf = new Miniflare({
    host: '127.0.0.1',
    port: inner,
    modulesRoot: src,
    modules: ledger
      ? [entry, ...['index.js', 'worker.js', 'gifts.js'].map(module)]
      : [entry, old ? { ...module('worker.js'), contents: oldWorker(root) } : module('worker.js')],
    // дата з wrangler.jsonc новіша, ніж уміє тутешній workerd
    compatibilityDate: '2026-08-01',
    compatibilityFlags: ['nodejs_als'],
    ...(ledger ? { durableObjects: { GIFTS: { className: 'GiftLedger', useSQLite: true } } } : {}),
    kvNamespaces: ['CAPI_PENDING'],
    cf: false,
    bindings: {
      MONO_TOKEN,
      ADMIN_KEY,
      TG_TOKEN: 'stand-tg-token',
      TG_CHAT: '1001',
      RESEND_KEY: 'stand-resend-key',
      MAIL_FROM: 'REYTER <stand@example.com>',
      META_CAPI_TOKEN: 'stand-meta-token',
      ALLOW_ORIGIN: site
    },
    outboundService: outbound,
    handleStructuredLogs: ({ level, message }) => void log.write(`${level}: ${message}\n`),
    handleRuntimeStdio: (stdout, stderr) => {
      stdout.pipe(log);
      stderr.pipe(log);
    }
  });
  await mf.ready;
  adopt('workerd');

  const url = `http://127.0.0.1:${port}`;
  const ask = async (body) => {
    const r = await fetch(url, { method: 'POST', headers: { origin: site, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { http: r.status, ...(await r.json()) };
  };
  return {
    url,
    out,
    link,
    ledger,
    /** Запит до воркера повз сайт: ask({ type: 'pay-paid', orderNum }). */
    ask,
    /** Те саме з ключем адмінки. */
    admin: (body) => ask({ ...body, key: ADMIN_KEY }),
    close: async () => {
      link.close();
      await mf.dispose();
      log.end();
    }
  };
}
