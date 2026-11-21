import { useCallback, useEffect, useRef, useState } from "react";
import { signWithWallet } from "../gate/gateMessage.js";
import { signSouvenirWithWallet } from "../souvenir/souvenirTx.js";
import { signTransferWithWallet } from "../transfers/transferPsbt.js";
import { openWalletStore } from "./storage.js";
import {
  RestoreError,
  confirmBackup,
  createWallet,
  loadWallet,
  readRecoveryPhrase,
  requestPersistentStorage,
  restoreWallet,
} from "./wallet.js";

/**
 * Wallet state for the UI: loading -> empty | ready, create(): creating -> ready.
 * Errors land in { status: "error", message } (storage unavailable, create failed).
 */
export function useWallet({ openStore = openWalletStore, storage, now } = {}) {
  const [state, setState] = useState({ status: "loading" });
  const storeRef = useRef(null);

  useEffect(() => {
    let cancelled = false;
    let opened = null;
    (async () => {
      try {
        opened = await openStore();
        if (cancelled) return opened.close();
        storeRef.current = opened;
        const wallet = await loadWallet(opened);
        if (!cancelled) setState(wallet ? { status: "ready", wallet } : { status: "empty" });
      } catch (error) {
        if (!cancelled) setState({ status: "error", message: error.message });
      }
    })();
    return () => {
      cancelled = true;
      storeRef.current = null;
      opened?.close();
    };
  }, [openStore]);

  const create = useCallback(async () => {
    const store = storeRef.current;
    if (!store) return;
    setState({ status: "creating" });
    try {
      const wallet = await createWallet(store, { now });
      await requestPersistentStorage(storage);
      if (storeRef.current === store) setState({ status: "ready", wallet });
    } catch (error) {
      if (storeRef.current === store) setState({ status: "error", message: error.message });
    }
  }, [now, storage]);

  /**
   * Restore from typed words. A bad phrase throws RestoreError and leaves the
   * state "empty" (the form shows why); storage failures go to "error".
   */
  const restore = useCallback(
    async (text) => {
      const store = storeRef.current;
      if (!store) return;
      setState({ status: "restoring" });
      try {
        const wallet = await restoreWallet(store, text, { now });
        await requestPersistentStorage(storage);
        if (storeRef.current === store) setState({ status: "ready", wallet });
      } catch (error) {
        if (storeRef.current !== store) return;
        if (error instanceof RestoreError) {
          setState({ status: "empty" });
          throw error;
        }
        setState({ status: "error", message: error.message });
      }
    },
    [now, storage],
  );

  /** The recovery phrase, read on demand for the backup screen (never kept in state). */
  const revealPhrase = useCallback(async () => {
    const store = storeRef.current;
    if (!store) throw new Error("wallet is not open");
    return readRecoveryPhrase(store);
  }, []);

  const markBackedUp = useCallback(async () => {
    const store = storeRef.current;
    if (!store) throw new Error("wallet is not open");
    const wallet = await confirmBackup(store, { now });
    if (storeRef.current === store) setState({ status: "ready", wallet });
  }, [now]);

  /**
   * Sign a gate challenge for a ticket with the stored holder key (WALLET-07).
   * Expired or unknown-version challenges are refused before the key is loaded
   * (WALLET-08: ChallengeError with the reason).
   */
  const sign = useCallback(
    async (challenge, ticket) => {
      const store = storeRef.current;
      if (!store) throw new Error("wallet is not open");
      const clock = now ? () => now().getTime() : Date.now;
      return signWithWallet(store, challenge, ticket, { now: clock });
    },
    [now],
  );

  /**
   * Check a transfer request's PSBT and sign the ticket input (WALLET-11).
   * Throws PsbtCheckError when the PSBT is not the agreed move; nothing is signed then.
   */
  const signTransfer = useCallback(async (request, ticket) => {
    const store = storeRef.current;
    if (!store) throw new Error("wallet is not open");
    return signTransferWithWallet(store, request, ticket);
  }, []);

  /** Build and sign the holder-only souvenir spend (WALLET-14); throws SouvenirError. */
  const signSouvenir = useCallback(async (souvenir) => {
    const store = storeRef.current;
    if (!store) throw new Error("wallet is not open");
    return signSouvenirWithWallet(store, souvenir);
  }, []);

  return { ...state, create, restore, revealPhrase, markBackedUp, sign, signTransfer, signSouvenir };
}
