import { Button, ConfirmationMeter, TxId, createNodeRest, formatNumber, usePolled } from "@campus-tickets/ui";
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
 * WALLET-17: check the proof yourself. The output's script and value as the node
 * gave them, and the command that asks any other node the same question.
 */
function VerifyYourself({ outpoint, output }) {
  const [copied, setCopied] = useState(false);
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
    <details className="wallet__verify">
      <summary>Kendin doğrula</summary>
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
