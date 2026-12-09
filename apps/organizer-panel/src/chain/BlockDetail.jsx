import { Button, formatAge, formatNumber, headerHash, meetsTarget, merkleLevels, usePolled } from "@campus-tickets/ui";
import { useState } from "react";
import { MerkleTree } from "./MerkleTree.jsx";
import { TxLink } from "./TxLink.jsx";

/**
 * PANEL-18: one block as the club node has it, read from its REST interface:
 * its hash, the block before it, every transaction in it (mints tagged) and its
 * Merkle root recomputed in the panel from those transactions, so the list on
 * screen is the one the header commits to.
 */
export async function readBlock(nodeRest, height) {
  const block = await nodeRest.block(height);
  // PANEL-23: all levels, for the tree drawing; the last one is the root.
  const levels = block.txids.length ? await merkleLevels(block.txids) : null;
  const computed = levels ? levels.at(-1)[0] : null;
  return { ...block, levels, rootMatches: computed === block.merkleroot, work: await headerWork(block) };
}

/**
 * PANEL-19: the block's header re-hashed in the panel. `valid` when its fields
 * hash to the block hash and that hash meets the target its bits encode,
 * `bad-hash` or `bad-work` when not, null when the node gave no header fields.
 */
export async function headerWork(block) {
  if (block.version === undefined || block.bits === undefined || block.nonce === undefined) return null;
  try {
    if ((await headerHash(block)) !== String(block.hash).toLowerCase()) return "bad-hash";
  } catch {
    return "bad-hash";
  }
  return meetsTarget(block.hash, block.bits) ? "valid" : "bad-work";
}

export function workText(work, block) {
  if (work === "valid") {
    return `Başlık panelde hashlendi: hash, ${block.bits} hedefinin altında · nonce ${formatNumber(block.nonce)}`;
  }
  if (work === "bad-hash") return "Başlık alanları bildirilen hash'e uymuyor";
  return "Hash hedefin üstünde: iş kanıtı yok";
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
  // PANEL-23: whose Merkle path is drawn: a chosen transaction, else the block's first mint.
  const [chosen, setChosen] = useState(null);
  const firstTagged = block ? block.txids.findIndex((txid) => tags[txid]) : -1;
  const pathIndex = chosen?.height === height ? chosen.index : firstTagged >= 0 ? firstTagged : 0;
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
            {block.bits !== undefined && (
              <>
                <dt>Hedef (bits)</dt>
                <dd>
                  <code>{block.bits}</code> · nonce {formatNumber(block.nonce)}
                </dd>
              </>
            )}
          </dl>
          <div className="panel__block-checks" role="status">
            <p className="panel__block-root" data-state={block.rootMatches ? "match" : "mismatch"}>
              {block.rootMatches
                ? `Kök panelde ${formatNumber(block.txids.length)} işlemden yeniden hesaplandı, başlıkla aynı`
                : "İşlemler başlıktaki Merkle köküne uymuyor"}
            </p>
            {block.work && (
              <p className="panel__block-root panel__block-work" data-state={block.work === "valid" ? "match" : "mismatch"}>
                {workText(block.work, block)}
              </p>
            )}
          </div>
          <ol className="panel__block-txs" aria-label={`${title} işlemleri`}>
            {block.txids.map((txid, index) => {
              const tag = txTag(txid, index, tags);
              return (
                <li key={txid} data-tagged={tags[txid] ? "true" : undefined}>
                  <TxLink txid={txid} label={tag ?? `İşlem ${index + 1}`} />
                  {block.levels && block.txids.length > 1 && (
                    <Button
                      variant="secondary"
                      className="panel__block-path"
                      aria-pressed={pathIndex === index}
                      onClick={() => setChosen({ height, index })}
                    >
                      Merkle yolu
                    </Button>
                  )}
                </li>
              );
            })}
          </ol>
          {block.levels && block.rootMatches && (
            <MerkleTree levels={block.levels} index={pathIndex} label={`${title} Merkle ağacı`} />
          )}
        </>
      )}
    </section>
  );
}
