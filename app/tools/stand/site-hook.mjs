/* Підвантажується в next dev через NODE_OPTIONS=--import. Серверна
   частина сайту читає базу звичайним fetch за зашитою адресою —
   завертаємо його в емулятор, щоб не правити код магазину. Решту
   запитів на запис не випускаємо. */
import { appendFileSync } from 'node:fs';

const HOST = process.env.STAND_FIRESTORE;
const real = globalThis.fetch;

if (HOST) {
  globalThis.fetch = function standFetch(input, init) {
    const u = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    const method = String(init?.method || input?.method || 'GET').toUpperCase();
    if (u.host === 'firestore.googleapis.com') {
      const to = `http://${HOST}${u.pathname}${u.search}`;
      return real.call(this, input instanceof Request ? new Request(to, input) : to, init);
    }
    if (method !== 'GET' && method !== 'HEAD' && !['localhost', '127.0.0.1'].includes(u.hostname)) {
      appendFileSync(process.env.STAND_VIOLATIONS, `сервер сайту пише назовні: ${method} ${u.host}${u.pathname}\n`);
      return Promise.reject(new Error('стенд: запис назовні заборонено'));
    }
    return real.call(this, input, init);
  };
}
