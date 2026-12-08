import { BlockStrip, Button, Notice, NodeStatus, formatNumber, usePolled } from "@campus-tickets/ui";
import { useMemo, useRef, useState } from "react";
import { BlockDetail } from "./BlockDetail.jsx";
import { ChainForks } from "./ChainForks.jsx";
import { MempoolList } from "./MempoolList.jsx";
import { PeerConsensus } from "./PeerConsensus.jsx";

export const NETWORK_POLL_MS = 5000;

/** `{txid: "Mint · Bahar Şenliği"}` for every event whose mint is on the chain. */
export function mintTags(events = []) {
  const tags = {};
  for (const event of events) {
    if (event.mint_txid) tags[event.mint_txid] = `Mint · ${event.name}`;
  }
  return tags;
}

/**
 * The network the panel sends its transactions to (PANEL-16): the API's node with
 * its network, tip and peers (GET /chain/status), the mempool and the last blocks.
 * With `nodeRest` (the club node's REST interface through the /node proxy) the
 * panel finds, on that node, the block each mint landed in and marks it in the strip.
 */
export function NetworkCard({ api, events, nodeRest = null, pollMs = NETWORK_POLL_MS, nowMs }) {
  const status = usePolled(() => api.getChainStatus(), pollMs, [api]);
  const tags = useMemo(() => mintTags(events), [events]);
  const key = Object.keys(tags).sort().join(",");
  const heights = useRef(new Map());
  // PANEL-18: the block opened from the strip (only with a node to read it from).
  const [opened, setOpened] = useState(null);
  // PANEL-22: the club node's mempool, listed on demand.
  const [poolOpen, setPoolOpen] = useState(false);

  const marked = usePolled(
    async () => {
      if (!nodeRest) return {};
      const marks = {};
      for (const [txid, tag] of Object.entries(tags)) {
        if (!heights.current.has(txid)) {
          try {
            const tx = await nodeRest.transaction(txid);
            if (tx.height !== null) heights.current.set(txid, tx.height);
          } catch {
            // Not on this node yet (or the node is down): no mark this round.
          }
        }
        const height = heights.current.get(txid);
        if (height !== undefined) marks[height] = marks[height] ? `${marks[height]} +` : tag;
      }
      return marks;
    },
    pollMs,
    [nodeRest, key],
  );

  const data = status.data;
  const error = status.error ? "Düğüm yanıt vermiyor" : null;
  return (
    <div className="panel__network">
      <NodeStatus status={data} error={error} title="API düğümü" />
      {data && <PeerConsensus status={data} />}
      {data && <ChainForks status={data} />}
      {data && (
        <BlockStrip
          blocks={data.blocks}
          mempool={data.mempool}
          marks={marked.data ?? {}}
          nowMs={nowMs}
          label={`${data.node} düğümünün son blokları`}
          onSelect={nodeRest ? (b) => setOpened(opened === b.height ? null : b.height) : undefined}
          selected={opened}
        />
      )}
      {nodeRest && data && (
        <div className="panel__mempool-toggle">
          <Button variant="secondary" aria-expanded={poolOpen} onClick={() => setPoolOpen(!poolOpen)}>
            {poolOpen ? "Bekleyen işlemleri gizle" : `Bekleyen işlemler (${formatNumber(data.mempool)})`}
          </Button>
        </div>
      )}
      {nodeRest && poolOpen && <MempoolList nodeRest={nodeRest} tags={tags} pollMs={pollMs} nowMs={nowMs} />}
      {nodeRest && opened !== null && (
        <BlockDetail
          nodeRest={nodeRest}
          height={opened}
          tags={tags}
          nowMs={nowMs}
          onClose={() => setOpened(null)}
        />
      )}
      {status.error && !data && (
        <Notice tone="warning" title="Zincir okunamadı">
          API düğümüne ulaşamadı; birkaç saniye sonra yeniden denenecek
        </Notice>
      )}
    </div>
  );
}
