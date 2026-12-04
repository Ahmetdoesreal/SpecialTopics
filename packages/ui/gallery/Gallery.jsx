import {
  BlockStrip,
  Button,
  Card,
  ConfirmationMeter,
  NodeStatus,
  TxId,
  CheckboxField,
  Notice,
  QrCode,
  SelectField,
  Table,
  TextAreaField,
  TextField,
  VisuallyHidden,
} from "../src/index.js";

const KEY = "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5";
const noop = () => {};
const TXID = "5180d6ea86475ea4cd740d311640272e764be9a4815af882a79647ed3a0997b3";
const NOW = 1_796_673_000_000;
const BLOCKS = [118, 117, 116, 115, 114].map((height, i) => ({
  height,
  hash: `${String(height).padStart(4, "0")}${"ab".repeat(30)}`,
  time: NOW / 1000 - 40 - i * 600,
  tx_count: height === 116 ? 2 : 1,
}));

/** One gallery section; the visual tests screenshot each by its data-shot name. */
function Shot({ name, title, children }) {
  return (
    <section className="gallery__shot" data-shot={name} aria-labelledby={`shot-${name}`}>
      <h2 id={`shot-${name}`} className="gallery__title">
        {title}
      </h2>
      {children}
    </section>
  );
}

function Fields({ invalid }) {
  const error = invalid ? "Bu alan gerekli." : undefined;
  const suffix = invalid ? " (hatalı)" : "";
  return (
    <>
      <TextField
        label={`Etkinlik adı${suffix}`}
        hint="En az 3 harf."
        error={error}
        required
        defaultValue={invalid ? "" : "Bahar Şenliği 2027"}
      />
      <SelectField
        label={`Durum${suffix}`}
        error={error}
        defaultValue="minted"
        options={[
          { value: "draft", label: "Taslak" },
          { value: "minted", label: "Biletler hazır" },
        ]}
      />
      <TextAreaField
        label={`CSV${suffix}`}
        hint="Bir satıra bir anahtar."
        error={error}
        rows={3}
        defaultValue={invalid ? "" : `${KEY},1\n${KEY.replace("02", "03")}`}
      />
      <CheckboxField label={`Ödemeyi aldım ve kontrol ettim.${suffix}`} hint="Nakit veya havale." error={error} defaultChecked={!invalid} />
    </>
  );
}

export function Gallery() {
  return (
    <main className="gallery">
      <h1>Ortak bileşenler</h1>
      <Shot name="buttons" title="Düğmeler">
        <div className="gallery__row">
          <Button>Mint başlat</Button>
          <Button variant="secondary">Yenile</Button>
          <Button variant="danger">Geçersiz kıl</Button>
          <Button variant="link">Etkinliği aç</Button>
          <Button busy>Atanıyor…</Button>
          <Button disabled>Kapalı</Button>
        </div>
        <Button size="lg" fullWidth>
          Kapıda göster
        </Button>
      </Shot>
      <Shot name="fields" title="Alanlar">
        <Fields />
      </Shot>
      <Shot name="fields-invalid" title="Alanlar, hatalı">
        <Fields invalid />
      </Shot>
      <Shot name="notices" title="Bildirimler">
        <Notice tone="info" title="Atanacak bilet kalmadı">
          Bu etkinliğin bütün biletleri alıcılara atandı.
        </Notice>
        <Notice tone="success" title="Bilet #2 atandı">
          Bilet alıcının cüzdanında görünecek.
        </Notice>
        <Notice tone="warning" title="Bu anahtar bu etkinlikte zaten Bilet #1 sahibi" onDismiss={noop} dismissLabel="Kapat">
          Aynı QR iki kez okutulmuş olabilir.
        </Notice>
        <Notice tone="danger" title="Bilet atanamadı">
          İşlem zincire gönderilemedi; bilet atanmadı.
        </Notice>
      </Shot>
      <Shot name="card" title="Kart">
        <Card title="Bahar Şenliği 2027" headingLevel={3} footer="14 Mayıs 2027 · 300 bilet">
          <p>
            Biletler hazır <VisuallyHidden>(durum)</VisuallyHidden>
          </p>
        </Card>
      </Shot>
      <Shot name="table" title="Tablo">
        <Table caption="Aşama süreleri" numeric>
          <thead>
            <tr>
              <th scope="col">Aşama</th>
              <th scope="col">p50</th>
              <th scope="col">p95</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <th scope="row">QR okuma</th>
              <td>120 ms</td>
              <td>310 ms</td>
            </tr>
            <tr>
              <th scope="row">İmza doğrulama</th>
              <td>8 ms</td>
              <td>14 ms</td>
            </tr>
          </tbody>
        </Table>
      </Shot>
      <Shot name="chain" title="Zincir">
        <div className="gallery__row">
          <NodeStatus status={{ node: "club", network: "regtest", height: 118, peers: 6 }} />
          <NodeStatus status={null} error="Düğüm yanıt vermiyor" />
        </div>
        <BlockStrip blocks={BLOCKS} mempool={3} marks={{ 116: "Mint" }} nowMs={NOW} />
        <div className="gallery__row">
          <ConfirmationMeter confirmations={null} />
          <ConfirmationMeter confirmations={0} />
          <ConfirmationMeter confirmations={3} />
          <ConfirmationMeter confirmations={9} />
        </div>
        <div className="gallery__row">
          <TxId value={TXID} />
          <TxId value={`${TXID}:2`} label="Bilet çıktısı" href={`https://mempool.space/signet/tx/${TXID}`} />
        </div>
      </Shot>
      <Shot name="qr" title="QR">
        <QrCode value={KEY} label="Bilet anahtarı" size={200} />
      </Shot>
    </main>
  );
}
