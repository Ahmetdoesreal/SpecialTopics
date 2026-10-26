/**
 * Sample report data, shaped like the future `/reports/*` responses (API-14).
 * DATA-09 computes the same counts with SPARQL; until the API serves them the
 * report screen renders this fixture.
 *
 * - `events[]`: one row per event. `minted` tickets exist on chain,
 *   `transferred` have moved at least once after assignment, `used` were
 *   checked in at the gate.
 * - `checkins_by_hour[]`: gate check-ins per event, bucketed by the hour they
 *   happened (UTC, ISO 8601).
 */
export const SAMPLE_REPORT = Object.freeze({
  generated_at: "2027-05-21T09:00:00Z",
  events: [
    {
      event_id: "0b6f1c4e-5a3d-4c1e-9f2a-1d3e5f7a9b01",
      name: "Bahar Şenliği 2027",
      starts_at: "2027-05-14T15:00:00Z",
      capacity: 300,
      minted: 300,
      transferred: 41,
      used: 262,
    },
    {
      event_id: "0b6f1c4e-5a3d-4c1e-9f2a-1d3e5f7a9b02",
      name: "Caz Gecesi",
      starts_at: "2027-04-22T17:30:00Z",
      capacity: 120,
      minted: 120,
      transferred: 18,
      used: 97,
    },
    {
      event_id: "0b6f1c4e-5a3d-4c1e-9f2a-1d3e5f7a9b03",
      name: "Mezuniyet Konseri",
      starts_at: "2027-06-28T16:00:00Z",
      capacity: 250,
      minted: 250,
      transferred: 12,
      used: 0,
    },
    {
      event_id: "0b6f1c4e-5a3d-4c1e-9f2a-1d3e5f7a9b04",
      name: "Akustik Akşam",
      starts_at: "2027-03-10T18:00:00Z",
      capacity: 80,
      minted: 80,
      transferred: 6,
      used: 71,
    },
  ],
  checkins_by_hour: [
    { event_id: "0b6f1c4e-5a3d-4c1e-9f2a-1d3e5f7a9b01", hour: "2027-05-14T13:00:00Z", count: 18 },
    { event_id: "0b6f1c4e-5a3d-4c1e-9f2a-1d3e5f7a9b01", hour: "2027-05-14T14:00:00Z", count: 96 },
    { event_id: "0b6f1c4e-5a3d-4c1e-9f2a-1d3e5f7a9b01", hour: "2027-05-14T15:00:00Z", count: 104 },
    { event_id: "0b6f1c4e-5a3d-4c1e-9f2a-1d3e5f7a9b01", hour: "2027-05-14T16:00:00Z", count: 31 },
    { event_id: "0b6f1c4e-5a3d-4c1e-9f2a-1d3e5f7a9b01", hour: "2027-05-14T17:00:00Z", count: 13 },
    { event_id: "0b6f1c4e-5a3d-4c1e-9f2a-1d3e5f7a9b02", hour: "2027-04-22T16:00:00Z", count: 22 },
    { event_id: "0b6f1c4e-5a3d-4c1e-9f2a-1d3e5f7a9b02", hour: "2027-04-22T17:00:00Z", count: 61 },
    { event_id: "0b6f1c4e-5a3d-4c1e-9f2a-1d3e5f7a9b02", hour: "2027-04-22T18:00:00Z", count: 14 },
    { event_id: "0b6f1c4e-5a3d-4c1e-9f2a-1d3e5f7a9b04", hour: "2027-03-10T17:00:00Z", count: 29 },
    { event_id: "0b6f1c4e-5a3d-4c1e-9f2a-1d3e5f7a9b04", hour: "2027-03-10T18:00:00Z", count: 42 },
  ],
});
