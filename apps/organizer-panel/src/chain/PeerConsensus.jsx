/**
 * PANEL-17: does the network agree on the tip? The API's node and each of its
 * peers, with the last block that peer has synced with it (GET /chain/status
 * `peer_tips`). A localnet node is named by its role (gate-north); two links to the
 * same node (one in, one out) count once.
 */
export function consensus(status) {
  if (!status) return { nodes: [], agreeing: 0 };
  const byName = new Map();
  for (const peer of status.peer_tips ?? []) {
    const seen = byName.get(peer.name);
    if (!seen || peer.height > seen.height) byName.set(peer.name, peer);
  }
  const peers = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  const nodes = [
    { name: status.node, height: status.height, self: true, lag: 0 },
    ...peers.map((peer) => ({
      name: peer.name,
      height: peer.height,
      ping: peer.ping_ms,
      self: false,
      lag: peer.height < 0 ? null : Math.max(0, status.height - peer.height),
    })),
  ];
  return { nodes, agreeing: nodes.filter((node) => node.lag === 0).length };
}

function stateOf(node) {
  if (node.lag === null) return { key: "syncing", text: "eşitleniyor" };
  if (node.lag === 0) return { key: "agree", text: "aynı uçta" };
  return { key: "behind", text: `${node.lag} blok geride` };
}

export function PeerConsensus({ status }) {
  const { nodes, agreeing } = consensus(status);
  if (nodes.length < 2) return null;
  return (
    <section className="panel__consensus" aria-label="Ağ uzlaşısı">
      <p className="panel__consensus-summary">
        <strong>
          {agreeing}/{nodes.length}
        </strong>{" "}
        düğüm aynı blokta · {status.height}
      </p>
      <ul className="panel__consensus-list">
        {nodes.map((node) => {
          const state = stateOf(node);
          return (
            <li key={node.name} className="panel__peer" data-state={state.key}>
              <span className="panel__peer-dot" aria-hidden="true" />
              <code className="panel__peer-name">{node.name}</code>
              {node.self && <span className="panel__peer-self">API düğümü</span>}
              <span className="panel__peer-height">{node.height < 0 ? "—" : `blok ${node.height}`}</span>
              <span className="panel__peer-state">{state.text}</span>
              {node.ping != null && <span className="panel__peer-ping">{node.ping} ms</span>}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
