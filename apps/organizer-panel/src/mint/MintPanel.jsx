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
import { TxLink } from "../chain/TxLink.jsx";
import { NETWORK_PROBLEM } from "../api/httpApi.js";

/** A fresh Idempotency-Key for one mint attempt. */
export function newMintKey(eventId) {
  const random = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return `mint-${eventId}-${random}`.slice(0, 128);
}

/**
 * Start minting a draft event's tickets and follow the transaction by polling
 * GET /events/{id} (the contract has no separate mint-status endpoint).
 *
 * Every attempt carries an Idempotency-Key (API-05). If the start request's
 * answer is lost (network error) "Tekrar dene" sends the same key, so the server
 * answers with the job it already has instead of 409. If the transaction stays
 * unconfirmed for `slowAfterPolls` polls, "Durumu yeniden sorgula" sends the key
 * again: the server resumes waiting on the same txid; nothing is minted twice.
 */
export function MintPanel({
  api,
  events,
  pollMs = 1000,
  slowAfterPolls = 30,
  makeKey = newMintKey,
  explorer,
  onStarted,
  onMinted,
}) {
  const drafts = events.filter((event) => event.status === "draft");
  const [selectedId, setSelectedId] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [tracked, setTracked] = useState(null); // event being minted, as last polled
  const [error, setError] = useState(null);
  const [starting, setStarting] = useState(false);
  const [attempt, setAttempt] = useState(null); // {eventId, key}: reused on retry
  const [polls, setPolls] = useState(0); // polls since the transaction was broadcast
  const [checkedAt, setCheckedAt] = useState(null);
  const [recheck, setRecheck] = useState(null); // notice after "Durumu yeniden sorgula"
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
        setError(null);
        setCheckedAt(new Date());
        const latestStage = mintStage(latest, { started: true });
        setPolls((count) => (latestStage === "broadcast" ? count + 1 : 0));
        if (latestStage === "confirmed") onMintedRef.current?.(latest);
      } catch (pollError) {
        setError(accessProblemText(pollError) ?? pollError.message);
      }
    }, pollMs);
    return () => clearInterval(timer);
  }, [api, pollMs, running, trackedId]);

  async function start() {
    if (!selected || !confirmed) return;
    // A retry of the same event after a lost answer reuses the attempt's key.
    const key = attempt?.eventId === selected.id ? attempt.key : makeKey(selected.id);
    setAttempt({ eventId: selected.id, key });
    setStarting(true);
    setError(null);
    try {
      const job = await api.mintEvent(selected.id, { idempotencyKey: key });
      setTracked({
        ...selected,
        status: job?.status === "confirmed" ? "minted" : "minting",
        mint_txid: job?.txid ?? null,
      });
      setPolls(0);
      setRecheck(null);
      setConfirmed(false);
      onStarted?.(selected.id);
    } catch (startError) {
      if (startError?.status !== NETWORK_PROBLEM.status) setAttempt(null);
      setError(accessProblemText(startError) ?? startError.problem?.detail ?? startError.message);
    } finally {
      setStarting(false);
    }
  }

  async function checkAgain() {
    setRecheck(null);
    try {
      const job = await api.mintEvent(tracked.id, { idempotencyKey: attempt?.key });
      setPolls(0);
      setRecheck({ tone: "info", text: `Sunucu işi yeniden izliyor (durum: ${job?.status ?? "?"}).` });
    } catch (checkError) {
      const text =
        checkError?.problem?.code === "event_not_draft"
          ? "Sunucu bu mint'i zaten izliyor; onay gelince ilerleme güncellenir."
          : (accessProblemText(checkError) ?? checkError.problem?.detail ?? checkError.message);
      setRecheck({ tone: "warning", text });
    }
  }

  const slow = stage === "broadcast" && polls >= slowAfterPolls;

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
            <TxLink txid={tracked.mint_txid} label="Mint işlemi" {...(explorer !== undefined ? { base: explorer } : {})} />
          </p>
        )}
        {stage === "broadcast" && (
          <p className="panel__hint" aria-live="off">
            Onay bekleniyor
            {checkedAt ? ` · son kontrol ${checkedAt.toLocaleTimeString("tr-TR")}` : ""}
          </p>
        )}
        {slow && (
          <Notice tone="warning" title="Onay gecikiyor.">
            İşlem ağda ama henüz bir bloğa girmedi. Ücret düşükse bu sürebilir. Sunucunun
            beklemeyi bırakmış olma ihtimaline karşı durumu yeniden sorgulayabilirsiniz;
            aynı işlem beklenir, yeni mint yapılmaz.
            <div className="panel__actions">
              <Button variant="secondary" onClick={checkAgain}>
                Durumu yeniden sorgula
              </Button>
            </div>
          </Notice>
        )}
        {recheck && (
          <Notice tone={recheck.tone} title="Yeniden sorgulandı.">
            {recheck.text}
          </Notice>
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
          <Button
            variant="secondary"
            onClick={() => {
              // A finished attempt is done: the next mint (also a retry after a
              // failure) is a new request with a new key.
              setAttempt(null);
              setTracked(null);
            }}
          >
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
          {attempt?.eventId === selected?.id && " Tekrar denemek aynı isteği gönderir; iki kez mint yapılmaz."}
        </Notice>
      )}
      <Button onClick={start} disabled={!confirmed || starting}>
        {starting ? "Başlatılıyor…" : attempt?.eventId === selected?.id ? "Tekrar dene" : "Mint başlat"}
      </Button>
    </div>
  );
}
