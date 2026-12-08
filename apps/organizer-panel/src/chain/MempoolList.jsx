import { formatAge, formatNumber, formatSats, usePolled } from "@campus-tickets/ui";
import { TxLink } from "./TxLink.jsx";

/** "2,0 sat/vB": a fee rate with one decimal, as wallets and explorers show it. */
export function formatFeeRate(rate) {
  return `${rate.toLocaleString("tr-TR", { minimumFractionDigits: 1, maximumFractionDigits: 1 })} sat/vB`;
}

/**
 * PANEL-22: the transactions waiting in the club node's mempool, read from its
 * REST interface, highest fee rate first: the order a miner fills the next
 * block in. Mints from the panel are tagged with their event, so an organizer
 * sees a mint that is still waiting and what it pays to get in.
 */
export function MempoolList({ nodeRest, tags = {}, pollMs, nowMs }) {
  const pool = usePolled(() => nodeRest.mempool(), pollMs, [nodeRest]);
  const txs = pool.data;
  return (
    <section className="panel__mempool" aria-label="Bekleyen işlemler">
      <h3 className="panel__mempool-title">Bekleyen işlemler</h3>
      {pool.error && !txs && <p className="panel__mempool-note">Mempool kulüp düğümünden okunamadı</p>}
      {!pool.error && !txs && <p className="panel__mempool-note">Mempool okunuyor…</p>}
      {txs && txs.length === 0 && <p className="panel__mempool-note">Mempool boş: her işlem bir blokta</p>}
      {txs && txs.length > 0 && (
        <>
          <p className="panel__mempool-note">
            {formatNumber(txs.length)} işlem blok bekliyor · sıradaki blok önce yüksek ücretlileri alır
          </p>
          <ol className="panel__mempool-list">
            {txs.map((tx) => (
              <li key={tx.txid} className="panel__mempool-tx" data-tagged={tags[tx.txid] ? "true" : undefined}>
                <TxLink txid={tx.txid} label={tags[tx.txid] ?? "İşlem"} />
                <span className="panel__mempool-fee">{formatFeeRate(tx.feeRate)}</span>
                <span className="panel__mempool-meta">
                  {formatSats(tx.feeSats)} ücret · {formatNumber(tx.vsize)} vB · {formatAge(tx.time, nowMs ?? Date.now())}{" "}
                  önce
                  {tx.depends.length > 0 && ` · ${formatNumber(tx.depends.length)} bekleyen işleme bağlı`}
                </span>
              </li>
            ))}
          </ol>
        </>
      )}
    </section>
  );
}
