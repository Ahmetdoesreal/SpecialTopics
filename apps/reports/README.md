# apps/reports

The organizer's report screen: per-event ticket counts (minted, transferred,
used) and gate check-ins by hour.

Until API-14 serves `/reports/*` the screen renders the sample payload in
`src/data/sample.js`, which has the same shape. DATA-09 computes these counts
from the RDF store with SPARQL.

## Run

```bash
npm run dev --workspace @campus-tickets/reports
```

The dev server listens on <http://127.0.0.1:5176>.
