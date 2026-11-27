import { Button, Card } from "@campus-tickets/ui";
import { PHASES, PHASE_LABELS } from "./checkinTiming.js";

const ms = (value) => (value === null ? "—" : `${Math.round(value)} ms`);

/**
 * GATE-06: how long check-ins take at this gate, per phase, against the 2 s
 * target. For setting up a gate and finding what is slow; hidden by default.
 */
export function TimingCard({ summary, onClear, onExport }) {
  const { count, underTarget, target, stats, bottleneck } = summary;
  return (
    <Card title="Zamanlama ölçümü">
      {count === 0 ? (
        <p className="gate__hint">Henüz ölçülmüş giriş yok. Bir bilet okutun.</p>
      ) : (
        <>
          <p className="gate__timing-summary">
            {count} girişin {underTarget} tanesi {target / 1000} sn içinde
            {bottleneck && (
              <>
                {" "}
                · en yavaş aşama: <strong>{PHASE_LABELS[bottleneck]}</strong>
              </>
            )}
          </p>
          <table className="gate__timing">
            <caption className="gate__sr-only">Aşama süreleri</caption>
            <thead>
              <tr>
                <th scope="col">Aşama</th>
                <th scope="col">p50</th>
                <th scope="col">p95</th>
                <th scope="col">En çok</th>
              </tr>
            </thead>
            <tbody>
              {[...PHASES, "total"].map((phase) => (
                <tr key={phase} data-phase={phase} data-slow={phase === "total" && stats.total.p95 > target}>
                  <th scope="row">{PHASE_LABELS[phase]}</th>
                  <td>{ms(stats[phase].p50)}</td>
                  <td>{ms(stats[phase].p95)}</td>
                  <td>{ms(stats[phase].max)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
      <div className="gate__actions">
        <Button variant="secondary" onClick={onExport} disabled={count === 0}>
          Ölçümleri indir (JSON)
        </Button>
        <Button variant="secondary" onClick={onClear} disabled={count === 0}>
          Ölçümleri sil
        </Button>
      </div>
    </Card>
  );
}
