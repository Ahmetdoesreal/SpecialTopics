# apps/gate-scanner

Kapı görevlisinin telefonunda çalışan tarayıcı (React 19 + Vite 6).
Kamera yalnızca güvenli bağlamda açılır: geliştirmede `127.0.0.1`, kapıda HTTPS.

```bash
npm run dev --workspace @campus-tickets/gate-scanner     # http://127.0.0.1:5174
npm run build --workspace @campus-tickets/gate-scanner
```

Testler `tests/gate/` altındadır.

## Sürekli tarama, düşük ışık ve fener (GATE-02)

- **Sürekli tarama** (varsayılan): kamera her sonuçtan sonra okumaya devam eder; sıradaki
  misafir için görevlinin ekrana dokunması gerekmez. Aynı QR metni 10 sn içinde yalnızca
  bir kez işlenir; kamera önünde tutulan bir cüzdan ekranı tekrar tekrar doğrulanmaz.
  "Tek tek tarama" modunda kamera her sonuçtan sonra durur, "Devam" ile sürer. Seçim
  cihazda saklanır (`campus-tickets-gate-scan`).
- **Düşük ışık** (`camera/lowLight.js`): okunamayan kare loş ya da düşük kontrastlıysa
  gri tonlamaya çevrilip kontrastı gerilerek (%2–%98 aralığı 0–255'e) yeniden çözülür.
  Art arda 4 karanlık kare "Ortam karanlık" uyarısını gösterir.
- **Fener** (`camera/torch.js`): kameranın `torch` yeteneği varsa (Android Chrome)
  "Feneri aç" düğmesi görünür; yoksa (iOS Safari, masaüstü) gizlenir. Kamera sürekli
  odak/pozlama sunuyorsa açılışta istenir.

## Kapı anahtarı ve sonuç ekranı (GATE-05)

- **Kapı anahtarı**: her kapı cihazı organizatörün verdiği bir token ile çalışır
  (`python -m campus_tickets_api.auth new gate <gate_id>`). Anahtar "Kapı ayarları"
  formunda girilir (parola alanı, otomatik doldurma kapalı), cihazda
  `campus-tickets-gate-token` altında saklanır ve tüm kapı çağrılarında
  `Authorization: Bearer …` olarak gönderilir (`auth/gateToken.js`, `api/gateApi.js`).
  Kayıtlı anahtar yalnızca baştan ve sondan 4 karakteriyle gösterilir; "Anahtarı sil"
  cihazdan kaldırır. Anahtar yokken API'ye hiç istek atılmaz.
- **401 / 403**: API anahtarı reddederse (eksik/geçersiz → 401, başka kapının anahtarı →
  403) hem QR alınırken hem doğrulamada ayrı bir uyarı ve "Kapı anahtarı reddedildi."
  sonucu gösterilir; sunucuya ulaşılamaması ile karıştırılmaz.
- **Sonuç**: yeşil ekranda bilet ve giriş saati (`first_checkin_at`), kırmızı ekranda
  red sebebi (`REASON_TEXT`) ve bilet daha önce kullanıldıysa ilk giriş saati yazar.
