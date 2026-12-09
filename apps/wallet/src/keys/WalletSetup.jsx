import { Button, Card, Notice, QrCode } from "@campus-tickets/ui";
import { useState } from "react";
import { GateCheckIn } from "../gate/GateCheckIn.jsx";
import { TicketList } from "../tickets/TicketList.jsx";
import { ReceiveTransfer } from "../transfers/ReceiveTransfer.jsx";
import { TransferForm } from "../transfers/TransferForm.jsx";
import { BackupFlow } from "./BackupFlow.jsx";
import { PinSetup, ProtectCard, UnlockScreen } from "./PinForms.jsx";
import { RestoreForm } from "./RestoreForm.jsx";
import { useWallet } from "./useWallet.js";

/** Signet-only reminder; the words are PIN-sealed on this device (WALLET-03). */
export function UnencryptedWarning() {
  return (
    <Notice tone="warning" title="Deneme cüzdanı: yalnızca signet">
      Kurtarma kelimeleri bu tarayıcıda PIN&apos;inizle şifrelenerek saklanır. Yine de gerçek bitcoin
      tutan kelimeleri asla buraya girmeyin.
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

function BackupReminder({ backedUpAt, onBackup }) {
  if (backedUpAt) {
    return (
      <Card title="Yedek">
        <p className="wallet__hint">Kurtarma kelimeleriniz yedeklendi.</p>
        <Button variant="secondary" fullWidth onClick={onBackup}>
          Kelimeleri yeniden göster
        </Button>
      </Card>
    );
  }
  return (
    <Notice tone="warning" title="Kurtarma kelimelerinizi yedekleyin.">
      <p className="wallet__hint">
        Telefon kaybolur ya da tarayıcı verisi silinirse biletlerinize yalnızca bu kelimelerle
        ulaşabilirsiniz.
      </p>
      <Button onClick={onBackup}>Şimdi yedekle</Button>
    </Notice>
  );
}

/**
 * First-run wallet creation or restore from words; once a wallet exists, its
 * tickets (with `api`), holder key and the backup reminder (WALLET-02).
 * `backupRandom` replaces crypto.getRandomValues for the word check (tests).
 */
export function WalletSetup({
  walletOptions,
  api,
  clipboard = globalThis.navigator?.clipboard,
  cameraProps,
  now,
  backupRandom,
  ticketCache = null,
  incomingStorage,
}) {
  const wallet = useWallet(walletOptions);
  const [received, setReceived] = useState(0);
  const [checkingIn, setCheckingIn] = useState(null);
  const [transferring, setTransferring] = useState(null);
  const [backingUp, setBackingUp] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [choosingPin, setChoosingPin] = useState(false);

  if (wallet.status === "loading") {
    return <p className="wallet__hint" role="status">Cüzdan yükleniyor…</p>;
  }

  if (wallet.status === "locked") {
    // Forgetting the wallet also forgets its saved ticket lists (WALLET-06).
    const forget = async () => {
      await wallet.forget();
      ticketCache?.clearAll();
    };
    return <UnlockScreen unlock={wallet.unlock} forget={forget} />;
  }

  if (wallet.status === "ready" && backingUp) {
    return (
      <BackupFlow
        reveal={wallet.revealPhrase}
        onConfirmed={wallet.markBackedUp}
        onClose={() => setBackingUp(false)}
        quiz={!wallet.wallet.backedUpAt}
        random={backupRandom}
      />
    );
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
        signTransfer={wallet.signTransfer}
        onClose={() => setTransferring(null)}
        cameraProps={cameraProps}
      />
    );
  }

  if (wallet.status === "ready") {
    return (
      <>
        {!wallet.wallet.encrypted && <ProtectCard protect={wallet.protect} />}
        {!wallet.wallet.backedUpAt && (
          <BackupReminder backedUpAt={null} onBackup={() => setBackingUp(true)} />
        )}
        {api && (
          <TicketList
            api={api}
            publicKey={wallet.wallet.publicKey}
            onCheckIn={setCheckingIn}
            onTransfer={setTransferring}
            signSouvenir={wallet.signSouvenir}
            now={now}
            cache={ticketCache}
            refreshSignal={received}
          />
        )}
        {api && (
          <ReceiveTransfer
            api={api}
            publicKey={wallet.wallet.publicKey}
            storage={incomingStorage}
            onReceived={() => setReceived((n) => n + 1)}
            cameraProps={cameraProps}
          />
        )}
        <PublicKey publicKey={wallet.wallet.publicKey} clipboard={clipboard} />
        {wallet.wallet.backedUpAt && (
          <BackupReminder backedUpAt={wallet.wallet.backedUpAt} onBackup={() => setBackingUp(true)} />
        )}
        {wallet.wallet.encrypted && (
          <Button variant="secondary" fullWidth onClick={wallet.lock}>
            Kilitle
          </Button>
        )}
        <UnencryptedWarning />
      </>
    );
  }

  if ((restoring && wallet.status !== "error") || wallet.status === "restoring") {
    return (
      <RestoreForm
        restore={wallet.restore}
        busy={wallet.status === "restoring"}
        onCancel={() => setRestoring(false)}
      />
    );
  }

  if ((choosingPin && wallet.status !== "error") || wallet.status === "creating") {
    return (
      <PinSetup
        onSubmit={wallet.create}
        busy={wallet.status === "creating"}
        onCancel={() => setChoosingPin(false)}
      />
    );
  }

  return (
    <Card title="Cüzdan oluştur">
      <UnencryptedWarning />
      <p className="wallet__hint">
        Bu cihazda yeni bir bilet anahtarı oluşturulur; ardından kurtarma kelimelerini kâğıda
        yazarak yedeklersiniz. Daha önce cüzdan kurduysanız kelimelerinizle geri yükleyin.
      </p>
      {wallet.status === "error" && (
        <Notice tone="danger" title="Cüzdan kullanılamıyor.">
          Bu tarayıcı cüzdan verisini saklayamadı. Gizli pencere kullanıyorsanız normal pencerede
          açın; sorun sürerse sayfayı yenileyin.
        </Notice>
      )}
      <div className="wallet__stack">
        <Button
          size="lg"
          fullWidth
          onClick={() => setChoosingPin(true)}
          disabled={wallet.status === "error"}
        >
          Cüzdan oluştur
        </Button>
        <Button
          variant="secondary"
          fullWidth
          onClick={() => setRestoring(true)}
          disabled={wallet.status === "error"}
        >
          Kelimelerle geri yükle
        </Button>
      </div>
    </Card>
  );
}
