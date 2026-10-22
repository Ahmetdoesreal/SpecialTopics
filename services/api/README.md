# services/api

The only module that serves HTTP. Every endpoint follows `contracts/openapi.yaml`
(same paths, methods and `operationId`s); errors are RFC 9457
`application/problem+json` as in `contracts/schemas/error.schema.json`.

## v1 (API-01)

`/events` CRUD backed by an in-memory repository. Oxigraph and SHACL validation
replace it in v2 (`API-02`).

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/events` | sorted by `starts_at`, then `id` |
| `POST` | `/events` | `201` + `Location`; id is a slug of the name |
| `GET` | `/events/{event_id}` | `404` if missing |
| `PUT` | `/events/{event_id}` | full replace, only while `status` is `draft` (`409` otherwise) |
| `DELETE` | `/events/{event_id}` | only while `status` is `draft` |

Validation error codes match the organizer panel's mock API (`required`,
`unknown_field`, `invalid_date_time`, `ends_before_start`, `out_of_range`,
`invalid_money`, `invalid_currency`, `resale_cap_exceeds_price`, ...).

## Run

```bash
uv run uvicorn campus_tickets_api.app:app --reload
```

Interactive docs: http://localhost:8000/docs

## Gate (API-10)

| Method | Path | Notes |
| --- | --- | --- |
| `POST` | `/gate/challenge` | `{event_id, gate_id}` → `201` GateChallenge; nonce is 32 random bytes, lives 60 s (max 120) |
| `POST` | `/gate/verify` | GateResponse → `200` GateVerifyResult (`accepted` / `rejected` + `reason`) |

Verification follows `contracts/gate-message-v1.md` §6 exactly: version →
shape → expiry → nonce (issued here for the same event/gate/times, unused) →
current holder at the current outpoint (or `ticket_void`) → low-S signature over
the tagged digest → first use only (`already_used` returns `first_checkin_at`).
A nonce is burned as soon as it is matched, so it can never be tried twice.
A body without a valid `ticket_id` gets `422`, since a GateVerifyResult must name
the ticket. Challenges and tickets are in memory in v1; API-04 fills tickets.
