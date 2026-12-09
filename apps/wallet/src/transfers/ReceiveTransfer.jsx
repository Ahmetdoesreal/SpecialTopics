import { Button, Card, Notice, TextField } from "@campus-tickets/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { shortTicketId } from "../tickets/TicketList.jsx";
import {
  STAGE_LABELS,
  loadFollowed,
  nextCheckMs,
  parseTransferRef,
  receiveErrorText,
  receiveState,
  saveFollowed,
  stateText,
} from "./incoming.js";
import { MAX_TRANSFERS, formatMoney } from "./transferRules.js";
import { BundleCheck } from "../chain/BundleCheck.jsx";

const shortId = (id) => id.slice(0, 8);
const shortTx = (txid) => `${txid.slice(0, 8)}…${txid.slice(-4)}`;

const TONE = {
  waiting_seller: "info",
  waiting_organizer: "info",
  unconfirmed: "info",
  confirmed: "success",
  rejected: "danger",
  cancelled: "warning",
  not_for_me: "danger",
};

const STEP_MARK = { done: "✓", current: "…", failed: "✕", todo: "" };
const STEP_TEXT = { done: "tamam", current: "sürüyor", failed: "olmadı", todo: "sırada" };

/** One followed transfer: checks itself with growing waits until nothing more can change. */
export function IncomingTransfer({ transferId, api, publicKey, onRemove, onReceived, schedule = setTimeout, cancel = clearTimeout }) {
  const [view, setView] = useState({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const received = useRef(false);
  const notify = useRef(onReceived);
  notify.current = onReceived; // a new callback each render must not restart the checks

  const check = useCallback(async () => {
    try {
      const transfer = await api.getTransfer(transferId);
      const ticket = transfer.status === "completed" && transfer.txid ? await api.getTicket(transfer.ticket_id) : null;
      const state = receiveState(transfer, ticket, publicKey);
      setView({ status: "ready", transfer, state, error: null });
      if (state.state === "confirmed" && !received.current) {
        received.current = true;
        notify.current?.(transfer);
      }
      return state.done;
    } catch (error) {
      const text = receiveErrorText(error);
      setView((old) => ({ ...old, status: old.transfer ? "ready" : "error", error: text }));
      return !text.retry;
    }
  }, [api, transferId, publicKey]);

  useEffect(() => {
    let live = true;
    let timer = null;
    const run = async (n) => {
      const done = await check();
      if (!live) return;
      setAttempt(n);
      const wait = nextCheckMs(n, done);
      if (wait !== null) timer = schedule(() => run(n + 1), wait);
    };
    run(0);
    return () => {
      live = false;
      if (timer !== null) cancel(timer);
    };
  }, [check, schedule, cancel]);

  const { transfer, state, error } = view;
  const title = `Devir ${shortId(transferId)}`;
  const remove = (
    <Button variant="secondary" onClick={() => onRemove(transferId)}>
      Takipten çıkar
    </Button>
  );

  if (view.status === "loading") {
    return (
      <Card title={title} className="wallet__incoming">
        <p className="wallet__hint" role="status">
          Devir okunuyor…
        </p>
      </Card>
    );
  }
  if (view.status === "error") {
    return (
      <Card title={title} className="wallet__incoming">
        <Notice tone={error.retry ? "warning" : "danger"} title="Devir okunamadı.">
          {error.text}
        </Notice>
        <div className="wallet__actions">
          {error.retry && (
            <Button variant="secondary" onClick={check}>
              Şimdi dene
            </Button>
          )}
          {remove}
        </div>
      </Card>
    );
  }

  return (
    <Card title={title} className="wallet__incoming" data-state={state.state}>
      {state.state !== "not_for_me" && (
        <dl className="wallet__facts">
          <dt>Bilet</dt>
          <dd>
            <code title={transfer.ticket_id}>{shortTicketId(transfer.ticket_id)}</code>
          </dd>
          <dt>Fiyat</dt>
          <dd>{transfer.price === 0 ? "Hediye" : formatMoney(transfer.price, transfer.currency)}</dd>
          <dt>Devir</dt>
          <dd>
            {transfer.transfer_number}. devir (en çok {MAX_TRANSFERS})
          </dd>
          {state.txid && (
            <>
              <dt>İşlem</dt>
              <dd>
                <code title={state.txid}>{shortTx(state.txid)}</code>
              </dd>
            </>
          )}
          {state.blockHeight !== null && (
            <>
              <dt>Blok</dt>
              <dd>{state.blockHeight}</dd>
            </>
          )}
        </dl>
      )}
      {state.steps.length > 0 && (
        <ol className="wallet__steps" aria-label="Devrin aşamaları">
          {state.steps.map((step) => (
            <li
              key={step.stage}
              data-status={step.status}
              aria-current={step.status === "current" ? "step" : undefined}
            >
              <span aria-hidden="true" className="wallet__step-mark">
                {STEP_MARK[step.status]}
              </span>
              {STAGE_LABELS[step.stage]}
              <span className="wallet__sr-only"> ({STEP_TEXT[step.status]})</span>
            </li>
          ))}
        </ol>
      )}
      <Notice tone={TONE[state.state]}>{stateText(state.state)}</Notice>
      {transfer.status === "flagged" && transfer.flags?.length > 0 && (
        <ul className="wallet__flags">
          {transfer.flags.map((flag) => (
            <li key={flag.code}>{flag.message}</li>
          ))}
        </ul>
      )}
      {error && (
        <p className="wallet__hint" role="status">
          {error.text}
        </p>
      )}
      <div className="wallet__actions">
        {!state.done && (
          <Button variant="secondary" onClick={check}>
            Şimdi yenile
          </Button>
        )}
        {remove}
      </div>
      {!state.done && (
        <p className="wallet__hint">
          Kendiliğinden yenilenir ({attempt + 1}. kontrol).
        </p>
      )}
    </Card>
  );
}

/**
 * "Bilet al": paste the seller's transfer code and follow the transfer here until
 * the ticket is this wallet's. The followed codes are kept per key, so a reload
 * keeps following them.
 */
export function ReceiveTransfer({
  api,
  publicKey,
  storage = globalThis.localStorage,
  onReceived,
  schedule,
  cancel,
  cameraProps,
}) {
  const [followed, setFollowed] = useState(() => loadFollowed(storage, publicKey));
  const [code, setCode] = useState("");
  const [error, setError] = useState(null);

  const update = (ids) => {
    setFollowed(ids);
    saveFollowed(storage, publicKey, ids);
  };

  const submit = (event) => {
    event.preventDefault();
    const id = parseTransferRef(code);
    if (id === null) {
      setError("Bu bir devir kodu değil. Satıcının ekranındaki kodu ya da bağlantıyı yapıştırın.");
      return;
    }
    if (followed.includes(id)) {
      setError("Bu devir zaten takipte.");
      return;
    }
    setError(null);
    setCode("");
    update([...followed, id]);
  };

  return (
    <>
      <Card title="Bilet al" className="wallet__receive">
        <p className="wallet__hint">
          Satıcıya aşağıdaki bilet anahtarınızı verin. Satıcı devri başlatınca ekranında bir devir kodu
          görünür; onu buraya yapıştırın, devri buradan izleyin.
        </p>
        <form onSubmit={submit} noValidate>
          <TextField
            label="Devir kodu"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            error={error}
            autoComplete="off"
            spellCheck={false}
          />
          <Button type="submit" fullWidth>
            Devri takip et
          </Button>
        </form>
      </Card>
      <BundleCheck cameraProps={cameraProps} />
      {followed
        .slice()
        .reverse()
        .map((id) => (
          <IncomingTransfer
            key={id}
            transferId={id}
            api={api}
            publicKey={publicKey}
            onRemove={(gone) => update(followed.filter((x) => x !== gone))}
            onReceived={onReceived}
            schedule={schedule}
            cancel={cancel}
          />
        ))}
    </>
  );
}
