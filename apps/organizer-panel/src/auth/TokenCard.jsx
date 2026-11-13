import { Button, Notice, TextField } from "@campus-tickets/ui";
import { useState } from "react";
import { maskToken, normalizeToken } from "./organizerToken.js";

/**
 * Organizer token entry. Creating, minting and assigning need it; listing does
 * not. `rejected` is set when the API answered 401 with the current token.
 */
export function TokenCard({ token, rejected, onSave, onClear }) {
  const [editing, setEditing] = useState(!token);
  const [text, setText] = useState("");
  const [error, setError] = useState(null);
  const open = editing || !token || rejected;

  function handleSubmit(event) {
    event.preventDefault();
    const next = normalizeToken(text);
    if (!next) {
      setError("Anahtarı boşluksuz, tek satır olarak yapıştırın.");
      return;
    }
    setError(null);
    setText("");
    setEditing(false);
    onSave(next);
  }

  return (
    <div className="panel__token">
      {rejected && (
        <Notice tone="danger" title="Anahtar reddedildi.">
          API bu anahtarı tanımadı (401). Kulüpten yeni bir organizatör anahtarı alın.
        </Notice>
      )}
      {!token && !rejected && (
        <Notice tone="warning" title="Organizatör anahtarı gerekli.">
          Etkinlik oluşturmak, mint etmek ve bilet atamak için anahtarı girin. Etkinlik listesi anahtarsız da görünür.
        </Notice>
      )}
      {token && !open && (
        <div className="panel__token-row">
          <p className="panel__hint" role="status">
            Anahtar kayıtlı <code>{maskToken(token)}</code> · bu sekme kapanınca silinir.
          </p>
          <Button variant="secondary" onClick={() => setEditing(true)}>
            Değiştir
          </Button>
          <Button variant="secondary" onClick={onClear}>
            Sil
          </Button>
        </div>
      )}
      {open && (
        <form onSubmit={handleSubmit} noValidate aria-label="Organizatör anahtarı">
          <TextField
            id="organizer-token"
            label="Organizatör anahtarı"
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={text}
            error={error}
            hint="campus_tickets_api.auth new organizer <cihaz> komutunun verdiği anahtar."
            onChange={(event) => setText(event.target.value)}
          />
          <div className="panel__token-row">
            <Button type="submit">Anahtarı kaydet</Button>
            {token && !rejected && (
              <Button variant="secondary" onClick={() => setEditing(false)}>
                Vazgeç
              </Button>
            )}
          </div>
        </form>
      )}
    </div>
  );
}
