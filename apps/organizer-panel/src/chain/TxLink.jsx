import { TxId } from "@campus-tickets/ui";
import { explorerBase, explorerTxUrl } from "./explorer.js";

/**
 * A transaction id, shortened in the middle, with a copy button and, on signet,
 * a link to the explorer (PANEL-05, PANEL-16). Without an explorer (regtest) the
 * id is plain text; the full id is always in the title and the accessible name.
 */
export function TxLink({ txid, base = explorerBase(), label = "İşlem" }) {
  const url = explorerTxUrl(txid, base);
  return (
    <span className="panel__tx">
      <span className="panel__tx-label">{label}</span>
      <TxId value={txid} href={url ?? undefined} label={label} />
    </span>
  );
}
