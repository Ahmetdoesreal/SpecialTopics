import {
  Button,
  ConfirmationMeter,
  TxId,
  buildBundle,
  bundleFileName,
  checkHeaders,
  createNodeRest,
  encodeProofQr,
  formatNumber,
  proveInclusion,
  QrCode,
  usePolled,
} from "@campus-tickets/ui";
import { createContext, useContext, useEffect, useState } from "react";
import { cachedText, loadProof, saveProof } from "./proofCache.js";

export const PROOF_POLL_MS = 15_000;

/**
 * WALLET-16: the node this wallet reads the chain from, `{rest, name}` or null.
 * App provides it; by default the /node proxy (VITE_NODE_REST) with the real API.
 */
export const WalletNode = createContext(null);

export function defaultNode(env = import.meta.env ?? {}) {
  return {
    rest: createNodeRest({ baseUrl: env.VITE_NODE_REST || "/node/rest" }),
    name: env.VITE_NODE_NAME || "cüzdan düğümü",
    peer: defaultPeer(env),
  };
}

/**
 * WALLET-20: a second node the wallet asks the same question (`/peer` proxy,
 * VITE_PEER_REST; "off" for none). One node can be behind, or lie; two that
 * give the same answer are much harder to fool.
 */
export function defaultPeer(env = import.meta.env ?? {}) {
  if (env.VITE_PEER_REST === "off") return null;
  return {
    rest: createNodeRest({ baseUrl: env.VITE_PEER_REST || "/peer/rest" }),
    name: env.VITE_PEER_NAME || "ikinci düğüm",
  };
}

/**
 * WALLET-20: do the two nodes say the same about the ticket's output? Both must
 * have it unspent in the same block (or both in the mempool), or both not have
 * it. `unknown` while either has not answered or cannot be reached.
 */
export function outputsAgree(own, other) {
  if (!own || !other) return "unknown";
  if (own.unspent !== other.unspent) return "disagree";
  if (!own.unspent) return "agree";
  return (own.height ?? null) === (other.height ?? null) ? "agree" : "disagree";
}

/** The second node's line under the proof. */
export function peerProofText(name, own, other, error) {
  const who = `İkinci düğüm ${name}`;
  if (error) return `${who}: ulaşılamadı`;
  if (!other) return `${who}: okunuyor…`;
  const agrees = outputsAgree(own, other);
  if (agrees === "agree") return `${who}: aynı cevap · 2/2 düğüm`;
  if (!other.unspent) return `${who}: farklı cevap · çıktı bu düğümde yok`;
  if (other.height === null) return `${who}: farklı cevap · mempool'da`;
  if (agrees === "unknown") return `${who}: blok ${formatNumber(other.height)}`;
  return `${who}: farklı cevap · blok ${formatNumber(other.height)}`;
}

function PeerProof({ peer, outpoint, own, pollMs }) {
  const answer = usePolled(() => peer.rest.output(outpoint), pollMs, [peer, outpoint]);
  const agrees = answer.error ? "unknown" : outputsAgree(own, answer.data);
  return (
    <p className="wallet__proof-peer" data-agrees={answer.error ? "unreachable" : agrees}>
      {peerProofText(peer.name, own, answer.data, answer.error)}
    </p>
  );
}

/** What the proof says, from the node's answer about the ticket's output. */
export function proofText(output, error, nodeName) {
  if (error) return `${nodeName} düğümüne ulaşılamadı`;
  if (!output) return `${nodeName} düğümünden okunuyor…`;
  if (!output.unspent) return `Çıktı ${nodeName} düğümünde yok ya da harcanmış`;
  if (output.height === null) return `Mempool'da, ${nodeName} düğümü blok bekliyor`;
  return `${nodeName} düğümünde · blok ${formatNumber(output.height)}`;
}

/** `bitcoin-cli gettxout <txid> <vout>`: the same question, asked of any node by hand. */
export function verifyCommand(outpoint) {
  const [txid, vout] = String(outpoint).split(":");
  return `bitcoin-cli gettxout ${txid} ${vout ?? 0}`;
}

/** What the output's script says about who can spend it. */
export function scriptKind(scriptHex = "") {
  if (/^0020[0-9a-f]{64}$/.test(scriptHex)) return "P2WSH: sizin anahtarınız ve kulübün anahtarı birlikte";
  if (/^0014[0-9a-f]{40}$/.test(scriptHex)) return "P2WPKH: tek anahtar";
  return "Bilinmeyen betik";
}

/**
 * WALLET-18: the ticket's transaction, proved into its block on this device. The
 * wallet reads the block's txids and header root from its node, recomputes the
 * Merkle root and the transaction's own path to it, and needs both to match.
 */
export async function merkleProof(rest, outpoint, height) {
  const [txid] = String(outpoint).split(":");
  const block = await rest.block(height);
  const proof = await proveInclusion({ txid, txids: block.txids, root: block.merkleroot });
  return { ...proof, height: block.height, blockRoot: block.merkleroot, block };
}

/** What the Merkle check says. */
export function merkleText(proof, error) {
  if (error) return "Blok düğümden okunamadı";
  if (!proof) return "Merkle kanıtı hesaplanıyor…";
  const block = `blok ${formatNumber(proof.height)}`;
  if (proof.state === "absent") return `İşlem ${block} içinde bulunamadı`;
  if (proof.state === "mismatch") return `${block} işlemleri başlıktaki Merkle köküne uymuyor`;
  const steps = proof.depth === 0 ? "bloktaki tek işlem" : `${proof.depth} adımlık Merkle yolu`;
  return `İşlem ${block} başlığına bağlı: ${steps}, ${formatNumber(proof.txCount)} işlem arasından`;
}

/** WALLET-19: at most this many headers are re-hashed, from the ticket's block up. */
export const HEADER_CHECK_MAX = 100;

/**
 * WALLET-19: the confirmations, checked on this device. The wallet reads the
 * headers from the ticket's block up to its node's tip, re-hashes each one,
 * checks its proof of work and that each names the one before it. The first
 * header must be the block the Merkle proof used, so the transaction, its block
 * and the work on top of it form one chain the device checked.
 */
export async function headerProof(rest, height, merkleroot) {
  const { height: tip } = await rest.chainInfo();
  const count = Math.max(1, Math.min(tip - height + 1, HEADER_CHECK_MAX));
  const headers = await rest.headers(height, count);
  if (headers[0]?.height !== height || headers[0]?.merkleroot !== merkleroot) {
    return { state: "other-block", count: headers.length, failedAt: height };
  }
  return { ...(await checkHeaders(headers)), from: height, headers };
}

/**
 * WALLET-21: saves the proof the device just checked as a file (see
 * proofBundle.js): the block header, the transaction's Merkle path and the
 * headers on top. Anyone can check it later without a node.
 */
export async function saveBundle({ outpoint, block, headers, network = null, save = downloadJson }) {
  const bundle = await buildBundle({ outpoint, block, headers, network });
  save(bundleFileName(bundle), bundle);
  return bundle;
}

function downloadJson(name, value) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2)], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

/** WALLET-24: the proof as one QR code, for handing it over phone to phone. */
export async function proofQrText({ outpoint, block, headers }) {
  return encodeProofQr(await buildBundle({ outpoint, block, headers }));
}

function SaveBundle({ outpoint, block, headers, save }) {
  const [saved, setSaved] = useState(null);
  const [qr, setQr] = useState(null);
  async function toggleQr() {
    if (qr) return setQr(null);
    try {
      setQr(await proofQrText({ outpoint, block, headers }));
    } catch {
      setQr(false);
    }
  }
  async function onClick() {
    try {
      const bundle = await saveBundle({ outpoint, block, headers, save });
      setSaved(bundleFileName(bundle));
    } catch {
      setSaved(false);
    }
  }
  return (
    <div className="wallet__bundle">
      <div className="wallet__bundle-actions">
        <Button variant="secondary" onClick={onClick}>
          Kanıtı indir
        </Button>
        <Button variant="secondary" aria-expanded={Boolean(qr)} onClick={toggleQr}>
          {qr ? "QR'ı gizle" : "QR olarak göster"}
        </Button>
      </div>
      {qr && (
        <figure className="wallet__bundle-qr">
          <QrCode value={qr} level="L" label="Bilet kanıtı QR kodu" />
          <figcaption className="wallet__hint">
            Alıcı bunu kendi cüzdanında “Satıcının kanıtı” bölümünden okutur; dosya göndermeye gerek yok.
          </figcaption>
        </figure>
      )}
      {qr === false && <p className="wallet__hint">Kanıt QR koduna sığmadı; dosyayı indirin.</p>}
      <p className="wallet__hint" aria-live="polite">
        {saved
          ? `${saved} kaydedildi. Düğümü olmayan biri de bu dosyayı doğrulayabilir.`
          : saved === false
            ? "Kanıt dosyası yazılamadı"
            : "İşlemin bu blokta ve üstündeki blokların altında olduğunu gösterir; çıktının hâlâ harcanmamış olduğunu göstermez."}
      </p>
    </div>
  );
}

/** What the header check says. */
export function headerText(check, error) {
  if (error) return "Başlıklar düğümden okunamadı";
  if (!check) return "Başlıklar bu cihazda hashleniyor…";
  const at = `Blok ${formatNumber(check.failedAt)}`;
  if (check.state === "bad-hash") return `${at} başlığı bildirilen hash'e uymuyor`;
  if (check.state === "bad-work") return `${at} hash'i hedefin üstünde: iş kanıtı yok`;
  if (check.state === "broken-link") return `${at} bir önceki bloğa bağlanmıyor`;
  if (check.state === "other-block") return `${at} başlığı Merkle kanıtındaki bloğa uymuyor`;
  const from = `Blok ${formatNumber(check.from)}`;
  if (check.count === 1) return `${from} başlığı bu cihazda hashlendi ve iş kanıtını taşıyor`;
  return `${from} ve üstündeki ${formatNumber(check.count - 1)} blok bu cihazda hashlendi: hepsi iş kanıtını taşıyor ve birbirine bağlı`;
}

function MerkleProof({ outpoint, height, save, onChecked }) {
  const node = useContext(WalletNode);
  const proof = usePolled(() => merkleProof(node.rest, outpoint, height), 0, [node, outpoint, height]);
  const included = proof.data?.state === "included" ? proof.data : null;
  const headers = usePolled(
    () => (included ? headerProof(node.rest, height, included.blockRoot) : Promise.resolve(null)),
    0,
    [node, height, included?.blockRoot],
  );
  const headersBad = included && headers.data && headers.data.state !== "valid";
  // WALLET-23: remember what the device checked itself.
  const checkedCount = included && headers.data?.state === "valid" ? headers.data.count : null;
  useEffect(() => {
    if (checkedCount) onChecked?.({ height, count: checkedCount });
  }, [checkedCount, height]);
  const state = proof.error ? "unreachable" : headersBad ? "bad-header" : (proof.data?.state ?? "checking");
  return (
    <div className="wallet__merkle" data-state={state} role="status">
      <p className="wallet__merkle-text">{merkleText(proof.data, proof.error)}</p>
      {included && (
        <>
          <p className="wallet__merkle-text" data-headers={headers.data?.state ?? "checking"}>
            {headerText(headers.data, headers.error)}
          </p>
          <p className="wallet__hint">
            Merkle kökü bu cihazda hesaplandı: <code className="wallet__verify-code">{included.root}</code>
          </p>
          {headers.data?.state === "valid" && (
            <SaveBundle outpoint={outpoint} block={included.block} headers={headers.data.headers} save={save} />
          )}
        </>
      )}
    </div>
  );
}

/**
 * WALLET-17: check the proof yourself. The output's script and value as the node
 * gave them, and the command that asks any other node the same question.
 */
function VerifyYourself({ outpoint, output, save, onChecked }) {
  const [copied, setCopied] = useState(false);
  // WALLET-18: the block is read only once the holder opens the check.
  const [open, setOpen] = useState(false);
  const command = verifyCommand(outpoint);
  async function copy() {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }
  return (
    <details className="wallet__verify" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>Kendin doğrula</summary>
      {open && output.height !== null && output.height !== undefined && (
        <MerkleProof outpoint={outpoint} height={output.height} save={save} onChecked={onChecked} />
      )}
      <dl className="wallet__verify-facts">
        {output?.scriptHex && (
          <>
            <dt>Kilit</dt>
            <dd>{scriptKind(output.scriptHex)}</dd>
            <dt>Betik</dt>
            <dd>
              <code className="wallet__verify-code">{output.scriptHex}</code>
            </dd>
          </>
        )}
        {Number.isFinite(output?.valueSats) && (
          <>
            <dt>Değer</dt>
            <dd>{formatNumber(output.valueSats)} sat</dd>
          </>
        )}
      </dl>
      <p className="wallet__hint">Başka bir düğümde de aynı çıktıyı sorabilirsiniz:</p>
      <code className="wallet__verify-code wallet__verify-command">{command}</code>
      <Button variant="secondary" onClick={copy}>
        {copied ? "Kopyalandı" : "Komutu kopyala"}
      </Button>
    </details>
  );
}

/**
 * The ticket's proof (WALLET-16): the output that holds it, read straight from
 * the wallet's own node, not from the API. Where it is (block) and how deep
 * (confirmations), so the holder can see the ticket is really on the chain.
 */
export function TicketProof({ outpoint, pollMs = PROOF_POLL_MS, save, storage = globalThis.localStorage, now }) {
  const node = useContext(WalletNode);
  const proof = usePolled(() => (node ? node.rest.output(outpoint) : Promise.resolve(null)), pollMs, [node, outpoint]);
  const output = proof.data;
  // WALLET-23: keep every mined answer, to show while the node is out of reach.
  const [cached, setCached] = useState(() => (outpoint ? loadProof(storage, outpoint) : null));
  const mined = output?.unspent && output.height ? output : null;
  useEffect(() => {
    if (!mined || !outpoint) return;
    const seen = { height: mined.height, confirmations: mined.confirmations, tip: mined.tip, node: node?.name, at: (now ?? Date.now)() };
    setCached(saveProof(storage, outpoint, { seen }));
    // Only a new block or confirmation count is worth writing down.
  }, [mined?.height, mined?.confirmations, outpoint]);
  const onChecked = (checked) => setCached(saveProof(storage, outpoint, { checked: { ...checked, at: (now ?? Date.now)() } }));
  if (!outpoint) return null;
  const confirmations = output?.unspent ? output.confirmations : null;
  return (
    <div
      className="wallet__proof"
      data-state={proof.error ? "unreachable" : output?.unspent === false ? "missing" : "ok"}
    >
      <p className="wallet__proof-title">Zincirdeki kanıt</p>
      <TxId value={outpoint} label="Bilet çıktısı" />
      {node && (
        <>
          {confirmations !== null && <ConfirmationMeter confirmations={confirmations} />}
          <p className="wallet__proof-where">{proofText(output, proof.error, node.name)}</p>
          {proof.error && cachedText(cached, (now ?? Date.now)()) && (
            <p className="wallet__proof-cached">{cachedText(cached, (now ?? Date.now)())}</p>
          )}
          {node.peer && <PeerProof peer={node.peer} outpoint={outpoint} own={output} pollMs={pollMs} />}
          {output?.unspent && <VerifyYourself outpoint={outpoint} output={output} save={save} onChecked={onChecked} />}
        </>
      )}
    </div>
  );
}
