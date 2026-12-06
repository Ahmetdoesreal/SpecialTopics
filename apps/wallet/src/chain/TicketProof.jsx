import {
  Button,
  ConfirmationMeter,
  TxId,
  createNodeRest,
  formatNumber,
  proveInclusion,
  usePolled,
} from "@campus-tickets/ui";
import { createContext, useContext, useState } from "react";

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
  };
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
  return { ...(await proveInclusion({ txid, txids: block.txids, root: block.merkleroot })), height: block.height };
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

function MerkleProof({ outpoint, height }) {
  const node = useContext(WalletNode);
  const proof = usePolled(() => merkleProof(node.rest, outpoint, height), 0, [node, outpoint, height]);
  const state = proof.error ? "unreachable" : (proof.data?.state ?? "checking");
  return (
    <div className="wallet__merkle" data-state={state} role="status">
      <p className="wallet__merkle-text">{merkleText(proof.data, proof.error)}</p>
      {proof.data?.state === "included" && (
        <p className="wallet__hint">
          Merkle kökü bu cihazda hesaplandı: <code className="wallet__verify-code">{proof.data.root}</code>
        </p>
      )}
    </div>
  );
}

/**
 * WALLET-17: check the proof yourself. The output's script and value as the node
 * gave them, and the command that asks any other node the same question.
 */
function VerifyYourself({ outpoint, output }) {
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
        <MerkleProof outpoint={outpoint} height={output.height} />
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
export function TicketProof({ outpoint, pollMs = PROOF_POLL_MS }) {
  const node = useContext(WalletNode);
  const proof = usePolled(() => (node ? node.rest.output(outpoint) : Promise.resolve(null)), pollMs, [node, outpoint]);
  if (!outpoint) return null;
  const output = proof.data;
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
          {output?.unspent && <VerifyYourself outpoint={outpoint} output={output} />}
        </>
      )}
    </div>
  );
}
