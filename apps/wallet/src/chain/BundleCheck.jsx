import {
  Button,
  Card,
  Notice,
  PROOF_QR_PREFIX,
  QrScanner,
  decodeProofQr,
  formatNumber,
  parseBundle,
  verifyBundle,
} from "@campus-tickets/ui";
import { useContext, useEffect, useId, useState } from "react";
import { CAMERA_TEXT, useCameraStream } from "../gate/useCameraStream.js";
import { WalletNode } from "./TicketProof.jsx";

/**
 * WALLET-22: a buyer checks the seller's ticket proof before paying. The file
 * (WALLET-21 "Kanıtı indir") shows the ticket's transaction was in a block
 * under N blocks of work; the buyer's own node adds what a file cannot: that
 * the output is still unspent now, so the seller has not already passed the
 * ticket on.
 */
export async function checkSellerProof(text, node) {
  let bundle;
  try {
    // WALLET-24: the same proof read from the seller's screen as a QR code.
    bundle = String(text).trim().startsWith(PROOF_QR_PREFIX) ? await decodeProofQr(String(text).trim()) : parseBundle(text);
  } catch {
    return { state: "not-a-proof" };
  }
  const proof = await verifyBundle(bundle);
  if (proof.state !== "valid" || !node) return { ...proof, outpoint: bundle.outpoint, now: null };
  let now;
  try {
    const output = await node.rest.output(bundle.outpoint);
    now = !output.unspent
      ? { state: "spent" }
      : output.height === proof.height
        ? { state: "unspent", confirmations: output.confirmations }
        : { state: "elsewhere", height: output.height };
  } catch {
    now = { state: "unreachable" };
  }
  return { ...proof, outpoint: bundle.outpoint, now };
}

/** The verdict line: what the file shows, then what the buyer's node says now. */
export function sellerProofText(result, nodeName = null) {
  if (result.state === "not-a-proof") return "Bu bir bilet kanıtı dosyası değil";
  if (result.state === "bad-merkle") return "Kanıt tutmuyor: işlem bu blokta değil";
  if (result.state === "bad-block") return "Kanıt tutmuyor: blok başlığı ya da iş kanıtı bozuk";
  if (result.state === "bad-chain") return `Kanıt tutmuyor: üstteki blok ${formatNumber(result.failedAt)} zincire uymuyor`;
  if (result.state !== "valid") return "Kanıt dosyası eksik ya da bozuk";
  const file = `Kanıt: işlem blok ${formatNumber(result.height)} içinde, ${formatNumber(result.confirmations)} blok iş kanıtıyla`;
  const now = result.now;
  if (!now) return file;
  const node = nodeName ? `Cüzdanın düğümü (${nodeName})` : "Cüzdanın düğümü";
  if (now.state === "unspent") return `${file}. ${node}: bilet hâlâ bu çıktıda, harcanmamış`;
  if (now.state === "spent") return `${file}. ${node}: çıktı harcanmış, bilet başkasına geçmiş olabilir`;
  if (now.state === "elsewhere") return `${file}. ${node}: çıktı başka bir blokta, kanıt eski bir dalda`;
  return `${file}. ${node} yanıt vermedi; çıktının harcanmadığı denetlenemedi`;
}

/** Can the buyer go ahead on this proof? Only a valid file whose output is unspent now. */
export function sellerProofOk(result) {
  return result.state === "valid" && result.now?.state === "unspent";
}

function ProofScanner({ cameraProps, onText, onClose }) {
  const { mediaDevices, secureContext, scannerProps } = cameraProps;
  const camera = useCameraStream({ mediaDevices, secureContext });
  const { start } = camera;
  useEffect(() => {
    start();
  }, [start]);
  return (
    <div className="wallet__scan">
      {camera.status === "active" && (
        <QrScanner
          stream={camera.stream}
          onDecode={(text) => {
            camera.stop();
            onText(text);
          }}
          label="Bilet kanıtı QR tarayıcı"
          className="wallet__scanner"
          {...scannerProps}
        />
      )}
      {camera.status === "error" && (
        <Notice tone="warning" title="Kamera kullanılamıyor.">
          {CAMERA_TEXT[camera.error]} Satıcıdan kanıt dosyasını isteyebilirsiniz.
        </Notice>
      )}
      <Button
        variant="secondary"
        onClick={() => {
          camera.stop();
          onClose();
        }}
      >
        Taramayı kapat
      </Button>
    </div>
  );
}

export function BundleCheck({ cameraProps = {} }) {
  const node = useContext(WalletNode);
  const id = useId();
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState(false);
  const [scanning, setScanning] = useState(false);

  async function check(text) {
    setBusy(true);
    try {
      setResult(await checkSellerProof(text, node));
    } finally {
      setBusy(false);
    }
  }

  async function onFile(event) {
    const file = event.target.files?.[0];
    if (file) await check(await file.text());
  }

  return (
    <Card title="Satıcının kanıtı" className="wallet__seller-proof">
      <p className="wallet__hint">
        Ödemeden önce satıcıdan biletin kanıtını isteyin: dosya olarak ya da ekranındaki QR kodu. Cüzdan kanıtı bu
        cihazda doğrular ve biletin hâlâ harcanmamış olduğunu kendi düğümüne sorar.
      </p>
      <label className="wallet__seller-proof-label" htmlFor={id}>
        Kanıt dosyası (.json)
      </label>
      <input id={id} type="file" accept="application/json,.json" onChange={onFile} />
      {scanning ? (
        <ProofScanner
          cameraProps={cameraProps}
          onText={(text) => {
            setScanning(false);
            check(text);
          }}
          onClose={() => setScanning(false)}
        />
      ) : (
        <Button variant="secondary" onClick={() => setScanning(true)}>
          Kanıt QR&apos;ını okut
        </Button>
      )}
      {busy && <p className="wallet__hint">Denetleniyor…</p>}
      {!busy && result && (
        <p
          className="wallet__seller-proof-result"
          data-state={sellerProofOk(result) ? "ok" : "warning"}
          role={sellerProofOk(result) ? "status" : "alert"}
        >
          {sellerProofText(result, node?.name)}
        </p>
      )}
    </Card>
  );
}
