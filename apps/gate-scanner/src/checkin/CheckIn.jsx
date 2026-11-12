import { Button, Card, Notice, QrCode, TextField } from "@campus-tickets/ui";
import { useMemo, useRef, useState } from "react";
import { CameraGate } from "../camera/CameraGate.jsx";
import { feedbackKind } from "../feedback/feedback.js";
import { useFeedback } from "../feedback/useFeedback.js";
import { OfflineList } from "../offline/OfflineList.jsx";
import { parseGateResponse } from "./parseResponse.js";
import { ResultScreen } from "./ResultScreen.jsx";
import {
  createRepeatFilter,
  loadScanSettings,
  saveScanSettings,
  scannerPaused,
} from "./scanMode.js";
import { useChallenge } from "./useChallenge.js";

const SLUG = /^[A-Za-z0-9_-]{1,64}$/;
const SETTINGS_KEY = "campus-tickets-gate-settings";

export function loadSettings(storage = globalThis.localStorage) {
  try {
    const saved = JSON.parse(storage?.getItem(SETTINGS_KEY) ?? "null");
    if (saved && SLUG.test(saved.eventId) && SLUG.test(saved.gateId)) return saved;
  } catch {
    // ignore unreadable settings
  }
  return null;
}

function GateSettings({ initial, onSave }) {
  const [eventId, setEventId] = useState(initial?.eventId ?? "");
  const [gateId, setGateId] = useState(initial?.gateId ?? "");
  const [errors, setErrors] = useState({});

  function submit(event) {
    event.preventDefault();
    const next = {};
    if (!SLUG.test(eventId)) next.eventId = "Harf, rakam, - ve _ (en çok 64).";
    if (!SLUG.test(gateId)) next.gateId = "Harf, rakam, - ve _ (en çok 64).";
    setErrors(next);
    if (Object.keys(next).length === 0) onSave({ eventId, gateId });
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
        <Button type="submit" fullWidth>
          Kaydet
        </Button>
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
}) {
  const challenge = useChallenge(api, settings, { now });
  const [result, setResultState] = useState(null);
  const busy = useRef(false);
  const feedback = useFeedback({ storage, factory: feedbackFactory });
  const [scan, setScan] = useState(() => loadScanSettings(storage));
  const firstSight = useMemo(() => createRepeatFilter(), []);

  function toggleContinuous() {
    const next = { continuous: !scan.continuous };
    saveScanSettings(next, storage);
    setScan(next);
  }

  function setResult(next) {
    setResultState(next);
    feedback.play(feedbackKind(next));
  }

  async function handleDecode(text) {
    if (busy.current || !challenge.challenge) return;
    if (!firstSight(text)) return; // the same screen is still in front of the camera
    const parsed = parseGateResponse(text, challenge.challenge);
    if (!parsed.ok) {
      setResult({ kind: "local", reason: parsed.reason });
      return;
    }
    busy.current = true;
    try {
      const verdict = await api.verify(parsed.response);
      setResult(
        verdict.result === "accepted"
          ? { kind: "accepted", ticketId: verdict.ticket_id }
          : { kind: "rejected", reason: verdict.reason, firstCheckinAt: verdict.first_checkin_at },
      );
    } catch {
      setResult({ kind: "error" });
    } finally {
      busy.current = false;
      challenge.refresh();
    }
  }

  return (
    // Browsers start audio only after a gesture: any tap at the station unlocks it.
    <div className="gate__station" onPointerDown={feedback.unlock}>
      <Card title={`${settings.eventId} · ${settings.gateId}`}>
        {challenge.status === "error" && (
          <Notice tone="danger" title="QR alınamadı.">
            {challenge.error?.status === 404
              ? "Etkinlik bulunamadı. Kapı ayarlarını kontrol edin."
              : "Sunucuya ulaşılamadı."}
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
        </div>
      </Card>
      <ResultScreen result={result} onDismiss={() => setResultState(null)} holdMs={holdMs} />
      <CameraGate
        onDecode={handleDecode}
        paused={scannerPaused({ continuous: scan.continuous, showingResult: result !== null })}
        {...cameraProps}
      />
      <OfflineList api={api} eventId={settings.eventId} storeOptions={offlineStore} />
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
}) {
  const [settings, setSettings] = useState(() => loadSettings(storage));
  const [editing, setEditing] = useState(settings === null);

  if (editing || settings === null) {
    return (
      <GateSettings
        initial={settings}
        onSave={(next) => {
          storage?.setItem(SETTINGS_KEY, JSON.stringify(next));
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
    />
  );
}
