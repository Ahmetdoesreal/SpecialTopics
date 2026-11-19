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
