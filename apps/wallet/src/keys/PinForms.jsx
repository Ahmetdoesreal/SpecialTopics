import { Button, Card, Notice, TextField } from "@campus-tickets/ui";
import { useEffect, useId, useState } from "react";
import { PIN_MAX, PIN_MIN, PIN_TEXT, WrongPinError, pinProblem } from "./pin.js";
import { PinRuleError, PinWaitError } from "./wallet.js";

const digitsOnly = (value) => value.replace(/\D/g, "").slice(0, PIN_MAX);

/** The PIN and its repeat, checked together; `check()` -> pin or null (errors shown). */
export function usePinPair() {
  const [pin, setPin] = useState("");
  const [again, setAgain] = useState("");
  const [errors, setErrors] = useState({});
  function check() {
    const problem = pinProblem(pin);
    const next = problem ? { pin: PIN_TEXT[problem] } : pin !== again ? { again: PIN_TEXT.mismatch } : {};
    setErrors(next);
    return Object.keys(next).length ? null : pin;
  }
  return { pin, again, setPin, setAgain, errors, setErrors, check };
}

/** Two PIN fields (new PIN + repeat) for create, restore and migration. */
export function PinFields({ pair, disabled }) {
  const id = useId();
  return (
    <>
      <TextField
        id={`${id}-pin`}
        label="PIN"
        type="password"
        inputMode="numeric"
        autoComplete="new-password"
        hint={`${PIN_MIN}–${PIN_MAX} rakam. Cüzdanı açmak ve bilet imzalamak için sorulur.`}
        value={pair.pin}
        error={pair.errors.pin}
        disabled={disabled}
        onChange={(e) => {
          pair.setPin(digitsOnly(e.target.value));
          pair.setErrors({});
        }}
      />
      <TextField
        id={`${id}-again`}
        label="PIN (tekrar)"
        type="password"
        inputMode="numeric"
        autoComplete="new-password"
        value={pair.again}
        error={pair.errors.again}
        disabled={disabled}
        onChange={(e) => {
          pair.setAgain(digitsOnly(e.target.value));
          pair.setErrors({});
        }}
      />
    </>
  );
}

/** First step of a new wallet: choose the PIN that seals its recovery words. */
export function PinSetup({ onSubmit, busy, onCancel }) {
  const pair = usePinPair();
  async function submit(event) {
    event.preventDefault();
    const pin = pair.check();
    if (!pin || busy) return;
    try {
      await onSubmit(pin);
    } catch (error) {
      if (error instanceof PinRuleError) pair.setErrors({ pin: PIN_TEXT[error.problem] });
      else throw error;
    }
  }
  return (
    <Card title="PIN belirleyin">
      <form onSubmit={submit} noValidate aria-label="PIN belirleyin">
        <p className="wallet__hint">
          Kurtarma kelimeleriniz bu cihazda bu PIN ile şifrelenir. PIN&apos;i unutursanız cüzdanı
          kelimelerinizle geri yüklersiniz.
        </p>
        <PinFields pair={pair} disabled={busy} />
        <div className="wallet__stack">
          <Button type="submit" size="lg" fullWidth disabled={busy}>
            {busy ? "Oluşturuluyor…" : "Cüzdanı oluştur"}
          </Button>
          <Button variant="secondary" fullWidth onClick={onCancel} disabled={busy}>
            Vazgeç
          </Button>
        </div>
      </form>
    </Card>
  );
}

function waitText(until, nowMs) {
  const seconds = Math.max(1, Math.ceil((until - nowMs) / 1000));
  return seconds >= 120 ? `${Math.ceil(seconds / 60)} dakika` : `${seconds} saniye`;
}

/** A sealed wallet after a reload or "Kilitle": ask for the PIN. */
export function UnlockScreen({ unlock, forget, now = () => Date.now() }) {
  const id = useId();
  const [pin, setPin] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [waitUntil, setWaitUntil] = useState(null);
  const [forgetting, setForgetting] = useState(false);
  const [, setTick] = useState(0);

  useEffect(() => {
    if (!waitUntil) return undefined;
    const timer = setInterval(() => {
      setTick((n) => n + 1);
      if (now() >= waitUntil) setWaitUntil(null);
    }, 1000);
    return () => clearInterval(timer);
  }, [waitUntil, now]);

  const waiting = waitUntil !== null && now() < waitUntil;

  async function submit(event) {
    event.preventDefault();
    if (busy || waiting) return;
    if (!pin) {
      setError(PIN_TEXT.format);
      return;
    }
    setBusy(true);
    try {
      await unlock(pin);
    } catch (failure) {
      setPin("");
      if (failure instanceof PinWaitError) {
        setWaitUntil(failure.until);
        setError(null);
      } else if (failure instanceof WrongPinError) {
        setWaitUntil(failure.waitUntil ?? null);
        setError(PIN_TEXT.wrong);
      } else {
        setError("Cüzdan açılamadı.");
      }
      document.getElementById(`${id}-pin`)?.focus();
    } finally {
      setBusy(false);
    }
  }

  if (forgetting) {
    return (
      <Card title="PIN'i unuttum">
        <Notice tone="warning" title="Cüzdan bu cihazdan silinir.">
          Biletleriniz kaybolmaz: kurtarma kelimelerinizle cüzdanı geri yükleyip yeni bir PIN
          belirlersiniz. Kelimeleriniz yanınızda değilse silmeyin.
        </Notice>
        <div className="wallet__stack">
          <Button variant="danger" fullWidth onClick={forget}>
            Cüzdanı sil, kelimelerle geri yükleyeceğim
          </Button>
          <Button variant="secondary" fullWidth onClick={() => setForgetting(false)}>
            Vazgeç
          </Button>
        </div>
      </Card>
    );
  }

  return (
    <Card title="Cüzdan kilitli">
      <form onSubmit={submit} noValidate aria-label="Cüzdanı aç">
        <TextField
          id={`${id}-pin`}
          label="PIN"
          type="password"
          inputMode="numeric"
          autoComplete="current-password"
          value={pin}
          error={error}
          disabled={busy}
          onChange={(e) => {
            setPin(digitsOnly(e.target.value));
            setError(null);
          }}
        />
        {waiting && (
          <p className="wallet__hint" role="status">
            Çok fazla yanlış deneme. {waitText(waitUntil, now())} sonra tekrar deneyin.
          </p>
        )}
        <div className="wallet__stack">
          <Button type="submit" size="lg" fullWidth disabled={busy || waiting}>
            {busy ? "Açılıyor…" : "Aç"}
          </Button>
          <Button variant="secondary" fullWidth onClick={() => setForgetting(true)} disabled={busy}>
            PIN&apos;i unuttum
          </Button>
        </div>
      </form>
    </Card>
  );
}

/** A wallet from before WALLET-03 keeps its words in plain text: offer to seal them. */
export function ProtectCard({ protect }) {
  const pair = usePinPair();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  async function submit(event) {
    event.preventDefault();
    const pin = pair.check();
    if (!pin || busy) return;
    setBusy(true);
    setFailed(false);
    try {
      await protect(pin);
    } catch (error) {
      if (error instanceof PinRuleError) pair.setErrors({ pin: PIN_TEXT[error.problem] });
      else setFailed(true);
      setBusy(false);
    }
  }
  return (
    <Notice tone="danger" title="Kurtarma kelimeleriniz şifresiz duruyor.">
      <p className="wallet__hint">
        Bu cüzdan PIN koruması gelmeden oluşturuldu. Bu cihaza erişen biri kelimelerinizi okuyabilir.
        Bir PIN belirleyin; kelimeler şifrelenir, şifresiz kopya silinir.
      </p>
      <form onSubmit={submit} noValidate aria-label="PIN ile koru">
        <PinFields pair={pair} disabled={busy} />
        {failed && <p className="ct-field__error">Şifrelenemedi; kelimeleriniz olduğu gibi duruyor.</p>}
        <Button type="submit" fullWidth disabled={busy}>
          {busy ? "Şifreleniyor…" : "PIN ile koru"}
        </Button>
      </form>
    </Notice>
  );
}
