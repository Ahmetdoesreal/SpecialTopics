import { Button, Notice, SelectField } from "@campus-tickets/ui";
import { useEffect, useRef, useState } from "react";
import {
  MINT_STAGES,
  STAGE_LABELS,
  formatSats,
  mintOutputSats,
  mintStage,
  stagePercent,
} from "./mintProgress.js";
import { accessProblemText } from "../events/serverErrors.js";

/**
 * Start minting a draft event's tickets and follow the progress by polling
 * GET /events/{id} (the contract has no separate mint-status endpoint).
 */
export function MintPanel({ api, events, pollMs = 1000, onStarted, onMinted }) {
  const drafts = events.filter((event) => event.status === "draft");
  const [selectedId, setSelectedId] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [tracked, setTracked] = useState(null); // event being minted, as last polled
  const [error, setError] = useState(null);
  const [starting, setStarting] = useState(false);
  const onMintedRef = useRef(onMinted);
  onMintedRef.current = onMinted;

  const selected = drafts.find((event) => event.id === selectedId) ?? drafts[0] ?? null;
  const stage = tracked ? mintStage(tracked, { started: true }) : "idle";
  const running = stage === "pending" || stage === "broadcast";
  const trackedId = tracked?.id;

  useEffect(() => {
    if (!running) return undefined;
    const id = trackedId;
    const timer = setInterval(async () => {
      try {
        const latest = await api.getEvent(id);
        setTracked(latest);
        if (mintStage(latest, { started: true }) === "confirmed") onMintedRef.current?.(latest);
      } catch (pollError) {
        setError(pollError.message);
      }
    }, pollMs);
    return () => clearInterval(timer);
  }, [api, pollMs, running, trackedId]);

  async function start() {
    if (!selected || !confirmed) return;
    setStarting(true);
    setError(null);
    try {
      await api.mintEvent(selected.id);
      setTracked({ ...selected, status: "minting", mint_txid: null });
      setConfirmed(false);
      onStarted?.(selected.id);
    } catch (startError) {
      setError(accessProblemText(startError) ?? startError.problem?.detail ?? startError.message);
    } finally {
      setStarting(false);
    }
  }

  if (tracked) {
    return (
      <div className="panel__mint">
        <p>
          <strong>{tracked.name}</strong> için {tracked.capacity} bilet
        </p>
        {stage !== "failed" && (
          <>
            <progress
              className="panel__progress"
              max="100"
              value={stagePercent(stage)}
              aria-label="Mint ilerlemesi"
            />
            <ol className="panel__stages">
              {MINT_STAGES.map((step) => {
                const done = MINT_STAGES.indexOf(step) <= MINT_STAGES.indexOf(stage);
                return (
                  <li key={step} data-done={done}>
                    {done ? "✓ " : ""}
                    {STAGE_LABELS[step]}
                  </li>
                );
              })}
            </ol>
          </>
        )}
        <p className="panel__sr-only" aria-live="polite">
          {stage === "failed" ? "Mint başarısız oldu." : STAGE_LABELS[stage]}
        </p>
        {tracked.mint_txid && (
          <p>
            İşlem: <code className="panel__txid">{tracked.mint_txid}</code>
          </p>
        )}
        {stage === "confirmed" && (
          <Notice tone="success" title="Mint tamamlandı.">
            {tracked.capacity} bilet zincirde, kulüp anahtarına kilitli.
          </Notice>
        )}
        {stage === "failed" && (
          <Notice tone="danger" title="Mint başarısız oldu.">
            Etkinlik taslak durumuna döndü. Tekrar deneyebilirsiniz.
          </Notice>
        )}
        {error && (
          <Notice tone="warning" title="Durum alınamadı.">
            {error}
          </Notice>
        )}
        {!running && (
          <Button variant="secondary" onClick={() => setTracked(null)}>
            {stage === "failed" ? "Geri dön" : "Başka etkinlik"}
          </Button>
        )}
      </div>
    );
  }

  if (drafts.length === 0) {
    return <p className="panel__hint">Mint için önce bir taslak etkinlik oluşturun.</p>;
  }

  return (
    <div className="panel__mint">
      <SelectField
        id="mint-event"
        label="Etkinlik"
        value={selected?.id ?? ""}
        onChange={(event) => setSelectedId(event.target.value)}
        options={drafts.map((event) => ({ value: event.id, label: event.name }))}
      />
      {selected && (
        <dl className="panel__summary">
          <dt>Bilet sayısı</dt>
          <dd>{selected.capacity}</dd>
          <dt>Zincire kilitlenecek tutar</dt>
          <dd>
            {formatSats(mintOutputSats(selected.capacity))} <span className="panel__hint">(+ ağ ücreti)</span>
          </dd>
        </dl>
      )}
      <label className="panel__confirm">
        <input
          type="checkbox"
          checked={confirmed}
          onChange={(event) => setConfirmed(event.target.checked)}
        />
        Mint sonrası etkinlik düzenlenemez ve silinemez; bunu anladım.
      </label>
      {error && (
        <Notice tone="danger" title="Mint başlatılamadı.">
          {error}
        </Notice>
      )}
      <Button onClick={start} disabled={!confirmed || starting}>
        {starting ? "Başlatılıyor…" : "Mint başlat"}
      </Button>
    </div>
  );
}
