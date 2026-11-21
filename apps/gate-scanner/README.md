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

## Giriş sayacı ve son girişler (GATE-11)

"Giriş sayacı" kartı bu kapıdan içeri alınan kişi sayısını büyük yazar; altında red
sayısı, son 15 dakikadaki giriş sayısı (kapının hızı) ve çevrimdışı doğrulanan
girişler yer alır. "Son girişler" listesi en yeni 10 kararı saat, kısaltılmış bilet
kimliği (`txid…:vout`) ve sonuçla (girdi ya da red sebebi) gösterir.

- Yalnızca kararlar sayılır: okunamayan QR'lar, ağ hataları ve anahtar hataları
  sayaca girmez.
- Sayaç cihazda, etkinlik ve kapı başına saklanır
  (`campus-tickets-gate-entries:<etkinlik>/<kapı>`, son 20 karar); sayfa yenilense ya da
  bağlantı kopsa da kaybolmaz. Cüzdan anahtarı ya da kişisel veri tutulmaz.
- Etkinliğin tüm kapılardaki toplamı bu cihazın sayısı değildir; organizatör
  raporlarında (`/reports/*`) görülür.
- "Sayacı sıfırla…" onay ister ve yalnızca bu cihazdaki sayacı siler; zincirdeki ve
  sunucudaki girişler etkilenmez.

## Çevrimdışı imza doğrulama (GATE-08)

Kapı, sunucuya ulaşamadığında cihazdaki bilet listesiyle (GATE-07) çalışmaya devam eder.

- **Ne zaman**: challenge alınamıyorsa (ağ hatası; 401/403/404 değil) ve cihazda liste varsa
  kapı kendi challenge'ını üretir (`createLocalChallenge`, 32 bayt rastgele nonce, 60 sn) ve
  "Çevrimdışı mod" uyarısını gösterir. Sunucudan alınmış bir challenge'a verilen yanıtı
  `/gate/verify`'a gönderirken ağ koparsa aynı yanıt listeden doğrulanır. Sonuç ekranında
  "Çevrimdışı doğrulandı" yazar.
- **Doğrulama** (`offline/verifyOffline.js`), `contracts/gate-message-v1.md` §6 sırasıyla:
  sürüm, şema, süre (en çok 120 sn), nonce (ekrandaki challenge'ın nonce'u ve bu kapıda
  kullanılmamış), sahiplik (listedeki bilet, aynı güncel outpoint ve `holder_pubkey`),
  imza (secp256k1 ECDSA, etiketli SHA256 özeti, 64 bayt `r||s`, yalnızca düşük S;
  `@noble/curves` 2.2.0) ve daha önce kullanılmamış olması. Nonce, API'deki gibi sahiplik ve
  imza kontrolünden önce yakılır. Sözleşmenin test vektörleri birebir geçer.
- **Yerel kayıtlar** (IndexedDB sürüm 2, `offline/ticketStore.js`): `used` deposu biletin bu
  cihazdaki ilk girişini (saat, kapı, `synced: false`), `nonces` deposu yanıtlanmış
  nonce'ları tutar. İkisi de `add()` ile yazılır; aynı bilet için yarışan iki okumadan yalnızca
  biri kabul edilir, diğeri ilk girişin saatiyle "zaten kullanıldı" görür. Sürüm 1 veritabanı
  listeleri korunarak yükseltilir. `listUsed` çevrimdışı girişleri sunucuya bildirmek için
  sırayla verir.
- Sınır: başka bir kapının çevrimdışı girişleri bu cihazda görünmez; bağlantı gelince sunucu
  tek kaynak olur.

## Uçtan uca testler (GATE-12)

`tests/gate/e2e/` gerçek API ile kapı tarayıcısını ve cüzdanı birlikte çalıştırır
(Playwright, makinede kurulu Google Chrome; tarayıcı indirilmez):

```bash
npm run e2e -w apps/gate-scanner
```

Komut `services/api`'yi (uvicorn, bellekte store, mock zincir, yalnızca test için
kapı ve organizatör anahtarları), kapıyı (:5174) ve cüzdanı (:5175) başlatır.
Tek taklit kameradır: `getUserMedia` bir canvas akışı döndürür ve test, öbür
uygulamanın ekrandaki QR'ının ekran görüntüsünü o canvas'a çizer. Böylece iki
taraf da QR'ları gerçek tarayıcılarıyla okur.

| Senaryo | Beklenen |
| --- | --- |
| Organizatör etkinlik açar, mint eder, bileti cüzdanın anahtarına atar; cüzdan kapı QR'ını okur, kapı yanıtı okur | "Giriş onaylandı.", bilet API'de `used` |
| Aynı yanıtın kopyası (ekran görüntüsü) kapıya tekrar gösterilir | Kapı yeni QR'a geçtiği için kopya sunucuya gitmeden reddedilir: "Yanıt eski bir QR için." |
| Aynı cüzdan kapının yeni QR'ını okuyup geçerli yeni bir yanıt üretir | "Giriş reddedildi.", "Bu bilet daha önce kullanıldı. İlk giriş: SS:DD." |

Portlar 8765, 5174 ve 5175 boş olmalıdır.
