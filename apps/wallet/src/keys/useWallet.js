import { useCallback, useEffect, useRef, useState } from "react";
import { signWithWallet } from "../gate/gateMessage.js";
import { openWalletStore } from "./storage.js";
import { createWallet, loadWallet, requestPersistentStorage } from "./wallet.js";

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

  /** Sign a gate challenge for a ticket with the stored holder key (WALLET-07). */
  const sign = useCallback(async (challenge, ticket) => {
    const store = storeRef.current;
    if (!store) throw new Error("wallet is not open");
    return signWithWallet(store, challenge, ticket);
  }, []);

  return { ...state, create, sign };
}
