# apps/reports

The organizer's report screen: per-event ticket counts (minted, transferred,
used) and gate check-ins by hour.

The screen reads `GET /reports/summary` from services/api (API-14), which counts
with SPARQL over the RDF store (DATA-09, DATA-10). `src/data/sample.js` has the
same shape and is shown with `VITE_CAMPUS_TICKETS_API=sample`.

## Run

```bash
npm run dev --workspace @campus-tickets/reports
```

The dev server listens on <http://127.0.0.1:5176>.

The Vite server proxies `/api` to `CAMPUS_TICKETS_API_URL` (default
`http://127.0.0.1:8000`). For the sample data, without a server:

```bash
VITE_CAMPUS_TICKETS_API=sample npm run dev --workspace @campus-tickets/reports
```

## Live data and event detail (MODEL-09)

- **Organizer token**: every `/reports/*` call needs the organizer key (API-13), the
  same one the organizer panel uses. It is asked for first, kept in sessionStorage
  (gone when the tab closes) and sent as `Authorization: Bearer …`. A 401/403 opens
  the form again with "Anahtar reddedildi."
- **Overview**: the counts and hourly check-ins come from `/reports/summary`. An
  event with nothing minted shows "—" for attendance instead of dividing by zero.
- **Event detail**: an event's name in the table (or "… ayrıntısı" above it) opens
  `GET /reports/events/{id}?tz=Europe/Istanbul` and `/reports/events/{id}/transfers`:
  the counts, gate entries per hour in Istanbul time (the table view has a column per
  gate) and, for each ticket that moved, its current holder, number of transfers and
  last price.

## Transfer chain and CSV export (MODEL-10)

- **Devir zinciri**: under "Bilet hareketleri" the event detail draws one ticket's
  chain left to right: the organizer (minted, not yet assigned), then every holder it
  passed to. The assignment arrow and transfer arrows have their own colour, and each
  is labelled ("Atama", "Devir 1 · 180") so colour is never the only cue. Hover or
  focus (Tab) an arrow for its sender, receiver, transaction, time (Istanbul) and
  block ("onay bekliyor" while unconfirmed). "Tablo" shows the same moves as a table.
  Holders are named "Sahip 1", "Sahip 2"… in order of first appearance; the full key
  is in the title of each name.
- The first ticket that moved is shown; a ticket's id in the table picks another.
- A move whose sender is not the previous holder is drawn dashed and labelled
  "eksik hareket", and a chain that does not end with the ticket's current holder
  gets a warning: both mean the store missed a move.
- **CSV olarak indir** saves `transfers-<event>-<YYYYMMDD>.csv`: one row per move of
  every ticket, in chain order, and one row with step 0 for each ticket that never
  moved, so the file counts every minted ticket. Columns: `event_id, ticket_id, step,
  kind, from_pubkey, to_pubkey, price, at, block_height, txid, outpoint,
  current_holder`. The file is UTF-8 with a byte-order mark and CRLF line ends
  (RFC 4180); text a spreadsheet would run as a formula (`= + - @`) starts with an
  apostrophe. The CSV is built in the browser from the transfer report already on
  screen: no extra request.

Code: `src/data/transferChain.js` (chain and CSV), `src/charts/TransferChain.jsx`.
Tests: `tests/model/transferChain.test.jsx`.
