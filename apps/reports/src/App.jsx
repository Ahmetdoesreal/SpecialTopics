import { SAMPLE_REPORT } from "./data/sample.js";
import { eventsByDate, formatDate } from "./data/report.js";

/** Report screen shell; charts arrive in the next step. */
export function App({ report = SAMPLE_REPORT }) {
  return (
    <div className="reports">
      <header className="reports__header">
        <h1>Raporlar</h1>
        <p className="reports__hint">Örnek veri · {formatDate(report.generated_at)}</p>
      </header>
      <main className="reports__main">
        <ul>
          {eventsByDate(report).map((event) => (
            <li key={event.event_id}>{event.name}</li>
          ))}
        </ul>
      </main>
    </div>
  );
}
