/**
 * Event detail numbers from GET /tickets?event_id= (PANEL-08).
 *
 *   minted       every ticket output the mint created
 *   sold         assigned to a holder at some point (assigned or used)
 *   transferred  moved holder-to-holder at least once (transfer_count > 0)
 *   used         checked in at the gate
 *   unassigned   still with the club, can be assigned
 *   void         replaced by the organizer (lost key, API-05 reissue)
 */

export const TICKET_FILTERS = Object.freeze([
  { key: "all", label: "Tümü" },
  { key: "sold", label: "Satılan" },
  { key: "transferred", label: "Devredilen" },
  { key: "used", label: "Kullanılan" },
  { key: "unassigned", label: "Atanmamış" },
  { key: "void", label: "Geçersiz" },
]);

const MATCH = {
  all: () => true,
  sold: (t) => t.status === "assigned" || t.status === "used",
  transferred: (t) => (t.transfer_count ?? 0) > 0,
  used: (t) => t.status === "used",
  unassigned: (t) => t.status === "unassigned",
  void: (t) => t.status === "void",
};

export function filterTickets(tickets, key) {
  return tickets.filter(MATCH[key] ?? MATCH.all);
}

export function summarizeTickets(tickets, event) {
  const count = (key) => filterTickets(tickets, key).length;
  const sold = count("sold");
  const used = count("used");
  return {
    capacity: event?.capacity ?? null,
    minted: tickets.length,
    sold,
    transferred: count("transferred"),
    used,
    unassigned: count("unassigned"),
    void: count("void"),
    // Share of sold tickets that came through the gate; null before any sale.
    turnout: sold === 0 ? null : used / sold,
  };
}

const STATUS_ORDER = { used: 0, assigned: 1, unassigned: 2, void: 3 };

/** Used first, then sold, then the club's, then void; by mint outpoint inside. */
export function sortTickets(tickets) {
  return [...tickets].sort(
    (a, b) => (STATUS_ORDER[a.status] ?? 9) - (STATUS_ORDER[b.status] ?? 9) || a.id.localeCompare(b.id, "en"),
  );
}
