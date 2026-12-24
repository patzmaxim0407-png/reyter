'use client';

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { User } from 'firebase/auth';
import * as fb from '@/lib/firebase';
import { giftKeep, giftMine } from '@/lib/gift-api';
import { giftPhone } from '@/lib/gift-form';
import { EMAIL_RE } from '@/lib/order';
import { createWallet, freshWallet, type WalletAdded, type WalletState } from '@/lib/wallet';

const url = async () => String(((await fb.loadNotifySettings()) as { workerUrl?: string } | null)?.workerUrl || '');

/** Телефон і пошту пишуть по літері, а питати можна десять разів на
 *  хвилину: чекаємо, поки допишуть. */
const TYPING = 700;
/** Частіше по повернених на вкладку не перепитуємо. */
const FRESH = 60_000;

/** Код щойно пустили в хід — хай залишок буде видно й у кабінеті.
 *  Гостеві нічого не робить, і нікому про себе не каже. */
export async function keepQuietly(code: string): Promise<void> {
  try {
    const a = fb.auth();
    await a?.authStateReady();
    const idToken = await a?.currentUser?.getIdToken();
    if (idToken) await giftKeep(await url(), { idToken, code });
  } catch {
    /* сертифікат застосується й без цього */
  }
}

/** Сертифікати людини — для кабінету й оформлення.
 *
 *  user: undefined — вхід ще не зʼясовано, null — гість.
 *  phone, email — як вписано; неповні не питаємо зовсім. За ними
 *  приходить лише підказка, самі картки — тільки за входом.
 *
 *  Нічого не чекає і не кидає: оформлення може про все це забути. */
export function useWallet(
  user: User | null | undefined,
  { phone = '', email = '' }: { phone?: string; email?: string } = {}
): WalletState & { add(code: string): Promise<WalletAdded>; retry(): Promise<void> } {
  const [wallet] = useState(() =>
    createWallet({
      mine: async (input) => giftMine(await url(), input),
      keep: async (input) => giftKeep(await url(), input)
    })
  );

  const mail = email.trim().toLowerCase();
  const about = useMemo(() => ({ phone: giftPhone(phone), email: EMAIL_RE.test(mail) ? mail : '' }), [phone, mail]);
  const [typed, setTyped] = useState(about);
  useEffect(() => {
    const timer = setTimeout(() => setTyped(about), TYPING);
    return () => clearTimeout(timer);
  }, [about]);

  useEffect(() => wallet.set(user, typed), [wallet, user, typed]);

  /* Міг щойно купити чи витратити в сусідній вкладці. */
  useEffect(() => {
    let at = Date.now();
    const again = () => {
      if (document.hidden || Date.now() - at < FRESH) return;
      at = Date.now();
      void wallet.retry();
    };
    document.addEventListener('visibilitychange', again);
    return () => document.removeEventListener('visibilitychange', again);
  }, [wallet]);

  const state = useSyncExternalStore(wallet.subscribe, wallet.get, wallet.get);
  const add = useCallback((code: string) => wallet.add(code), [wallet]);
  const retry = useCallback(() => wallet.retry(), [wallet]);

  /* Людина вже інша, а стан дізнається про це лише після кадру —
     чужих карток не показуємо й на цю мить. */
  const same = user !== undefined && state.uid === (user?.uid ?? '');
  const now = same ? state : freshWallet(user);
  /* Номер уже міняють: підказка за старим зникає одразу, а не коли
     допишуть новий. */
  return { ...now, hint: typed === about ? now.hint : '', add, retry };
}
