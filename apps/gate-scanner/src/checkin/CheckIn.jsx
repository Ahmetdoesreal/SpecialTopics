import { Button, Card, Notice, QrCode, TextField } from "@campus-tickets/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { CameraGate } from "../camera/CameraGate.jsx";
import { EntryCounter } from "../entries/EntryCounter.jsx";
import { clearEntryLog, loadEntryLog, recordEntry, saveEntryLog } from "../entries/entryLog.js";
import { feedbackKind } from "../feedback/feedback.js";
import { useFeedback } from "../feedback/useFeedback.js";
import { OfflineListCard, useOfflineList } from "../offline/OfflineList.jsx";
import { SyncCard, useSyncQueue } from "../offline/SyncCard.jsx";
import { createLocalChallenge, verifyOffline } from "../offline/verifyOffline.js";
import { challengeExpired, markAnswered, rememberChallenge, staleReason } from "./challengeHistory.js";
import { parseGateResponse } from "./parseResponse.js";
import { ResultScreen } from "./ResultScreen.jsx";
import {
  createRepeatFilter,
  loadScanSettings,
  saveScanSettings,
  scannerPaused,
} from "./scanMode.js";
import { useChallenge } from "./useChallenge.js";
import { maskToken, normalizeToken } from "../auth/gateToken.js";
import { ApiError, NetworkError } from "../api/gateApi.js";
import { createCheckinTiming, summarize } from "../timing/checkinTiming.js";
import { TimingCard } from "../timing/TimingCard.jsx";
import { checkWithPeer } from "../chain/chainCheck.js";

/** What the operator reads when the API refuses the device token (GATE-05). */
export const AUTH_TEXT = Object.freeze({
  401: "Kapı anahtarı eksik ya da geçersiz. Ayarlardan bu kapının anahtarını girin.",
  403: "Bu anahtar bu kapıya ait değil. Kapı adı, anahtarın verildiği kapıyla aynı olmalı.",
});

const SLUG = /^[A-Za-z0-9_-]{1,64}$/;
const SETTINGS_KEY = "campus-tickets-gate-settings";
const TIMING_KEY = "campus-tickets-gate-timing";

/** GATE-06: the timing card is on with `?timing` in the URL or when switched on here. */
export function loadTimingSetting(storage = globalThis.localStorage, search = globalThis.location?.search) {
  if (new URLSearchParams(search ?? "").has("timing")) return true;
  try {
    return storage?.getItem(TIMING_KEY) === "on";
  } catch {
    return false;
  }
}

function saveTimingSetting(on, storage) {
  try {
    if (on) storage?.setItem(TIMING_KEY, "on");
    else storage?.removeItem(TIMING_KEY);
  } catch {
    // the setting only lasts this visit
  }
}

function nextPaint(callback) {
  if (typeof globalThis.requestAnimationFrame === "function") globalThis.requestAnimationFrame(() => callback());
  else setTimeout(callback, 0);
}

function downloadJson(data, filename) {
  const url = globalThis.URL?.createObjectURL?.(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
  if (!url) return;
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  globalThis.URL.revokeObjectURL?.(url);
}

export function loadSettings(storage = globalThis.localStorage) {
  try {
    const saved = JSON.parse(storage?.getItem(SETTINGS_KEY) ?? "null");
    if (saved && SLUG.test(saved.eventId) && SLUG.test(saved.gateId)) return saved;
  } catch {
    // ignore unreadable settings
  }
  return null;
}

function GateSettings({ initial, token, requireToken, onSave, onClearToken }) {
  const [eventId, setEventId] = useState(initial?.eventId ?? "");
  const [gateId, setGateId] = useState(initial?.gateId ?? "");
  const [tokenText, setTokenText] = useState("");
  const [errors, setErrors] = useState({});

  function submit(event) {
    event.preventDefault();
    const next = {};
    if (!SLUG.test(eventId)) next.eventId = "Harf, rakam, - ve _ (en çok 64).";
    if (!SLUG.test(gateId)) next.gateId = "Harf, rakam, - ve _ (en çok 64).";
    const entered = tokenText.trim() ? normalizeToken(tokenText) : null;
    if (tokenText.trim() && !entered) next.token = "Anahtar boşluk içeremez (en çok 512 karakter).";
    else if (requireToken && !entered && !token) next.token = "Kapı anahtarı gerekli.";
    setErrors(next);
    if (Object.keys(next).length === 0) onSave({ eventId, gateId }, entered);
  }

  return (
    <Card title="Kapı ayarları">
      <form onSubmit={submit} noValidate>
        <TextField
          id="gate-event"
          label="Etkinlik kimliği"
          value={eventId}
          error={errors.eventId}
          onChange={(e) => setEventId(e.target.value.trim())}
        />
        <TextField
          id="gate-id"
          label="Kapı adı"
          value={gateId}
          error={errors.gateId}
          onChange={(e) => setGateId(e.target.value.trim())}
        />
        {(requireToken || token) && (
          <TextField
            id="gate-token"
            label="Kapı anahtarı"
            type="password"
            autoComplete="off"
            spellCheck={false}
            hint={
              token
                ? `Kayıtlı anahtar: ${maskToken(token)}. Boş bırakırsanız korunur.`
                : "Organizatörün bu kapı için verdiği anahtar."
            }
            value={tokenText}
            error={errors.token}
            onChange={(e) => setTokenText(e.target.value)}
          />
        )}
        <Button type="submit" fullWidth>
          Kaydet
        </Button>
        {token && (
          <Button type="button" variant="secondary" fullWidth onClick={onClearToken}>
            Anahtarı sil
          </Button>
        )}
      </form>
    </Card>
  );
}

function ChallengeStation({
  api,
  settings,
  onEditSettings,
  cameraProps,
  now,
  offlineStore,
  storage,
  feedbackFactory,
  holdMs,
  authProblem,
  syncOptions,
  nodeRest,
  nodeName,
  peerNode = null,
}) {
  const online = useChallenge(api, settings, { now });
  const clock = now ?? (() => Date.now());
  const offlineList = useOfflineList(api, settings.eventId, offlineStore);
  // GATE-08: no server, but a ticket list on the device -> this gate makes its own
  // challenges and checks answers against the list.
  const serverDown = online.status === "error" && !(online.error instanceof ApiError);
  const offline = serverDown && Boolean(offlineList.meta);
  // GATE-09: entries let in offline go to POST /gate/sync once the API answers again.
  const syncQueue = useSyncQueue(api, offlineList.store, {
    eventId: settings.eventId,
    gateId: settings.gateId,
    ready: offlineList.status !== "loading" && offlineList.status !== "error",
    reachable: online.status === "ready",
    now: clock,
    queueOptions: syncOptions,
  });
  const [localChallenge, setLocalChallenge] = useState(null);
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!offline) {
      setLocalChallenge(null);
      return undefined;
    }
    const renew = () =>
      setLocalChallenge((current) =>
        current && clock() / 1000 < current.expires_at ? current : createLocalChallenge(settings, clock()),
      );
    renew();
    const timer = setInterval(() => {
      setTick((n) => n + 1);
      renew();
    }, 1000);
    return () => clearInterval(timer);
  }, [offline, settings.eventId, settings.gateId]);
  const challenge = offline
    ? {
        ...online,
        status: localChallenge ? "ready" : "loading",
        challenge: localChallenge,
        secondsLeft: localChallenge ? Math.max(0, Math.ceil(localChallenge.expires_at - clock() / 1000)) : 0,
        refresh: () => {
          setLocalChallenge(createLocalChallenge(settings, clock()));
          online.refresh(); // back online as soon as the server answers again
        },
      }
    : online;
  const [result, setResultState] = useState(null);
  // GATE-15: the gate node's answer about the shown verdict's output, apart from the
  // verdict so that its arrival neither restarts the hold timer nor moves focus.
  const [chain, setChain] = useState(null);
  const chainRun = useRef(0);
  const busy = useRef(false);
  // GATE-13: the last challenges shown here, to tell a replay from an expired QR.
  const history = useRef([]);
  history.current = rememberChallenge(history.current, challenge.challenge);
  const feedback = useFeedback({ storage, factory: feedbackFactory });
  const [scan, setScan] = useState(() => loadScanSettings(storage));
  const firstSight = useMemo(() => createRepeatFilter(), []);
  const [entries, setEntries] = useState(() => loadEntryLog(storage, settings.eventId, settings.gateId));
  // GATE-06: every check-in is timed (a few numbers in memory); the card shows them on request.
  const [timingOn, setTimingOn] = useState(() => loadTimingSetting(storage));
  const [timingRecords, setTimingRecords] = useState([]);
  const timing = useMemo(() => createCheckinTiming({ onChange: setTimingRecords }), []);
  const shown = useRef(null); // { handle, outcome } of the result being rendered
  useEffect(() => {
    if (!timingOn) return undefined;
    globalThis.campusGateTiming = timing; // read by the e2e timing run
    return () => {
      if (globalThis.campusGateTiming === timing) delete globalThis.campusGateTiming;
    };
  }, [timingOn, timing]);
  useEffect(() => {
    const pending = shown.current;
    if (!pending) return;
    shown.current = null;
    nextPaint(() => timing.finish(pending.handle, pending.outcome));
  }, [result, timing]);

  function toggleContinuous() {
    const next = { continuous: !scan.continuous };
    saveScanSettings(next, storage);
    setScan(next);
  }

  function setResult(next, handle = null) {
    chainRun.current += 1;
    setChain(null);
    if (handle) shown.current = { handle, outcome: next.reason ?? next.kind };
    setResultState(next);
    feedback.play(feedbackKind(next));
    setEntries((log) => {
      const updated = recordEntry(log, next, clock());
      if (updated !== log) saveEntryLog(storage, settings.eventId, settings.gateId, updated);
      return updated;
    });
    if (next.offline) syncQueue.refresh();
    else if ((next.kind === "accepted" || next.kind === "rejected") && syncQueue.summary?.pending > 0) {
      syncQueue.sync(); // the API answered: send what waits
    }
  }

  /** Online verdict; offline (GATE-08) for a local challenge or when the API is unreachable. */
  async function verdictFor(response) {
    const store = offlineList.store.current;
    const local = () =>
      verifyOffline(response, { challenge: challenge.challenge, store, nowMs: clock(), gateId: settings.gateId });
    if (offline && store) return local();
    try {
      return await api.verify(response);
    } catch (error) {
      if (error instanceof NetworkError && store && offlineList.meta) return local();
      throw error;
    }
  }

  /**
   * GATE-15: after an accepted entry, ask this gate's own node about the output the
   * wallet signed for and add its answer to the verdict on screen. Never blocks or
   * changes the verdict; with no node configured (tests, a gate without one) it is off.
   */
  async function addChainCheck(outpoint) {
    if (!nodeRest || !outpoint) return;
    const run = chainRun.current;
    const update = (next) => {
      if (chainRun.current === run) setChain(next);
    };
    update("checking");
    let witnessScriptHex = null;
    try {
      const ticket = await offlineList.store.current?.findByOutpoint(settings.eventId, outpoint);
      witnessScriptHex = ticket?.witness_script_hex ?? null;
    } catch {
      // No list on this device: the check still says whether the output is unspent.
    }
    update(await checkWithPeer({ nodeRest, nodeName, peer: peerNode, outpoint, witnessScriptHex }));
  }

  async function handleDecode(text, { frameAt = null } = {}) {
    if (busy.current || !challenge.challenge) return;
    if (!firstSight(text)) return; // the same screen is still in front of the camera
    const handle = timing.begin(frameAt);
    const parsed = parseGateResponse(text, challenge.challenge);
    if (!parsed.ok) {
      const reason =
        parsed.reason === "other_challenge" ? staleReason(history.current, parsed.nonce, clock()) : parsed.reason;
      // A copy of an answer that was already checked is a refused entry, not a bad read.
      setResult(
        reason === "nonce_reused"
          ? { kind: "rejected", ticketId: parsed.ticketId, reason }
          : { kind: "local", reason },
        handle,
      );
      return;
    }
    if (challengeExpired(challenge.challenge, clock())) {
      // Signed in time but shown too late: the server would refuse it as well.
      setResult({ kind: "local", reason: "challenge_expired" }, handle);
      challenge.refresh();
      return;
    }
    history.current = markAnswered(history.current, parsed.response.nonce);
    busy.current = true;
    try {
      timing.mark(handle, "sent");
      const verdict = await verdictFor(parsed.response);
      timing.mark(handle, "answered");
      const shownResult =
        verdict.result === "accepted"
          ? {
              kind: "accepted",
              ticketId: verdict.ticket_id,
              firstCheckinAt: verdict.first_checkin_at,
              offline: Boolean(verdict.offline),
            }
          : {
              kind: "rejected",
              ticketId: verdict.ticket_id ?? null,
              reason: verdict.reason,
              firstCheckinAt: verdict.first_checkin_at,
              offline: Boolean(verdict.offline),
            };
      setResult(shownResult, handle);
      if (shownResult.kind === "accepted") addChainCheck(parsed.response.outpoint);
    } catch (error) {
      timing.mark(handle, "answered");
      const auth = error instanceof ApiError && AUTH_TEXT[error.status];
      setResult(auth ? { kind: "auth", status: error.status } : { kind: "error" }, handle);
    } finally {
      busy.current = false;
      challenge.refresh();
    }
  }

  return (
    // Browsers start audio only after a gesture: any tap at the station unlocks it.
    <div className="gate__station" onPointerDown={feedback.unlock}>
      <Card title={`${settings.eventId} · ${settings.gateId}`}>
        {offline && (
          <Notice tone="warning" title="Çevrimdışı mod.">
            Sunucuya ulaşılamıyor. Biletler bu cihazdaki listeden ({offlineList.meta.count} bilet) ve
            imzadan doğrulanıyor; girişler cihazda tutuluyor.
          </Notice>
        )}
        {challenge.status === "error" && (
          <Notice tone="danger" title="QR alınamadı.">
            {challenge.error?.status === 404
              ? "Etkinlik bulunamadı. Kapı ayarlarını kontrol edin."
              : (AUTH_TEXT[challenge.error?.status] ?? "Sunucuya ulaşılamadı.")}
          </Notice>
        )}
        {authProblem && challenge.status !== "error" && (
          <Notice tone="danger" title="Kapı anahtarı reddedildi">
            {AUTH_TEXT[authProblem]}
          </Notice>
        )}
        {challenge.challenge && (
          <div className="gate__challenge">
            <QrCode
              value={JSON.stringify(challenge.challenge)}
              label="Kapı QR kodu: cüzdanla okutun"
              size={280}
            />
            <p className="gate__hint" aria-live="off">
              Kalan süre: {challenge.secondsLeft} sn
            </p>
          </div>
        )}
        {challenge.status === "loading" && !challenge.challenge && (
          <p className="gate__hint" role="status">
            QR hazırlanıyor…
          </p>
        )}
        <div className="gate__actions">
          <Button variant="secondary" onClick={challenge.refresh}>
            Yeni QR
          </Button>
          <Button variant="secondary" onClick={onEditSettings}>
            Ayarlar
          </Button>
          <Button
            variant="secondary"
            aria-pressed={feedback.settings.sound}
            onClick={() => feedback.update({ sound: !feedback.settings.sound })}
          >
            {feedback.settings.sound ? "Ses açık" : "Ses kapalı"}
          </Button>
          <Button
            variant="secondary"
            aria-pressed={feedback.settings.vibration}
            onClick={() => feedback.update({ vibration: !feedback.settings.vibration })}
          >
            {feedback.settings.vibration ? "Titreşim açık" : "Titreşim kapalı"}
          </Button>
          <Button variant="secondary" aria-pressed={scan.continuous} onClick={toggleContinuous}>
            {scan.continuous ? "Sürekli tarama" : "Tek tek tarama"}
          </Button>
          <Button
            variant="secondary"
            aria-pressed={timingOn}
            onClick={() => {
              saveTimingSetting(!timingOn, storage);
              setTimingOn(!timingOn);
            }}
          >
            Zamanlama ölçümü
          </Button>
        </div>
      </Card>
      <ResultScreen result={result} chain={chain} onDismiss={() => setResultState(null)} holdMs={holdMs} />
      <CameraGate
        onDecode={handleDecode}
        paused={scannerPaused({ continuous: scan.continuous, showingResult: result !== null })}
        {...cameraProps}
      />
      <EntryCounter
        log={entries}
        nowMs={clock()}
        onReset={() => setEntries(clearEntryLog(storage, settings.eventId, settings.gateId))}
      />
      {timingOn && (
        <TimingCard
          summary={summarize(timingRecords)}
          onClear={timing.clear}
          onExport={() => downloadJson(timing.export(), `kapi-zamanlama-${settings.gateId}.json`)}
        />
      )}
      <SyncCard {...syncQueue} gateId={settings.gateId} nowMs={clock()} />
      <OfflineListCard {...offlineList} />
    </div>
  );
}

/** Gate check-in: show a challenge QR, scan the wallet's signed answer, verify it. */
export function CheckIn({
  api,
  storage = globalThis.localStorage,
  cameraProps,
  now,
  offlineStore,
  feedbackFactory,
  holdMs,
  token = null,
  requireToken = false,
  onTokenChange,
  authProblem = null,
  syncOptions,
  nodeRest = null,
  nodeName,
  peerNode = null,
}) {
  const [settings, setSettings] = useState(() => loadSettings(storage));
  const [editing, setEditing] = useState(settings === null || (requireToken && !token));

  if (editing || settings === null) {
    return (
      <GateSettings
        initial={settings}
        token={token}
        requireToken={requireToken}
        onClearToken={() => {
          onTokenChange?.(null);
          setEditing(true);
        }}
        onSave={(next, newToken) => {
          storage?.setItem(SETTINGS_KEY, JSON.stringify(next));
          if (newToken) onTokenChange?.(newToken);
          setSettings(next);
          setEditing(false);
        }}
      />
    );
  }
  return (
    <ChallengeStation
      key={`${settings.eventId}/${settings.gateId}`}
      api={api}
      settings={settings}
      onEditSettings={() => setEditing(true)}
      cameraProps={cameraProps}
      now={now}
      offlineStore={offlineStore}
      storage={storage}
      feedbackFactory={feedbackFactory}
      holdMs={holdMs}
      authProblem={authProblem}
      syncOptions={syncOptions}
      nodeRest={nodeRest}
      nodeName={nodeName}
      peerNode={peerNode}
    />
  );
}
