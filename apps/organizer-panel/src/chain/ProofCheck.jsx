import { Notice, formatNumber, parseBundle, verifyBundle } from "@campus-tickets/ui";
import { useId, useState } from "react";
import { TxLink } from "./TxLink.jsx";

/** What the file check says about a bundle (verifyBundle's answer). */
export function bundleText(result) {
  switch (result.state) {
    case "valid": {
      const above = result.confirmations - 1;
      const path = result.depth === 0 ? "bloktaki tek işlem" : `${result.depth} adımlık Merkle yolu`;
      return `İşlem blok ${formatNumber(result.height)} içinde, üstünde ${formatNumber(above)} blok daha (${formatNumber(result.confirmations)} onay) · ${path}`;
    }
    case "bad-merkle":
      return "İşlemin Merkle yolu bloğun köküne ulaşmıyor";
    case "bad-block":
      return "Blok başlığı kendi hash'ine uymuyor ya da iş kanıtı yok";
    case "bad-chain":
      return `Üstteki blok ${formatNumber(result.failedAt)} zincire uymuyor`;
    default:
      return "Dosya eksik ya da bozuk";
  }
}

/**
 * Is the bundle's block on the club node's chain now? `{state: "same" | "other"
 * | "unreachable", confirmations}`: `other` means the node has a different block
 * at that height, so the proof is on a branch the network left.
 */
export async function onClubChain(nodeRest, bundle) {
  try {
    const [block, info] = await Promise.all([nodeRest.block(bundle.block.height), nodeRest.chainInfo()]);
    if (block.hash !== bundle.block.hash) return { state: "other" };
    return { state: "same", confirmations: info.height - bundle.block.height + 1 };
  } catch {
    return { state: "unreachable" };
  }
}

export function clubText(club) {
  if (club.state === "same") {
    return `Kulüp düğümünün zincirinde de aynı blok · şimdi ${formatNumber(club.confirmations)} onay`;
  }
  if (club.state === "other") return "Kulüp düğümünde bu yükseklikte başka bir blok var: kanıt terk edilmiş bir dalda";
  return "Kulüp düğümüne ulaşılamadı; yalnızca dosya denetlendi";
}

/** Reads, parses and checks a proof file; with a node, also where its block is now. */
export async function checkProofFile(text, nodeRest) {
  let bundle;
  try {
    bundle = parseBundle(text);
  } catch {
    return { state: "not-a-proof" };
  }
  const result = await verifyBundle(bundle);
  const club = result.state === "valid" && nodeRest ? await onClubChain(nodeRest, bundle) : null;
  return { ...result, bundle, club };
}

/**
 * PANEL-21: check a ticket proof file a holder saved from the wallet
 * ("Kanıtı indir"). The panel repeats the Merkle, proof-of-work and header-link
 * checks from the file alone, then asks the club node whether the block is still
 * on its chain. Nothing is sent anywhere.
 */
export function ProofCheck({ nodeRest = null }) {
  const id = useId();
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState(false);

  async function onFile(event) {
    const file = event.target.files?.[0];
    if (!file) return;
    setBusy(true);
    try {
      setResult(await checkProofFile(await file.text(), nodeRest));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="panel__proof">
      <p className="panel__proof-intro">
        Bir bilet sahibinin cüzdandan indirdiği kanıt dosyasını seçin. Panel kanıtı dosyanın kendisinden doğrular;
        dosya hiçbir yere gönderilmez.
      </p>
      <label className="panel__proof-file" htmlFor={id}>
        Kanıt dosyası (.json)
      </label>
      <input id={id} type="file" accept="application/json,.json" onChange={onFile} />
      {busy && <p className="panel__proof-note">Denetleniyor…</p>}
      {!busy && result?.state === "not-a-proof" && (
        <Notice tone="warning" title="Bu bir bilet kanıtı dosyası değil" />
      )}
      {!busy && result && result.state !== "not-a-proof" && (
        <div className="panel__proof-result" data-state={result.state}>
          <Notice tone={result.state === "valid" ? "success" : "warning"} title={result.state === "valid" ? "Kanıt geçerli" : "Kanıt tutmuyor"}>
            {bundleText(result)}
          </Notice>
          {result.bundle?.outpoint && <TxLink txid={result.bundle.txid} label="Biletin işlemi" />}
          {result.club && (
            <p className="panel__proof-club" data-state={result.club.state}>
              {clubText(result.club)}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
