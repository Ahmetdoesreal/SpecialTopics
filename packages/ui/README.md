# packages/ui

Dört uygulamanın (organizatör paneli, kapı tarayıcı, cüzdan, raporlar) ortak
React bileşenleri ve karanlık tema. Uygulamalar React 19 + Vite kullanır.

```jsx
import "@campus-tickets/ui/theme.css";
import "@campus-tickets/ui/components.css";
import { Button, Card } from "@campus-tickets/ui";

<Card title="Spring Fest 2027">
  <Button onClick={mint}>Mint</Button>
</Card>
```

Testler `tests/model/` altındadır (MODEL modülü).

## Bileşenler

| Bileşen | Ne için |
| --- | --- |
| `Button` | `primary`, `secondary`, `danger`, `link` (bağlantı gibi görünen düğme); `busy` → `aria-busy` + devre dışı, `size="lg"`, `fullWidth` |
| `Card` | Başlığıyla adlandırılmış bölge (`aria-labelledby`) |
| `TextField`, `SelectField`, `TextAreaField` | Etiket, ipucu ve hata `aria-describedby`/`aria-invalid` ile bağlı |
| `CheckboxField` | Etiketin tamamı 44 px dokunma alanı, 24 px kutu, ipucu/hata kutuya bağlı |
| `Notice` | `info`/`success` → `role="status"`, `warning`/`danger` → `role="alert"` |
| `Table` | Telefonda satırları etiketli kartlara çevirir (`stack`, `data-label`), açık ARIA tablo rolleri; `numeric`, `caption`/`captionHidden` |
| `VisuallyHidden` | Yalnızca ekran okuyucu için metin |
| `QrCode`, `QrScanner` | QR gösterme ve kamera ile okuma |

## Erişilebilirlik ve dört uygulamada ortak kullanım (MODEL-13)

- Panel, kapı tarayıcı, cüzdan ve raporlar düğme, tablo, metin alanı, onay
  kutusu ve seçim kutusunu yalnızca bu paketten alır; uygulamalarda elle
  yazılmış `<button>`, `<table>`, `<textarea>`, `<select>` ya da checkbox yoktur
  (`tests/model/ui-shared-use.test.js` bunu denetler). Bir erişilebilirlik
  düzeltmesi böylece dört uygulamaya birden gider.
- Her denetim en az 44 px yüksekliğinde, onay kutuları 24 px. İpucu ve hata
  metinleri 15 px (karanlık salonda okunur). Klavye odağı 3 px sarı halka.
- `prefers-reduced-motion: reduce`: geçiş ve animasyonlar kapanır (uygulamanın
  eklediği dahil). `forced-colors: active` (Windows yüksek karşıtlık):
  bildirimler çerçeveli kalır, odak halkası sistem vurgu rengini alır.
- `tests/model/ui-a11y.test.jsx`: her bileşen, hatalı ve hatasız hâliyle,
  jsdom içinde axe'tan geçer.

## Görsel regresyon testleri

`gallery/` her bileşeni her durumda tek sayfada gösterir:

```bash
npm run gallery -w @campus-tickets/ui      # http://127.0.0.1:5179
npm run visual -w @campus-tickets/ui       # yerel Google Chrome ile karşılaştır
npm run visual -w @campus-tickets/ui -- --update-snapshots   # bilinçli bir değişiklikten sonra
```

`tests/model/visual/gallery.spec.mjs` şunları yapar:

- Her bölümün masaüstü (800 px) ve telefon (360 px) ekran görüntüsünü
  `tests/model/visual/__screenshots__/` altındaki temel görüntülerle
  karşılaştırır (`maxDiffPixelRatio` 0.002).
- Klavye odağı, yüksek karşıtlık ve azaltılmış hareket durumlarını da dener.
- axe'ı gerçek tarayıcıda **renk karşıtlığı dahil** çalıştırır. Bunu jsdom
  ölçemez.

Temel görüntüler platforma göre ayrıdır (`-linux.png`), çünkü yazı tipleri
başka işletim sisteminde farklı çizilir. Bir görüntü bilerek değiştiyse farkı
inceleyip `--update-snapshots` ile yenileyin ve PNG'leri değişiklikle birlikte
commit edin.
