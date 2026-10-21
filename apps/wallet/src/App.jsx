import { WalletSetup } from "./keys/WalletSetup.jsx";

export function App({ walletOptions, clipboard }) {
  return (
    <div className="wallet">
      <header className="wallet__header">
        <h1>Cüzdan</h1>
      </header>
      <main className="wallet__main">
        <WalletSetup walletOptions={walletOptions} clipboard={clipboard} />
      </main>
    </div>
  );
}
