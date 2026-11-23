import { useCallback, useEffect, useRef, useState } from "react";
import { signWithWallet } from "../gate/gateMessage.js";
import { signSouvenirWithWallet } from "../souvenir/souvenirTx.js";
import { signTransferWithWallet } from "../transfers/transferPsbt.js";
import { openWalletStore } from "./storage.js";
import {
  PinRuleError,
  RestoreError,
  confirmBackup,
  createWallet,
  loadWallet,
  protectWallet,
  readRecoveryPhrase,
  requestPersistentStorage,
  restoreWallet,
  unlockWallet,
  unlockedStore,
} from "./wallet.js";

/**
 * Wallet state for the UI: loading -> empty | locked | ready, create(pin):
 * creating -> ready. A PIN-sealed wallet (WALLET-03) starts "locked"; unlock(pin)
 * opens it for this page's session (the phrase stays in memory only, lock()
 * forgets it). A legacy plain wallet is "ready" with wallet.encrypted false
 * until protect(pin). Errors land in { status: "error", message }.
 * `pinOptions` go to sealPhrase (tests use fewer PBKDF2 iterations).
 */
export function useWallet({ openStore = openWalletStore, storage, now, pinOptions } = {}) {
  const [state, setState] = useState({ status: "loading" });
  const storeRef = useRef(null);
  const phraseRef = useRef(null); // the unlocked phrase of a sealed wallet

  useEffect(() => {
    let cancelled = false;
    let opened = null;
    (async () => {
      try {
        opened = await openStore();
        if (cancelled) return opened.close();
        storeRef.current = opened;
        const wallet = await loadWallet(opened);
        if (cancelled) return;
        if (!wallet) setState({ status: "empty" });
        else setState({ status: wallet.encrypted ? "locked" : "ready", wallet });
      } catch (error) {
        if (!cancelled) setState({ status: "error", message: error.message });
      }
    })();
    return () => {
      cancelled = true;
      storeRef.current = null;
      phraseRef.current = null;
      opened?.close();
    };
  }, [openStore]);

  /** A new wallet sealed with `pin`; PinRuleError for a PIN that is not allowed. */
  const create = useCallback(
    async (pin) => {
      const store = storeRef.current;
      if (!store) return;
      setState({ status: "creating" });
      try {
        const wallet = await createWallet(store, { now, pin, pinOptions });
        phraseRef.current = await unlockWallet(store, pin, { now });
        await requestPersistentStorage(storage);
        if (storeRef.current === store) setState({ status: "ready", wallet });
      } catch (error) {
        if (storeRef.current !== store) return;
        if (error instanceof PinRuleError) {
          setState({ status: "empty" });
          throw error;
        }
        setState({ status: "error", message: error.message });
      }
    },
    [now, storage, pinOptions],
  );

  /**
   * Restore from typed words, sealed with `pin`. A bad phrase throws RestoreError
   * (a bad PIN PinRuleError) and leaves the state "empty" (the form shows why);
   * storage failures go to "error".
   */
  const restore = useCallback(
    async (text, pin) => {
      const store = storeRef.current;
      if (!store) return;
      setState({ status: "restoring" });
      try {
        const wallet = await restoreWallet(store, text, { now, pin, pinOptions });
        phraseRef.current = await unlockWallet(store, pin, { now });
        await requestPersistentStorage(storage);
        if (storeRef.current === store) setState({ status: "ready", wallet });
      } catch (error) {
        if (storeRef.current !== store) return;
        if (error instanceof RestoreError || error instanceof PinRuleError) {
          setState({ status: "empty" });
          throw error;
        }
        setState({ status: "error", message: error.message });
      }
    },
    [now, storage, pinOptions],
  );

  /** Open a sealed wallet; throws WrongPinError or PinWaitError and stays locked. */
  const unlock = useCallback(
    async (pin) => {
      const store = storeRef.current;
      if (!store) throw new Error("wallet is not open");
      const phrase = await unlockWallet(store, pin, { now });
      if (storeRef.current !== store) return;
      phraseRef.current = phrase;
      setState((current) => ({ status: "ready", wallet: current.wallet }));
    },
    [now],
  );

  /** Forget the phrase of a sealed wallet until the PIN is entered again. */
  const lock = useCallback(() => {
    phraseRef.current = null;
    setState((current) =>
      current.wallet?.encrypted ? { status: "locked", wallet: current.wallet } : current,
    );
  }, []);

  /** Seal a legacy plain wallet with `pin` (migration); throws PinRuleError. */
  const protect = useCallback(
    async (pin) => {
      const store = storeRef.current;
      if (!store) throw new Error("wallet is not open");
      const phrase = await readRecoveryPhrase(store);
      const wallet = await protectWallet(store, pin, { pinOptions });
      phraseRef.current = phrase;
      if (storeRef.current === store) setState({ status: "ready", wallet });
    },
    [pinOptions],
  );

  /** Forgotten PIN: remove the wallet from this device (restore with the words). */
  const forget = useCallback(async () => {
    const store = storeRef.current;
    if (!store) throw new Error("wallet is not open");
    await store.clear();
    phraseRef.current = null;
    if (storeRef.current === store) setState({ status: "empty" });
  }, []);

  /** What signers read: the record, with the session's phrase when sealed. */
  const keyStore = useCallback(() => {
    const store = storeRef.current;
    if (!store) throw new Error("wallet is not open");
    if (phraseRef.current) return unlockedStore(store, phraseRef.current);
    return {
      async load() {
        const record = await store.load();
        if (record?.sealed) throw new Error("wallet is locked");
        return record; // legacy plain wallet
      },
    };
  }, []);

  /** The recovery phrase, read on demand for the backup screen (never kept in state). */
  const revealPhrase = useCallback(async () => {
    const store = storeRef.current;
    if (!store) throw new Error("wallet is not open");
    return phraseRef.current ?? readRecoveryPhrase(store);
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
      const clock = now ? () => now().getTime() : Date.now;
      return signWithWallet(keyStore(), challenge, ticket, { now: clock });
    },
    [now, keyStore],
  );

  /**
   * Check a transfer request's PSBT and sign the ticket input (WALLET-11).
   * Throws PsbtCheckError when the PSBT is not the agreed move; nothing is signed then.
   */
  const signTransfer = useCallback(
    async (request, ticket) => signTransferWithWallet(keyStore(), request, ticket),
    [keyStore],
  );

  /** Build and sign the holder-only souvenir spend (WALLET-14); throws SouvenirError. */
  const signSouvenir = useCallback(
    async (souvenir) => signSouvenirWithWallet(keyStore(), souvenir),
    [keyStore],
  );

  return {
    ...state,
    create,
    restore,
    unlock,
    lock,
    protect,
    forget,
    revealPhrase,
    markBackedUp,
    sign,
    signTransfer,
    signSouvenir,
  };
}
