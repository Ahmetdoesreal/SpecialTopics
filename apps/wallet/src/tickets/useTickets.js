import { useCallback, useEffect, useRef, useState } from "react";
import { NetworkError } from "../api/walletApi.js";

function initialState(cache, publicKey) {
  const saved = cache?.read(publicKey);
  // A saved list is shown at once and refreshed in place (WALLET-06).
  return saved
    ? { status: "refreshing", tickets: sortTickets(saved.tickets), savedAt: saved.savedAt, fromCache: true }
    : { status: "loading", tickets: [], savedAt: null, fromCache: false };
}

/**
 * Tickets held by `publicKey`, each joined with its event (name, venue, dates).
 * loading -> ready { tickets } | error { error }; refresh() reloads in place.
 * An event that cannot be loaded leaves the ticket card with `event: null`.
 *
 * With `cache` (WALLET-06) the last list read for the key is shown at once,
 * every successful read is saved, and when the network fails the saved list
 * stays on screen: `offline` is true and `savedAt` says how old it is. Coming
 * back online (the browser's `online` event) refreshes by itself.
 */
export function useTickets(api, publicKey, { cache = null, now = Date.now, events = globalThis.window } = {}) {
  const [state, setState] = useState(() => initialState(cache, publicKey));
  const request = useRef(0);

  const load = useCallback(async () => {
    const id = ++request.current;
    setState((previous) => ({ ...previous, status: previous.tickets.length ? "refreshing" : "loading" }));
    try {
      const tickets = await api.listTickets(publicKey);
      const eventIds = [...new Set(tickets.map((ticket) => ticket.event_id))];
      const found = new Map(
        await Promise.all(
          eventIds.map(async (eventId) => [eventId, await api.getEvent(eventId).catch(() => null)]),
        ),
      );
      if (id !== request.current) return;
      const joined = sortTickets(tickets.map((ticket) => ({ ...ticket, event: found.get(ticket.event_id) })));
      // Keep a saved event when this read could not load it (the card keeps its name and date).
      const saved = cache?.read(publicKey);
      const savedEvents = new Map((saved?.tickets ?? []).map((t) => [t.event_id, t.event]));
      const complete = joined.map((t) => (t.event ? t : { ...t, event: savedEvents.get(t.event_id) ?? null }));
      cache?.write(publicKey, complete);
      setState({ status: "ready", tickets: complete, savedAt: now(), fromCache: false });
    } catch (error) {
      if (id === request.current) setState((previous) => ({ ...previous, status: "error", error }));
    }
  }, [api, publicKey, cache, now]);

  useEffect(() => {
    setState(initialState(cache, publicKey));
    load();
    return () => {
      request.current += 1; // ignore answers that arrive after unmount or a key change
    };
  }, [load, cache, publicKey]);

  useEffect(() => {
    if (!events?.addEventListener) return undefined;
    const back = () => load();
    events.addEventListener("online", back);
    return () => events.removeEventListener("online", back);
  }, [events, load]);

  const offline = state.status === "error" && state.error instanceof NetworkError && state.tickets.length > 0;
  return { ...state, offline, refresh: load };
}

const STATUS_ORDER = { assigned: 0, used: 1, void: 2, unassigned: 3 };

/** Usable tickets first, then by event start, then by id. */
export function sortTickets(tickets) {
  return [...tickets].sort(
    (a, b) =>
      (STATUS_ORDER[a.status] ?? 9) - (STATUS_ORDER[b.status] ?? 9) ||
      (a.event?.starts_at ?? "").localeCompare(b.event?.starts_at ?? "") ||
      a.id.localeCompare(b.id),
  );
}
