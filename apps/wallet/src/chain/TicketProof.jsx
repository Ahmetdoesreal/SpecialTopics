import { ConfirmationMeter, TxId, createNodeRest, formatNumber, usePolled } from "@campus-tickets/ui";
import { createContext, useContext } from "react";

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
        </>
      )}
    </div>
  );
}
