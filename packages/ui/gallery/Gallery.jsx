import {
  Button,
  Card,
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
        <Notice tone="info" title="Atanacak bilet kalmadı.">
          Bu etkinliğin bütün biletleri alıcılara atandı.
        </Notice>
        <Notice tone="success" title="Bilet #2 atandı.">
          Bilet alıcının cüzdanında görünecek.
        </Notice>
        <Notice tone="warning" title="Bu anahtar bu etkinlikte zaten Bilet #1 sahibi." onDismiss={noop} dismissLabel="Kapat">
          Aynı QR iki kez okutulmuş olabilir.
        </Notice>
        <Notice tone="danger" title="Bilet atanamadı.">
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
      <Shot name="qr" title="QR">
        <QrCode value={KEY} label="Bilet anahtarı" size={200} />
      </Shot>
    </main>
  );
}
