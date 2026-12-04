import { useMemo } from "react";
import { createWalletApi } from "./api/walletApi.js";
import { WalletNode, defaultNode } from "./chain/TicketProof.jsx";
import { WalletSetup } from "./keys/WalletSetup.jsx";

/**
 * WALLET-16: `node` ({rest, name}) is the wallet's own bitcoind, read for each
 * ticket's proof; by default the /node proxy with the real API, none with a given
 * API (tests). Pass `node={null}` for none.
 */
export function App({ walletOptions, clipboard, api, cameraProps, now, backupRandom, ticketCache, node: givenNode }) {
  const ticketApi = useMemo(() => api ?? createWalletApi(), [api]);
  const node = useMemo(() => (givenNode !== undefined ? givenNode : api ? null : defaultNode()), [givenNode, api]);
  return (
    <WalletNode.Provider value={node}>
      <div className="wallet">
        <header className="wallet__header">
          <h1>Cüzdan</h1>
        </header>
        <main className="wallet__main">
          <WalletSetup
            walletOptions={walletOptions}
            clipboard={clipboard}
            api={ticketApi}
            cameraProps={cameraProps}
            now={now}
            backupRandom={backupRandom}
            ticketCache={ticketCache}
          />
        </main>
      </div>
    </WalletNode.Provider>
  );
}
