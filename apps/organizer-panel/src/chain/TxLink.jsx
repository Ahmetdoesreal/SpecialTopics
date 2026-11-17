import { explorerBase, explorerTxUrl, shortTxid } from "./explorer.js";

/**
 * A transaction id with a link to the signet explorer. Without an explorer
 * (regtest) only the id is shown; the full id is always in the title and the
 * link's accessible name.
 */
export function TxLink({ txid, base = explorerBase(), label = "İşlem" }) {
  const url = explorerTxUrl(txid, base);
  return (
    <span className="panel__tx">
      {label}: <code className="panel__txid" title={txid}>{shortTxid(txid)}</code>
      {url && (
        <>
          {" "}
          <a href={url} target="_blank" rel="noopener noreferrer" aria-label={`${label} ${txid} explorer'da`}>
            {"Explorer'da aç ↗"}
          </a>
        </>
      )}
    </span>
  );
}
