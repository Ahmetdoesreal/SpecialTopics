import { Button, CheckboxField, Notice } from "@campus-tickets/ui";
import { useState } from "react";
import { buildCollection, collectionText, downloadCollection, shareCollection } from "./collection.js";

/** What the holder reads after each action (WALLET-15). */
export const COLLECTION_TEXT = Object.freeze({
  shared: "Koleksiyon paylaşıldı.",
  copied: "Paylaşım bu tarayıcıda yok; koleksiyon metni panoya kopyalandı.",
  cancelled: "Paylaşım iptal edildi.",
  downloaded: "Koleksiyon dosyası indirildi.",
  failed: "Koleksiyon paylaşılamadı. Dosya olarak indirmeyi deneyin.",
});

/**
 * Under "Geçmiş etkinlikler": share the collection as text (with the JSON file
 * where the share sheet takes files) or download it as a JSON file. Ticket ids
 * are added only when the holder ticks the box.
 */
export function CollectionActions({ tickets, nowMs, share = shareCollection, download = downloadCollection }) {
  const [withIds, setWithIds] = useState(false);
  const [outcome, setOutcome] = useState(null);
  const [busy, setBusy] = useState(false);
  const collection = () => buildCollection(tickets, { nowMs, includeTicketIds: withIds });

  async function onShare() {
    setBusy(true);
    setOutcome(null);
    try {
      setOutcome(await share(collection()));
    } catch {
      setOutcome("failed");
    } finally {
      setBusy(false);
    }
  }

  function onDownload() {
    try {
      download(collection());
      setOutcome("downloaded");
    } catch {
      setOutcome("failed");
    }
  }

  const preview = collectionText(collection());
  return (
    <div className="wallet__collection" role="group" aria-label="Koleksiyonu paylaş">
      <CheckboxField
        id="collection-ids"
        label="Bilet kimliklerini ekle"
        hint="Bilet kimliği zincirdeki kaydı gösterir; o kayıttan cüzdanınızın anahtarı bulunabilir. Yalnızca biletin sizde olduğunu kanıtlamak istediğinizde ekleyin."
        checked={withIds}
        onChange={(e) => setWithIds(e.target.checked)}
      />
      <details className="wallet__collection-preview">
        <summary>Paylaşılacak metin</summary>
        <pre>{preview}</pre>
      </details>
      <div className="wallet__actions">
        <Button variant="secondary" busy={busy} disabled={busy} onClick={onShare}>
          Koleksiyonu paylaş
        </Button>
        <Button variant="secondary" onClick={onDownload}>
          Dosya olarak indir
        </Button>
      </div>
      {outcome && (
        <Notice tone={outcome === "failed" ? "danger" : outcome === "cancelled" ? "info" : "success"}>
          {COLLECTION_TEXT[outcome]}
        </Notice>
      )}
    </div>
  );
}
