import { Button, Card, Notice } from "@campus-tickets/ui";
import { useId, useState } from "react";
import { checkRestorePhrase, restoreErrorText } from "./backup.js";
import { normalizeMnemonic } from "./keys.js";
import { PIN_TEXT } from "./pin.js";
import { PinFields, usePinPair } from "./PinForms.jsx";
import { PinRuleError, RestoreError } from "./wallet.js";

/** Restore a wallet from its recovery words (WALLET-02), sealed with a new PIN (WALLET-03). */
export function RestoreForm({ restore, busy, onCancel }) {
  const id = useId();
  const [text, setText] = useState("");
  const [error, setError] = useState(null);
  const pair = usePinPair();
  const count = normalizeMnemonic(text) ? normalizeMnemonic(text).split(" ").length : 0;

  async function handleSubmit(event) {
    event.preventDefault();
    if (busy) return;
    const result = checkRestorePhrase(text);
    if (!result.ok) {
      setError(restoreErrorText(result));
      document.getElementById(`${id}-words`)?.focus();
      return;
    }
    setError(null);
    const pin = pair.check();
    if (!pin) return;
    try {
      await restore(result.phrase, pin);
    } catch (failure) {
      if (failure instanceof PinRuleError) pair.setErrors({ pin: PIN_TEXT[failure.problem] });
      else setError(failure instanceof RestoreError ? restoreErrorText(failure.result) : "Cüzdan geri yüklenemedi.");
    }
  }

  return (
    <Card title="Kelimelerle geri yükle">
      <form onSubmit={handleSubmit} noValidate aria-label="Kelimelerle geri yükle">
        <div className={`ct-field${error ? " ct-field--invalid" : ""}`}>
          <label className="ct-field__label" htmlFor={`${id}-words`}>
            Kurtarma kelimeleri
          </label>
          <textarea
            id={`${id}-words`}
            className="ct-field__control wallet__phrase"
            rows={4}
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            value={text}
            aria-invalid={error ? "true" : undefined}
            aria-describedby={`${id}-hint${error ? ` ${id}-error` : ""}`}
            onChange={(change) => {
              setText(change.target.value);
              setError(null);
            }}
          />
          <p id={`${id}-hint`} className="ct-field__hint">
            Kâğıttaki kelimeleri sırasıyla, aralarında boşlukla yazın · {count} kelime
          </p>
          {error && (
            <p id={`${id}-error`} className="ct-field__error">
              {error}
            </p>
          )}
        </div>
        <PinFields pair={pair} disabled={busy} />
        <div className="wallet__stack">
          <Button type="submit" size="lg" fullWidth disabled={busy}>
            {busy ? "Geri yükleniyor…" : "Geri yükle"}
          </Button>
          <Button variant="secondary" fullWidth onClick={onCancel} disabled={busy}>
            Vazgeç
          </Button>
        </div>
      </form>
      <Notice tone="info" title="Yalnızca signet">
        Gerçek bitcoin tutan bir cüzdanın kelimelerini buraya girmeyin.
      </Notice>
    </Card>
  );
}
