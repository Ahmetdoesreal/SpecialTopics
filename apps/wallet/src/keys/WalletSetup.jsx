import { Button, Card, Notice, QrCode } from "@campus-tickets/ui";
import { useState } from "react";
import { GateCheckIn } from "../gate/GateCheckIn.jsx";
import { TicketList } from "../tickets/TicketList.jsx";
import { TransferForm } from "../transfers/TransferForm.jsx";
import { useWallet } from "./useWallet.js";

export function UnencryptedWarning() {
  return (
    <Notice tone="warning" title="Deneme cüzdanı: yalnızca signet">
      Kurtarma kelimeleri bu tarayıcıda şifrelenmeden saklanır. Bu cihaza erişen biri onları
      okuyabilir. Gerçek bitcoin tutan kelimeleri asla buraya girmeyin.
    </Notice>
  );
}

function PublicKey({ publicKey, clipboard }) {
  const [copied, setCopied] = useState(null);

  async function copy() {
    try {
      await clipboard.writeText(publicKey);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  return (
    <Card title="Bilet anahtarınız">
      <p className="wallet__hint">
        Bilet alırken organizatöre bu QR&apos;ı okutun. Biletiniz bu anahtara bağlanır.
      </p>
      <div className="wallet__qr">
        <QrCode value={publicKey} label="Bilet anahtarı QR kodu" size={224} />
      </div>
      <code className="wallet__key">{publicKey}</code>
      {clipboard && (
        <Button variant="secondary" fullWidth onClick={copy}>
          Anahtarı kopyala
        </Button>
      )}
      <p className="wallet__sr-only" aria-live="polite">
        {copied === true ? "Anahtar kopyalandı." : copied === false ? "Kopyalanamadı." : ""}
      </p>
    </Card>
  );
}

/** First-run wallet creation; once a wallet exists, its tickets (with `api`) and holder key. */
export function WalletSetup({
  walletOptions,
  api,
  clipboard = globalThis.navigator?.clipboard,
  cameraProps,
  now,
}) {
  const wallet = useWallet(walletOptions);
  const [checkingIn, setCheckingIn] = useState(null);
  const [transferring, setTransferring] = useState(null);

  if (wallet.status === "loading") {
    return <p className="wallet__hint" role="status">Cüzdan yükleniyor…</p>;
  }

  if (wallet.status === "ready" && checkingIn) {
    return (
      <GateCheckIn
        ticket={checkingIn}
        sign={wallet.sign}
        onClose={() => setCheckingIn(null)}
        cameraProps={cameraProps}
        now={now}
      />
    );
  }

  if (wallet.status === "ready" && transferring && api) {
    return (
      <TransferForm
        ticket={transferring}
        api={api}
        onClose={() => setTransferring(null)}
        cameraProps={cameraProps}
      />
    );
  }

  if (wallet.status === "ready") {
    return (
      <>
        {api && (
          <TicketList
            api={api}
            publicKey={wallet.wallet.publicKey}
            onCheckIn={setCheckingIn}
            onTransfer={setTransferring}
            now={now}
          />
        )}
        <PublicKey publicKey={wallet.wallet.publicKey} clipboard={clipboard} />
        <UnencryptedWarning />
      </>
    );
  }

  return (
    <Card title="Cüzdan oluştur">
      <UnencryptedWarning />
      <p className="wallet__hint">
        Bu cihazda yeni bir bilet anahtarı oluşturulur. Kurtarma kelimelerini yedekleme ekranı
        yakında eklenecek.
      </p>
      {wallet.status === "error" && (
        <Notice tone="danger" title="Cüzdan kullanılamıyor.">
          Bu tarayıcı cüzdan verisini saklayamadı. Gizli pencere kullanıyorsanız normal pencerede
          açın; sorun sürerse sayfayı yenileyin.
        </Notice>
      )}
      <Button
        size="lg"
        fullWidth
        onClick={wallet.create}
        disabled={wallet.status === "creating" || wallet.status === "error"}
      >
        {wallet.status === "creating" ? "Oluşturuluyor…" : "Cüzdan oluştur"}
      </Button>
    </Card>
  );
}
