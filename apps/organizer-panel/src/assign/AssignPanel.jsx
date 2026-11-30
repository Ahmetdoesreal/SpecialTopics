import { Button, CheckboxField, Notice, QrScanner, SelectField, TextField } from "@campus-tickets/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { KEY_ERRORS, keyProblemText, parseHolderKey, shortKey, ticketNumber } from "./holderKey.js";
import { numbersText, ticketsHeldBy } from "./duplicates.js";
import { AssignmentHistory } from "./AssignmentHistory.jsx";
import { appendLog, clearLog, loadLog } from "./assignLog.js";
import { BulkAssign } from "./BulkAssign.jsx";
import { CAMERA_TEXT, useCameraStream } from "./useCameraStream.js";
import { accessProblemText } from "../events/serverErrors.js";
import { txidOf } from "../chain/explorer.js";
import { TxLink } from "../chain/TxLink.jsx";
import { isTransient, outcomeUnknown, retryAfterMs } from "../api/retry.js";
import { RetryNotice } from "../layout/RetryNotice.jsx";

export const ASSIGN_FORM_ERRORS = Object.freeze({
  paid: "Atamadan önce ödemeyi aldığınızı ve kontrol ettiğinizi onaylayın.",
  second: "Bu alıcıya bir bilet daha vermek istiyorsanız kutuyu işaretleyin; değilse anahtarı kontrol edin.",
});

const ASSIGN_ERRORS = {
  ticket_not_unassigned: "Bu bilet az önce başka birine atandı. Listeden başka bir bilet seçin.",
  invalid_pubkey: KEY_ERRORS.invalid,
  chain_error: "İşlem zincire gönderilemedi. Biraz sonra tekrar deneyin; bilet atanmadı.",
  chain_outcome_unknown:
    "Atama zincire gönderildi ama düğümden yanıt gelmedi. Aynı atamayı yineleyin: aynı işlem yeniden " +
    "gönderilir, bilet iki kez atanmaz.",
  assignment_pending:
    "Bu bilet için başka bir anahtara yapılmış, sonucu beklenen bir atama var. Önce o atamayı yineleyip bitirin.",
};

function problemText(error) {
  const access = accessProblemText(error);
  if (access) return access;
  const problem = error?.problem;
  const code = problem?.errors?.[0]?.code ?? problem?.code;
  return ASSIGN_ERRORS[code] ?? problem?.detail ?? error?.message ?? "Bilinmeyen hata";
}

/** Unassigned tickets of one event, reloaded after each assignment. */
function useUnassignedTickets(api, eventId) {
  const [state, setState] = useState({ tickets: [], loading: false, error: null });
  const load = useCallback(async () => {
    if (!eventId) return setState({ tickets: [], loading: false, error: null });
    setState((s) => ({ ...s, loading: true, error: null }));
    try {
      const tickets = await api.listTickets({ event_id: eventId, status: "unassigned" });
      setState({ tickets, loading: false, error: null });
    } catch (error) {
      setState({ tickets: [], loading: false, error: problemText(error) });
    }
    return undefined;
  }, [api, eventId]);
  useEffect(() => {
    load();
  }, [load]);
  return { ...state, reload: load };
}

/**
 * Assign a minted ticket to a buyer: scan the key QR in their wallet (or paste
 * the key), confirm that payment was received outside the system (cash, bank
 * transfer), then POST /tickets/{id}/assign. The club signs alone.
 */
export function AssignPanel({ api, events, cameraProps = {}, explorer, onAssigned, storage, now = () => new Date() }) {
  const minted = events.filter((event) => event.status === "minted");
  const [eventId, setEventId] = useState("");
  const selectedEvent = minted.find((e) => e.id === eventId) ?? minted[0] ?? null;
  const { tickets, loading, error: listError, reload } = useUnassignedTickets(
    api,
    selectedEvent?.id,
  );
  const [ticketId, setTicketId] = useState("");
  const ticket = tickets.find((t) => t.id === ticketId) ?? tickets[0] ?? null;
  const [keyText, setKeyText] = useState("");
  const [keyTouched, setKeyTouched] = useState(false);
  const [paid, setPaid] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [scanNotice, setScanNotice] = useState(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null); // { tone, title, text }
  // PANEL-06: a failed assignment that may work if repeated: { request, error }.
  const [failed, setFailed] = useState(null);
  const [log, setLog] = useState(() => loadLog(storage));
  // PANEL-12: errors show once the organizer tries to assign; a second ticket for
  // a key that already holds one needs its own confirmation; one request at a time.
  const [attempted, setAttempted] = useState(false);
  const [duplicate, setDuplicate] = useState(null); // { key, held, unchecked }
  const [second, setSecond] = useState(false);
  const [checking, setChecking] = useState(false);
  const inFlight = useRef(false);

  function record(assigned, mode) {
    setLog(
      appendLog(
        [
          {
            event_id: assigned.event_id,
            ticket_id: assigned.id,
            holder_pubkey: assigned.holder_pubkey,
            txid: txidOf(assigned.outpoint),
            mode,
            at: now().toISOString(),
          },
        ],
        storage,
      ),
    );
  }

  const { mediaDevices, secureContext, scannerProps } = cameraProps;
  const camera = useCameraStream({ mediaDevices, secureContext });
  const parsed = parseHolderKey(keyText);
  const keyError = (keyTouched || attempted) && !parsed.ok ? keyProblemText(keyText) : undefined;
  const paidError = attempted && !paid ? ASSIGN_FORM_ERRORS.paid : undefined;
  const sameKey = duplicate && parsed.ok && duplicate.key === parsed.key ? duplicate : null;
  const secondError = attempted && sameKey && !second ? ASSIGN_FORM_ERRORS.second : undefined;

  function startScan() {
    setScanNotice(null);
    setScanning(true);
    camera.start();
  }

  function stopScan() {
    setScanning(false);
    camera.stop();
  }

  function handleDecode(text) {
    const scanned = parseHolderKey(text);
    if (!scanned.ok) return setScanNotice(KEY_ERRORS[scanned.error]);
    setKeyText(scanned.key);
    setKeyTouched(true);
    setScanNotice(null);
    stopScan();
    return undefined;
  }

  /**
   * Ask the API which tickets of this event the key already holds. A failed
   * check counts as "maybe": the organizer must confirm, as for a known duplicate.
   */
  async function heldByKey(key) {
    try {
      const tickets = await api.listTickets({ event_id: selectedEvent.id, holder_pubkey: key });
      return { key, held: ticketsHeldBy(tickets, key), unchecked: false };
    } catch {
      return { key, held: [], unchecked: true };
    }
  }

  async function assign() {
    setKeyTouched(true);
    setAttempted(true);
    if (!ticket || !parsed.ok || !paid || inFlight.current) return undefined;
    if (sameKey) {
      if (!second) return undefined;
      return submit({ ticketId: ticket.id, number: ticketNumber(ticket), key: parsed.key });
    }
    inFlight.current = true;
    setChecking(true);
    const found = await heldByKey(parsed.key);
    setChecking(false);
    inFlight.current = false;
    if (found.held.length > 0 || found.unchecked) {
      setSecond(false);
      setDuplicate(found);
      return undefined;
    }
    setDuplicate(null);
    return submit({ ticketId: ticket.id, number: ticketNumber(ticket), key: parsed.key });
  }

  /** POST the assignment; a retry sends the very same request (same ticket, same key). */
  async function submit(request) {
    if (inFlight.current) return; // a double click sends one request, not two
    inFlight.current = true;
    setBusy(true);
    setResult(null);
    try {
      const assigned = await api.assignTicket(request.ticketId, request.key);
      // A pending retry for another ticket stays on screen until it is finished.
      const forOther = (f) => (f && f.request.ticketId !== request.ticketId ? f : null);
      setFailed(forOther);
      setResult({
        tone: "success",
        title: `Bilet #${ticketNumber(assigned)} atandı.`,
        text: `Alıcı anahtarı ${shortKey(assigned.holder_pubkey)}. Bilet alıcının cüzdanında görünecek.`,
        txid: txidOf(assigned.outpoint),
      });
      setKeyText("");
      setKeyTouched(false);
      setPaid(false);
      setTicketId("");
      setAttempted(false);
      setDuplicate(null);
      setSecond(false);
      record(assigned, "single");
      onAssigned?.(assigned);
    } catch (error) {
      if (isTransient(error)) {
        setFailed({ request, error });
      } else {
        setFailed((f) => (f && f.request.ticketId !== request.ticketId ? f : null));
        setResult({ tone: "danger", title: "Bilet atanamadı.", text: problemText(error) });
      }
    } finally {
      inFlight.current = false;
      setBusy(false);
      reload();
    }
  }

  if (minted.length === 0) {
    return <p className="panel__hint">Bilet atamak için önce bir etkinliğin mint işlemini tamamlayın.</p>;
  }

  return (
    <div className="panel__mint">
      <div className="panel__row">
        <SelectField
          id="assign-event"
          label="Etkinlik"
          value={selectedEvent?.id ?? ""}
          onChange={(e) => {
            setEventId(e.target.value);
            setTicketId("");
          }}
          options={minted.map((e) => ({ value: e.id, label: e.name }))}
        />
        {tickets.length > 0 && (
          <SelectField
            id="assign-ticket"
            label="Bilet"
            hint={`${tickets.length} bilet atanmayı bekliyor`}
            value={ticket?.id ?? ""}
            onChange={(e) => setTicketId(e.target.value)}
            options={tickets.map((t) => ({ value: t.id, label: `Bilet #${ticketNumber(t)}` }))}
          />
        )}
      </div>
      {loading && tickets.length === 0 && <p className="panel__hint">Biletler yükleniyor…</p>}
      {!loading && !listError && tickets.length === 0 && (
        <Notice tone="info" title="Atanacak bilet kalmadı.">
          Bu etkinliğin bütün biletleri alıcılara atandı.
        </Notice>
      )}
      {listError && (
        <RetryNotice title="Biletler alınamadı." onRetry={reload} busy={loading}>
          {listError}
        </RetryNotice>
      )}
      {failed && (
        <RetryNotice
          title={
            outcomeUnknown(failed.error)
              ? `Bilet #${failed.request.number}: atamanın sonucu bilinmiyor.`
              : `Bilet #${failed.request.number} atanamadı.`
          }
          retryLabel="Aynı atamayı yinele"
          onRetry={() => submit(failed.request)}
          busy={busy}
          autoRetryMs={outcomeUnknown(failed.error) ? retryAfterMs(failed.error) : null}
        >
          {problemText(failed.error)} Alıcı anahtarı {shortKey(failed.request.key)}.
        </RetryNotice>
      )}

      {ticket && (
        <>
          <TextField
            id="assign-key"
            label="Alıcının cüzdan anahtarı"
            hint="Alıcının cüzdanındaki “Bilet anahtarı” QR'ını okutun veya anahtarı yapıştırın."
            value={keyText}
            error={keyError}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => {
              setKeyText(e.target.value);
              setSecond(false);
            }}
            onBlur={() => setKeyTouched(true)}
          />
          {scanning ? (
            <div className="panel__scan">
              {camera.status === "active" && (
                <QrScanner
                  stream={camera.stream}
                  onDecode={handleDecode}
                  label="Alıcı anahtarı QR tarayıcı"
                  className="panel__scanner"
                  {...scannerProps}
                />
              )}
              {camera.status === "starting" && <p className="panel__hint">Kamera açılıyor…</p>}
              {camera.status === "error" && (
                <Notice tone="warning" title="Kamera kullanılamıyor.">
                  {CAMERA_TEXT[camera.error]} Anahtarı elle yapıştırabilirsiniz.
                </Notice>
              )}
              {scanNotice && (
                <Notice tone="warning" title="Okunamadı.">
                  {scanNotice}
                </Notice>
              )}
              <Button variant="secondary" onClick={stopScan}>
                Taramayı kapat
              </Button>
            </div>
          ) : (
            <Button variant="secondary" onClick={startScan}>
              QR okut
            </Button>
          )}
          <CheckboxField
            name="paid"
            label="Ödemeyi sistem dışında (nakit veya havale) aldım ve kontrol ettim."
            checked={paid}
            onChange={(e) => setPaid(e.target.checked)}
            error={paidError}
          />
          {sameKey && (
            <Notice
              tone="warning"
              title={
                sameKey.unchecked
                  ? "Bu anahtarın başka bileti olup olmadığı kontrol edilemedi."
                  : `Bu anahtar bu etkinlikte zaten Bilet ${numbersText(sameKey.held)} sahibi.`
              }
            >
              {sameKey.unchecked
                ? "Bağlantı sorunu olabilir. Alıcıya ikinci bir bilet vermediğinizden eminseniz onaylayın."
                : "Aynı QR iki kez okutulmuş olabilir. Alıcı gerçekten bir bilet daha aldıysa onaylayın."}
              <CheckboxField
                name="second"
                label={`Evet, ${shortKey(sameKey.key)} anahtarına Bilet #${ticketNumber(ticket)} da verilecek.`}
                checked={second}
                onChange={(e) => setSecond(e.target.checked)}
                error={secondError}
              />
            </Notice>
          )}
          <Button onClick={assign} disabled={busy || checking}>
            {busy ? "Atanıyor…" : checking ? "Kontrol ediliyor…" : `Bilet #${ticketNumber(ticket)} ata`}
          </Button>
        </>
      )}
      {result && (
        <Notice tone={result.tone} title={result.title}>
          {result.text}
          {result.txid && (
            <>
              <br />
              <TxLink txid={result.txid} label="Atama işlemi" {...(explorer !== undefined ? { base: explorer } : {})} />
            </>
          )}
        </Notice>
      )}
      {tickets.length > 0 && (
        <section className="panel__section" aria-labelledby="bulk-assign-title">
          <h3 id="bulk-assign-title">Toplu atama (CSV)</h3>
          <BulkAssign
            key={selectedEvent?.id}
            api={api}
            eventId={selectedEvent?.id}
            tickets={tickets}
            problemText={problemText}
            onAssigned={(assigned) => {
              record(assigned, "bulk");
              onAssigned?.(assigned);
            }}
            onFinished={reload}
          />
        </section>
      )}
      <section className="panel__section" aria-labelledby="assign-history-title">
        <h3 id="assign-history-title">Atama geçmişi</h3>
        <AssignmentHistory
          entries={log.filter((e) => e.event_id === selectedEvent?.id)}
          explorer={explorer}
          onClear={() => {
            clearLog(storage);
            setLog([]);
          }}
        />
      </section>
    </div>
  );
}
