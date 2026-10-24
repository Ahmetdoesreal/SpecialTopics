import { Button, Card, Notice, QrCode, TextField } from "@campus-tickets/ui";
import { useRef, useState } from "react";
import { CameraGate } from "../camera/CameraGate.jsx";
import { OfflineList } from "../offline/OfflineList.jsx";
import { REASON_TEXT, formatTime, parseGateResponse } from "./parseResponse.js";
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

function ResultNotice({ result }) {
  if (!result) return null;
  if (result.kind === "error") {
    return (
      <Notice tone="danger" title="Doğrulanamadı.">
        Sunucuya ulaşılamadı. Tekrar okutun.
      </Notice>
    );
  }
  if (result.kind === "accepted") {
    return (
      <Notice tone="success" title="Giriş onaylandı.">
        Bilet <code>{result.ticketId.slice(0, 12)}…</code>
      </Notice>
    );
  }
  const extra =
    result.reason === "already_used" && result.firstCheckinAt
      ? ` İlk giriş: ${formatTime(result.firstCheckinAt)}.`
      : "";
  const title = result.kind === "local" ? "Okunamadı." : "Giriş reddedildi.";
  return (
    <Notice tone="danger" title={title}>
      {(REASON_TEXT[result.reason] ?? result.reason) + extra}
    </Notice>
  );
}

function ChallengeStation({ api, settings, onEditSettings, cameraProps, now, offlineStore }) {
  const challenge = useChallenge(api, settings, { now });
  const [result, setResult] = useState(null);
  const busy = useRef(false);

  async function handleDecode(text) {
    if (busy.current || !challenge.challenge) return;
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
    <>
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
        </div>
      </Card>
      <div aria-live="assertive">
        <ResultNotice result={result} />
      </div>
      <CameraGate onDecode={handleDecode} {...cameraProps} />
      <OfflineList api={api} eventId={settings.eventId} storeOptions={offlineStore} />
    </>
  );
}

/** Gate check-in: show a challenge QR, scan the wallet's signed answer, verify it. */
export function CheckIn({ api, storage = globalThis.localStorage, cameraProps, now, offlineStore }) {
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
    />
  );
}
