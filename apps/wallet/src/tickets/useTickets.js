import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Tickets held by `publicKey`, each joined with its event (name, venue, dates).
 * loading -> ready { tickets } | error { error }; refresh() reloads in place.
 * An event that cannot be loaded leaves the ticket card with `event: null`.
 */
export function useTickets(api, publicKey) {
  const [state, setState] = useState({ status: "loading", tickets: [] });
  const request = useRef(0);

  const load = useCallback(async () => {
    const id = ++request.current;
    setState((previous) => ({ ...previous, status: previous.tickets.length ? "refreshing" : "loading" }));
    try {
      const tickets = await api.listTickets(publicKey);
      const eventIds = [...new Set(tickets.map((ticket) => ticket.event_id))];
      const events = new Map(
        await Promise.all(
          eventIds.map(async (eventId) => [eventId, await api.getEvent(eventId).catch(() => null)]),
        ),
      );
      if (id !== request.current) return;
      setState({
        status: "ready",
        tickets: sortTickets(tickets.map((ticket) => ({ ...ticket, event: events.get(ticket.event_id) }))),
      });
    } catch (error) {
      if (id === request.current) setState((previous) => ({ ...previous, status: "error", error }));
    }
  }, [api, publicKey]);

  useEffect(() => {
    load();
    return () => {
      request.current += 1; // ignore answers that arrive after unmount or a key change
    };
  }, [load]);

  return { ...state, refresh: load };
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
