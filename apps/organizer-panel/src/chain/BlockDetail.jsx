import { Button, formatAge, formatNumber, merkleRoot, usePolled } from "@campus-tickets/ui";
import { TxLink } from "./TxLink.jsx";

/**
 * PANEL-18: one block as the club node has it, read from its REST interface:
 * its hash, the block before it, every transaction in it (mints tagged) and its
 * Merkle root recomputed in the panel from those transactions, so the list on
 * screen is the one the header commits to.
 */
export async function readBlock(nodeRest, height) {
  const block = await nodeRest.block(height);
  const computed = block.txids.length ? await merkleRoot(block.txids) : null;
  return { ...block, rootMatches: computed === block.merkleroot };
}

/** The tag of each transaction of a block: the coinbase, a mint, or nothing. */
export function txTag(txid, index, tags) {
  if (tags[txid]) return tags[txid];
  return index === 0 ? "Coinbase · blok ödülü" : null;
}

export function BlockDetail({ nodeRest, height, tags = {}, nowMs, onClose }) {
  const read = usePolled(() => readBlock(nodeRest, height), 0, [nodeRest, height]);
  // Another block may still be on screen while this one loads.
  const block = read.data?.height === height ? read.data : undefined;
  const title = `Blok ${formatNumber(height)}`;
  return (
    <section className="panel__block" aria-label={title}>
      <div className="panel__block-head">
        <h3 className="panel__block-title">{title}</h3>
        <Button variant="secondary" onClick={onClose}>
          Kapat
        </Button>
      </div>
      {read.error && !block && <p className="panel__block-note">Blok kulüp düğümünden okunamadı</p>}
      {!read.error && !block && <p className="panel__block-note">Blok okunuyor…</p>}
      {block && (
        <>
          <dl className="panel__block-facts">
            <dt>Hash</dt>
            <dd>
              <code>{block.hash}</code>
            </dd>
            {block.previous && (
              <>
                <dt>Önceki</dt>
                <dd>
                  <code>{block.previous}</code>
                </dd>
              </>
            )}
            <dt>Zaman</dt>
            <dd>{formatAge(block.time, nowMs ?? Date.now())} önce</dd>
            <dt>Merkle kökü</dt>
            <dd>
              <code>{block.merkleroot}</code>
            </dd>
          </dl>
          <p className="panel__block-root" data-state={block.rootMatches ? "match" : "mismatch"} role="status">
            {block.rootMatches
              ? `Kök panelde ${formatNumber(block.txids.length)} işlemden yeniden hesaplandı, başlıkla aynı`
              : "İşlemler başlıktaki Merkle köküne uymuyor"}
          </p>
          <ol className="panel__block-txs" aria-label={`${title} işlemleri`}>
            {block.txids.map((txid, index) => {
              const tag = txTag(txid, index, tags);
              return (
                <li key={txid} data-tagged={tags[txid] ? "true" : undefined}>
                  <TxLink txid={txid} label={tag ?? `İşlem ${index + 1}`} />
                </li>
              );
            })}
          </ol>
        </>
      )}
    </section>
  );
}
