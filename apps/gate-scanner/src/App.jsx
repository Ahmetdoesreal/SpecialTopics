import { NodeStatus, Notice, createNodeRest, usePolled } from "@campus-tickets/ui";
import { useMemo, useRef, useState } from "react";
import { createGateApi } from "./api/gateApi.js";
import { loadToken, saveToken } from "./auth/gateToken.js";
import { compareChains, splitText } from "./chain/chainSplit.js";
import { nodeHealth } from "./chain/nodeHealth.js";
import { CheckIn } from "./checkin/CheckIn.jsx";

export const NODE_POLL_MS = 10_000;

/** The gate's own node (GATE-15): VITE_NODE_REST, by default the /node proxy. */
export function defaultNode(env = import.meta.env ?? {}) {
  return {
    rest: createNodeRest({ baseUrl: env.VITE_NODE_REST || "/node/rest" }),
    name: env.VITE_NODE_NAME || "kapı düğümü",
  };
}

/**
 * GATE-17: the second node a ticket is also checked on (VITE_PEER_REST, by default
 * the /peer proxy to gate-south). VITE_PEER_REST=off for none.
 */
export function defaultPeer(env = import.meta.env ?? {}) {
  if (env.VITE_PEER_REST === "off") return null;
  return {
    rest: createNodeRest({ baseUrl: env.VITE_PEER_REST || "/peer/rest" }),
    name: env.VITE_PEER_NAME || "ikinci düğüm",
  };
}

/**
 * GATE-19: whether the gate's two nodes follow the same chain. A split is a
 * warning: until the network settles, the two nodes can answer differently
 * about the same ticket.
 */
function NodeAgreement({ node, peer }) {
  const result = usePolled(() => compareChains(node, peer), NODE_POLL_MS, [node, peer]);
  if (!result.data || result.data.state === "unknown") return null;
  const text = splitText(result.data, node.name, peer.name);
  if (result.data.state === "split") {
    return (
      <Notice tone="warning" title="Düğümler farklı zincirlerde" className="gate__node-split">
        {text}
      </Notice>
    );
  }
  return (
    <p className="gate__node-agree" data-state={result.data.state}>
      {text}
    </p>
  );
}

/** Which node this gate checks tickets on, and its tip (GATE-15). */
function GateNode({ node, now, title = "Kapı düğümü" }) {
  const info = usePolled(() => node.rest.chainInfo(), NODE_POLL_MS, [node]);
  const status = info.data ? { node: node.name, network: info.data.network, height: info.data.height } : null;
  // GATE-16: a node behind the network would call a spent ticket unspent; say so.
  const health = nodeHealth(info.data, (now ?? Date.now)());
  return (
    <>
      <NodeStatus
        status={status ?? (info.error ? { node: node.name } : null)}
        error={info.error ? "Düğüm yanıt vermiyor" : null}
        title={title}
      />
      {health && health.state !== "ok" && (
        <Notice tone="warning" title={health.title} className="gate__node-health">
          {health.text}
        </Notice>
      )}
    </>
  );
}

/**
 * The gate talks to services/api with this device's gate token (GATE-05).
 * Passing `api` (tests) skips the token: whatever the given client does is used.
 * GATE-15: `node` ({rest, name}) is the gate's own bitcoind; by default the /node
 * proxy with the real API and none with a given API. Pass `node={null}` for none.
 * GATE-17: `peer` ({rest, name}) is the second node, under the same rules.
 */
export function App({
  api: givenApi,
  fetch,
  storage,
  mediaDevices,
  secureContext,
  scannerProps,
  now,
  offlineStore,
  feedbackFactory,
  holdMs,
  syncOptions,
  node: givenNode,
  peer: givenPeer,
}) {
  const node = useMemo(
    () => (givenNode !== undefined ? givenNode : givenApi ? null : defaultNode()),
    [givenNode, givenApi],
  );
  // GATE-17: a second node only alongside the gate's own.
  const peer = useMemo(
    () => (!node ? null : givenPeer !== undefined ? givenPeer : givenApi ? null : defaultPeer()),
    [node, givenPeer, givenApi],
  );
  const [token, setToken] = useState(() => loadToken(storage));
  const [authProblem, setAuthProblem] = useState(null);
  const tokenRef = useRef(token);
  tokenRef.current = token;

  const api = useMemo(
    () =>
      givenApi ??
      createGateApi({
        fetch,
        getToken: () => tokenRef.current,
        onUnauthorized: (error) => setAuthProblem(error.status),
      }),
    [givenApi, fetch],
  );

  function changeToken(next) {
    saveToken(next, storage);
    tokenRef.current = next;
    setToken(next);
    setAuthProblem(null);
  }

  return (
    <div className="gate">
      <header className="gate__header">
        <h1>Kapı tarayıcı</h1>
        {node && <GateNode node={node} now={now} />}
        {peer && <GateNode node={peer} now={now} title="İkinci düğüm" />}
        {node && peer && <NodeAgreement node={node} peer={peer} />}
      </header>
      <main className="gate__main">
        <CheckIn
          api={api}
          storage={storage}
          now={now}
          offlineStore={offlineStore}
          feedbackFactory={feedbackFactory}
          holdMs={holdMs}
          syncOptions={syncOptions}
          token={token}
          requireToken={!givenApi}
          onTokenChange={changeToken}
          authProblem={authProblem}
          cameraProps={{ mediaDevices, secureContext, scannerProps }}
          nodeRest={node?.rest ?? null}
          nodeName={node?.name}
          peerNode={peer}
        />
      </main>
    </div>
  );
}
