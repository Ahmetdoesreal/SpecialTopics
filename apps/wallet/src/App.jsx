import { useMemo } from "react";
import { createWalletApi } from "./api/walletApi.js";
import { WalletSetup } from "./keys/WalletSetup.jsx";

export function App({ walletOptions, clipboard, api, cameraProps, now, backupRandom, ticketCache }) {
  const ticketApi = useMemo(() => api ?? createWalletApi(), [api]);
  return (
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
  );
}
