# apps/gate-scanner

Kapı görevlisinin telefonunda çalışan tarayıcı (React 19 + Vite 6).
Kamera yalnızca güvenli bağlamda açılır: geliştirmede `127.0.0.1`, kapıda HTTPS.

```bash
npm run dev --workspace @campus-tickets/gate-scanner     # http://127.0.0.1:5174
npm run build --workspace @campus-tickets/gate-scanner
```

Testler `tests/gate/` altındadır.

## Kendi düğümünde zincir kontrolü (GATE-15)

Kapı bir girişi onayladıktan sonra, cüzdanın imzaladığı çıktıyı (`outpoint`)
API'ye sormadan **kendi bitcoind düğümünde** de okur. Bunun için REST
`getutxos` kullanır. Sonuç, kararın altında koyu bir şeritte görünür:

| Durum | Anlamı |
| --- | --- |
| `Zincirde doğrulandı · gate-north · blok 116` + onay ölçeri | Çıktı harcanmamış ve biletin tanık betiğine kilitli (`0020` + sha256, cihazdaki bilet listesinden) |
| `Çıktı zincirde, harcanmamış` | Cihazda liste yok, betik karşılaştırılamadı |
| `Zincirdeki çıktı bu bilete ait değil` | Çıktı başka bir betiğe kilitli |
| `Çıktı bu düğümde yok ya da harcanmış` | Düğüm bu çıktıyı tanımıyor |
| `Kapı düğümüne ulaşılamadı` | Düğüm yanıt vermedi |

Karar yine API'nindir. Bu satır yalnızca başka bir düğümün de aynı şeyi
görüp görmediğini söyler, girişi bekletmez. Başlıkta kapının düğümü ve tepe
yüksekliği görünür.

| Ortam değişkeni | Ne için |
| --- | --- |
| `CAMPUS_TICKETS_NODE` | `/node` vekilinin hedefi (varsayılan `http://127.0.0.1:18502`, yerel ağın `gate-north` düğümü) |
| `VITE_NODE_NAME` | Ekranda düğümün adı (varsayılan `gate-north`, başka bir hedefte `kapı düğümü`) |
| `VITE_NODE_REST` | Vekil yerine doğrudan REST kökü |

Karar ekranları cümle düzeninde ve sonda noktasızdır (`Giriş onaylandı`). Ağırlık
500, simgeler lucide'dir (onay, çarpı, tarama, uyarı, anahtar).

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
  sırayla verir (gönderim: GATE-09).
- Sınır: başka bir kapının çevrimdışı girişleri bu cihazda görünmez; bağlantı gelince sunucu
  tek kaynak olur.

## Senkron kuyruğu ve çakışmalar (GATE-09)

Çevrimdışı kabul edilen girişler bağlantı gelince `POST /gate/sync` (API-12) ile sunucuya
gider (`offline/syncQueue.js`, ekranda `offline/SyncCard.jsx`).

- **Ne saklanır** (IndexedDB sürüm 3): her çevrimdışı girişle cüzdanın imzalı yanıtı,
  girişin saati (`checked_in_at`, Unix saniye) ve sunucunun cevabı (`outcome`). Sürüm 2'de
  kaydedilmiş girişlerde imza yoktur; cihazda kalır, "gönderilemiyor" diye sayılır.
- **Ne zaman gönderilir**: liste deposu açılınca, sunucu yeniden challenge verince (çevrimdışı
  moddan çıkış), tarayıcı `online` olayında, sunucu bir girişi yanıtladığında bekleyen varsa ve
  "Şimdi gönder" ile. Aynı anda tek gönderim olur; ikinci çağrı süren gönderime katılır.
- **Nasıl**: en eski girişten başlayarak en çok 500'lük partiler. Her partinin cevabı
  girişlerle tek işlemde saklanır; araya giren kopma gönderilmiş partileri kaybetmez.
- **Ağ kesintisi**: ağ hatası ya da 5xx gönderimi durdurur ve 2, 4, 8 … en çok 60 sn sonra
  yeniden dener; kartta "Yeniden deneme: N sn sonra" yazar. Cevabı yolda kaybolan parti yeniden
  gönderilir; sunucu `already_synced` ile biletin ilk girişini bildirir, kapı da kendi girişinin
  ilk olup olmadığını buradan öğrenir. 401/403 (kapı anahtarı) ve 422 yeniden denenmez:
  operatör düzeltip "Şimdi gönder"e basar. Cevapta eksik sonuç varsa kalanlar sonra yeniden
  denenir; sonsuz döngü olmaz.
- **Çakışmalar**: kart, sunucunun ilk giriş saymadığı girişleri listeler:
  - **İkinci giriş**: bilet başka bir kapıda (ya da bu kapıda) daha önce girmiş; kapı ve saat
    yazar.
  - **Sunucu reddetti**: neden (örneğin bilet o anda bu cüzdanın değildi).
  - **İlk giriş sayıldı**: bu giriş, başka kapıdaki daha geç bir girişin yerini aldı.

  Sınır: bir kapının girişi sonradan başka kapının daha erken girişiyle değiştirilirse ilk kapı
  bunu duymaz; olayın tamamı sunucudaki raporlardadır.

| Test | Ne gösterir |
| --- | --- |
| `tests/gate/syncQueue.test.js` | Partiler, tek gönderim, kesintide artan bekleme ve hepsinin bir kez gitmesi, partiler arasında kopma, kaybolan cevap ve `already_synced`, 5xx/401/403/422, eksik cevap, iki kapı arasında ilk girişin kazanması. Sahte sunucu API-12 kurallarını uygular. |
| `tests/gate/syncCard.test.jsx` | Ekranda: çevrimdışı giriş bekler, sunucu dönünce gider; kesinti ve yeniden deneme süresi; reddedilen anahtar; çakışma metni. |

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
| Aynı yanıtın kopyası (ekran görüntüsü) kapıya tekrar gösterilir | Kapı bu nonce'un biri içeri aldığını bilir; kopya sunucuya gitmeden "Giriş reddedildi.", "Bu yanıt zaten kullanıldı." (GATE-13) |
| Aynı cüzdan kapının yeni QR'ını okuyup geçerli yeni bir yanıt üretir | "Giriş reddedildi.", "Bu bilet daha önce kullanıldı. İlk giriş: SS:DD." |

Portlar 8765, 5174 ve 5175 boş olmalıdır. E2E API'si challenge ömrünü 20 sn'ye
kısaltır (`CAMPUS_TICKETS_GATE_CHALLENGE_S`); varsayılan 60 sn.

## Çevrimdışı uçtan uca senaryolar ve CI raporu (GATE-14)

`tests/gate/e2e/offline.spec.mjs`, kapı ile API arasındaki ağı Playwright yönlendirmeleriyle
keser ve geri getirir; API, kapı ve cüzdan gerçektir.

| Senaryo | Beklenen |
| --- | --- |
| Kapı listeyi indirir, ağ kesilir, cüzdan kapının kendi QR'ını okur | "Giriş onaylandı." ve "Çevrimdışı doğrulandı"; senkron kartında 1 bekleyen; API'de bilet henüz kullanılmamış |
| Ağ geri gelir | Giriş `/gate/sync` ile gider; bilet API'de `used`, giriş saati senkronun değil kapının saati |
| İki kapı (ayrı cihazlar, ayrı anahtarlar) aynı bileti çevrimdışı alır; geç giren kapı önce senkronlar | Erken giriş kazanır: API'deki giriş kuzey kapısının saati; kuzey kapısında "İlk giriş sayıldı: e2e-south kapısındaki … girişinden önce." |
| Senkronun cevabı yolda kaybolur (API kaydeder, bağlantı döner yolda kopar) | Kartta "Girişler gönderilemedi." ve yeniden deneme süresi; yeniden deneme `already_synced` alır, giriş bir kez sayılır, çakışma yok |

**CI** (`.github/workflows/gate-e2e.yml`): kapı, cüzdan, ui, API, store, sözleşmeler ya da
bu testler değiştiğinde (ve elle) bütün kapı e2e senaryolarını GitHub runner'ındaki Google
Chrome ile koşar. `CI` ortamında Playwright ayrıca `test-results/gate-e2e/` altına JUnit
dosyası, HTML raporu ve başarısız testlerin izlerini (trace) yazar. Yeniden deneme yoktur:
kararsız bir senaryo kırmızı görünür.

- **Özet**: `tests/gate/e2e/report.mjs` JUnit dosyasını okuyup çalıştırmanın sayfasına
  (job summary) bir Markdown tablosu yazar: her senaryo, dosyası ve süresi; başarısızların
  ilk hata satırı. Hiç test koşmadıysa ya da biri başarısızsa adım da kırmızıdır.
- **Ek**: `gate-e2e-report` artifact'i (14 gün) HTML raporunu ve izleri içerir.

```bash
CI=1 npm run e2e -w apps/gate-scanner          # yerelde aynı raporlar
node tests/gate/e2e/report.mjs test-results/gate-e2e/junit.xml
```

## Kullanılmış bilet, tekrar nonce, süresi dolmuş challenge (GATE-13)

Kapı her yanıttan sonra ve süresi dolunca yeni QR gösterir; eski bir nonce için
imzalanmış yanıt hiçbir zaman güncel QR'a uymaz. Kapı son 16 challenge'ını bellekte
tutar (yalnızca nonce ve bitiş zamanı) ve nedeni sunucuya sormadan söyler:

| Durum | Kapının cevabı |
| --- | --- |
| Bu nonce'la bir yanıt zaten denetlendi (ekran görüntüsü, ya da yanıtı ağda kaybolan bir doğrulama) | Kırmızı: "Giriş reddedildi.", "Bu yanıt zaten kullanıldı. Yeni QR'ı okutun." Sayaçta reddedilen giriş |
| Nonce bu kapının ama süresi dolmuş | Sarı: "Süre doldu. Ekrandaki yeni QR'ı okutun." |
| Güncel QR'ın yanıtı, ama QR tam o saniyede doldu | Sunucuya gönderilmez, "Süre doldu", QR yenilenir |
| Nonce bilinmiyor (başka kapı, sayfa yenilenmeden önceki QR) | Sarı: "Yanıt eski bir QR için." |

Sunucu aynı kuralları ayrıca uygular (`challenge_expired`, `nonce_reused`,
`already_used`); kapının yerel kararı yalnızca bir istek kazandırır ve görevliye
kesin nedeni verir. Sunucunun bu retleri de kırmızı ekranda gösterilir; kullanılmış
bilette ilk giriş saati yazılır.

| E2E senaryosu (`tests/gate/e2e/replay.spec.mjs`) | Beklenen |
| --- | --- |
| Yanıtın ekran görüntüsü süre dolduktan sonra gösterilir | Kapı "Süre doldu"; aynı yanıt doğrudan API'ye: `challenge_expired`; bilet `assigned` kalır, yeni yanıtla giriş onaylanır |
| Kabul edilmiş yanıt doğrudan API'ye tekrar gönderilir | `nonce_reused` |
| Kullanılmış bilet için yeni nonce'la geçerli yanıt API'ye gönderilir | `already_used` + ilk giriş saati; aynı yanıt tekrar: `nonce_reused` |

Birim senaryoları: `tests/gate/replay.test.jsx`.

## Tarama hızı ve cihazlar (GATE-03)

Cüzdanın giriş yanıtı QR'ı yoğundur: ~560 baytlık JSON, 93 modüllük (sessiz bölgeyle 101)
bir kod. Lens bulanıklığı verilmiş karelerde jsQR bu kodu **modül başına ~4 pikselden**
itibaren güvenilir okuyor; 2–3,5 pikselde ara sıra. GATE-02 her okumada tüm kareyi 640 px
genişliğe küçültüyordu: 720p/1080p yatay kamerada kareyi yarısına kadar dolduran kod
1,6–2,4 piksel/modül kalıyor, neredeyse hiç okunmuyordu.

`camera/scanPlan.js` her okumayı planlar (`planRead`):

| Okuma | Neye bakar | Boyut (seviye 0/1/2) |
| --- | --- | --- |
| 4 okumadan 3'ü | karenin ortasındaki kare (kısa kenarın %70'i) | en çok 640 / 600 / 566 px |
| her 4. okuma | tüm kare, kısa kenar ölçekli | 808 / 720 / 640 px |
| ≤ 640×480 kareler | her zaman tüm kare, ölçeksiz | — |

- Yarısını dolduran kod ortadaki karede ~4 piksel/modül alır, tam çözünürlüklü karenin
  piksellerinin yarısından azıyla; ortada olmayan kod en geç 4. okumada tüm karede okunur.
- Kamera yeni kare üretmediyse (`video.currentTime` aynı) okuma atlanır.
- `createScanTuning` okuma + çözme süresinin hareketli ortalamasını tutar: 60 ms üstünde
  bir seviye ucuzlar, 20 ms altında bir seviye ayrıntılanır (en az 4 örnekte bir).
  Ucuz seviyelerde kodun biraz daha yakın tutulması gerekir.
- Tarama aralığı 150 ms'den 100 ms'ye indi (`SCAN_INTERVAL_MS`): saniyede 10 okuma.
- Kameranın çözünürlüğü sınırdır: 480p kamerada bu yoğun kodun kısa kenarın ~%85'ini
  doldurması gerekir. Kodu küçültmek (daha kısa yanıt) GATE-06'nın konusu.

**Cihaz testleri.**

- `tests/gate/scanSpeed.test.js` altı kamera boyutunda (1080p/720p dikey telefon, 720p yatay,
  480p ucuz telefon, 1440p tablet, dizüstü kamera) gerçek cüzdan yanıtının QR'ını
  (lens bulanıklığı, sensör gürültüsü, ekran çerçevesi, düzensiz ışık ile) çizip gate'in kendi
  okuma ve çözme yoluyla dener. Ortadaki kod 3 okumada, köşeye yakın kod 8 okumada
  okunmalı; karanlık kapı da okunmalı. Ayrıca piksel/modül hesabı, okuma maliyeti,
  çerçeve dışına taşmama ve ayarlama adımları denetlenir.
- `tests/gate/e2e/devices.spec.mjs` uçtan uca girişi Pixel 7, iPhone 13 ve yatay Galaxy Tab S4
  emülasyonunda (ekran, piksel oranı, dokunma, user agent) koşar. Sahte kamera o cihazın
  kare boyutunu verir ve QR'ı kısa kenarın %60'ında, gerçekçi mesafede gösterir. Sayfanın
  ekrana sığdığı ve tüm butonların en az 44 px olduğu da denetlenir. `npm run e2e -w
  apps/gate-scanner` hepsini koşar.

## Zamanlama ölçümü ve 2 sn hedefi (GATE-06)

Hedef: cüzdanın yanıtını gösteren kamera karesinden sonuç ekranına kadar 2 sn.

**Ölçüm aracı** (`timing/checkinTiming.js`): her giriş, işin yapıldığı yerde
alınan işaretlerle aşamalara bölünür:

| Aşama | Arasında |
| --- | --- |
| QR çözme | yanıtı taşıyan karenin yakalanması → jsQR'ın metni bulması |
| Yanıt denetimi | metin → challenge'a karşı denetlenip `/gate/verify`'a (ya da çevrimdışı denetime) gönderilmesi |
| Doğrulama (API) | gönderim → kararın gelmesi |
| Ekrana yansıma | karar → sonuç ekranının boyandığı kare |

Yerel retlerin (eski QR, kopya) doğrulama aşaması yoktur. Son 50 girişin yalnız
süreleri ve sonucu bellekte tutulur; bilet ya da anahtar tutulmaz. "Zamanlama
ölçümü" düğmesi (ya da adreste `?timing`) kartı açar. Kart p50/p95/en çok
sürelerini, 2 sn içinde kalan giriş oranını ve p95'e göre en yavaş aşamayı
gösterir. "Ölçümleri indir (JSON)" raporu dosyaya yazar. Kart açıkken araç
`window.campusGateTiming` olarak da okunur (uçtan uca ölçüm bunu kullanır).

**Darboğaz ve düzeltme.** GATE-03 ölçümleri en yavaş ve en kırılgan adımın yoğun
yanıt QR'ının okunması olduğunu gösterdi. JSON yanıt ~560 bayt, 93 modüldü
(sessiz bölgeyle 101). Kapı 480p kamerada kodun kısa kenarın ~%85'ini
doldurmasını istiyordu. Cüzdan artık **kompakt yanıtı** gösteriyor
(`contracts/gate-message-v1.md` §7):

- Yalnız kapının bilemeyeceği alanlar (nonce, bilet, outpoint, anahtar, imza),
  201 bayt, `CTG1:` + base45. QR alfanümerik kipte 57 modüldür (sessiz bölgeyle 65).
- Kapı nonce ile kendi challenge'ını bulur ve tam yanıtı kurar
  (`parseGateResponse`). API'ye ve çevrimdışı denetime giden yanıt ve imzalanan
  mesaj değişmez. Bozuk okunan kompakt metin "Yanıt bozuk ya da eksik okundu" olur.
  Eski cüzdanların JSON yanıtı hâlâ okunur.
- Aynı piksel/modül için kod kenar başına %36 daha az yer kaplar. 480p kamerada
  kısa kenarın %55'ini dolduran yanıt artık 3 okumada okunuyor; JSON hiç okunmuyordu
  (`tests/gate/scanSpeed.test.js`).
- `packages/ui` `qrMatrix` yalnız alfanümerik kümeden oluşan metni alfanümerik
  kipte kodlar; diğer metinler (challenge JSON'u, adresler) eskisi gibi bayt
  kipindedir.

**Ölçülen** (uçtan uca, `tests/gate/e2e/timing.spec.mjs`, mock zincirli gerçek API,
masaüstü Chrome): QR çözme ~60 ms, yanıt denetimi < 1 ms, doğrulama ~30 ms, ekrana
yansıma ~70 ms; toplam ~160 ms. Test toplamın 2 sn altında kaldığını denetler ve
raporu teste ekler. Gerçek kapıda bunlara kameranın kare aralığı (30 fps'de en
çok 33 ms) ve tarama aralığı (100 ms) eklenir. Gerçek düğümde doğrulamadaki
`gettxout` en çok 0,8 sn ile sınırlıdır (API-11).

Testler: `tests/gate/timing.test.jsx`, `tests/gate/compactAnswer.test.jsx`.

## Düğüm sağlığı ve kontrol ızgarası (GATE-16)

Kapı, kendi düğümünün yanıtına güvenebilir mi diye bakar (`chain/nodeHealth.js`):

| Durum | Ne zaman | Başlıktaki uyarı |
| --- | --- | --- |
| `syncing` | düğüm bildiği başlıklardan geride (`headers > blocks`) | Kapı düğümü eşitleniyor · Blok 100 / 120 |
| `stale` | en yeni blok 60 dakikadan eski (`STALE_TIP_MS`) | Kapı düğümü geride olabilir · Son blok 75 dk önce |
| `ok` | ikisi de değil | uyarı yok |

Geride kalan bir düğüm, o arada harcanmış bir bileti hâlâ harcanmamış görür; uyarı
bu yüzden düğüm rozetinin altında, sayfanın üstünde durur.

Kontrol butonları ("Yeni QR", "Ayarlar", ses, titreşim, tarama, zamanlama) artık
eşit genişlikte bir ızgarada; açık bir anahtar solunda yeşil bir çizgiyle görünür.

## İkinci düğüm (GATE-17)

Kapı, onaylanan bir biletin çıktısını aynı anda **iki düğümde** okur: kendi
düğümü (`gate-north`) ve ikinci bir düğüm (varsayılan olarak `gate-south`).
Böylece geride kalmış, çatallanmış ya da yanlış yanıt veren tek bir düğüm,
kapıya tek başına "bilet zincirde" diyemez. Kararın altındaki zincir şeridine
bir satır eklenir:

| Satır | Anlamı |
| --- | --- |
| `İkinci düğüm gate-south: aynı cevap · 2/2 düğüm` | İki düğüm aynı durumu gördü |
| `İkinci düğüm gate-south: farklı cevap · Çıktı bu düğümde yok ya da harcanmış` | Düğümler ayrıştı; satır uyarı renginde |
| `İkinci düğüm gate-south: ulaşılamadı` | İkinci düğüm yanıt vermedi |

Karar yine API'nindir. Başlıkta ikinci düğümün rozeti de görünür ("İkinci düğüm"),
düğüm sağlığı uyarıları (GATE-16) onun için de çalışır.

| Ortam değişkeni | Ne için |
| --- | --- |
| `CAMPUS_TICKETS_PEER_NODE` | `/peer` vekilinin hedefi (varsayılan `http://127.0.0.1:18503`). `CAMPUS_TICKETS_NODE` verilip bu verilmezse ikinci düğüm yoktur |
| `VITE_PEER_NAME` | Ekranda ikinci düğümün adı (varsayılan `gate-south`) |
| `VITE_PEER_REST` | Vekil yerine doğrudan REST kökü; `off` ikinci düğümü kapatır |

Zincir satırı karardan sonra gelir: iki düğüm sorulur ve demo kayıtlarında cevap
yaklaşık 1 sn sürdü. Bu yüzden onay ekranı artık kendi süresi (2,5 sn) dolsa da
zincir cevabı en az 2 sn okunabilir kalana kadar açık durur (`CHAIN_HOLD_MS`).
Düğümler hiç cevap vermezse ekran en fazla 4 sn daha bekler (`CHAIN_WAIT_MAX_MS`).
"Devam" her zaman hemen kapatır.

## Kapıda iş kanıtı (GATE-18)

Kapı düğümü çıktının bir blokta olduğunu söylediğinde kapı, onay sayısını
düğümün sözüne bırakmaz. Biletin bloğundan yukarı en fazla 6 başlığı okur ve
bu cihazda yeniden hashler. Her başlığın iş kanıtını taşıdığını ve bir
öncekine bağlandığını denetler (MODEL-19 `checkHeaders`). Başlıklar betik
karşılaştırmasıyla aynı anda okunur, kararı geciktirmez.

Zincir satırının altında:

- tutarsa: "İş kanıtı: 3 başlık bu cihazda hashlendi, birbirine bağlı";
- tutmazsa: "İş kanıtı tutmuyor · blok 117" (uyarı renginde, kalın).

Mempool'daki bir çıktı için ya da düğüm başlıkları vermezse satır çıkmaz. Bu
denetim hiçbir zaman girişi bekletmez.

## İki düğüm aynı zincirde mi (GATE-19)

Kapı, iki düğümünü yalnızca yüksekliğe göre değil, blok hash'ine göre de
karşılaştırır (`chain/chainSplit.js`). İki düğümün alçak olanının ucundaki
yükseklikte her iki düğümün blok hash'i okunur:

- **Aynı:** "gate-north ve gate-south aynı zincirde · blok 119" ya da, biri
  gerideyse, "Aynı zincir; gate-south 2 blok geride" (uyarı renginde).
- **Farklı:** iki düğüm farklı dallardadır. Kapı en fazla 64 blok aşağıya kadar
  ikili arama yapar ve iki düğümün paylaştığı son bloğu bulur. Uyarı kutusunda
  "Düğümler farklı zincirlerde" başlığı ve "gate-north ve gate-south blok 114
  sonrasında ayrıldı; biri terk edilecek bir dalda" yazar.

Ağ yerleşene kadar iki düğüm aynı bilet için farklı cevap verebilir. Bu uyarı,
kapı görevlisinin bunu karar ekranından önce görmesini sağlar.

Yerel ağda denendi: gate-south ağdan ayrıldı, ucu geçersiz sayıldı ve yerine
iki blok kazıldı. Kapı "blok 150 sonrasında ayrıldı" dedi. gate-south ağa geri
bağlanıp daha uzun zinciri alınca iki düğüm yeniden "aynı zincirde" göründü.
