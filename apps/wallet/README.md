# apps/wallet

The ticket holder's wallet: a phone-first web app that holds the holder key,
shows tickets and signs gate challenges.

> **Uyarı / Warning — yalnızca signet.** The recovery phrase is sealed with the
> holder's PIN (`WALLET-03`), but this is still a test wallet: use it **only on
> signet** and never import a phrase that controls real bitcoin.

## Bilet koçanı ve zincirdeki kanıt (WALLET-16)

Yaklaşan her bilet kâğıt bir koçan gibi görünür. Kesik çizginin altında biletin
çıktısı (`txid:vout`, kopyalanabilir) ve **zincirdeki kanıtı** yer alır. Kanıt
API'den değil, cüzdanın kendi bitcoind düğümünden okunur (REST `getutxos`, 15
saniyede bir). Gösterdiği şeyler: çıktının girdiği blok, altı hücrelik onay
ölçeri (`4/6 onay`, `7 onay · kesin`) ya da düğüm çıktıyı tanımıyorsa veya
yanıt vermiyorsa bir uyarı.

| Ortam değişkeni | Ne için |
| --- | --- |
| `CAMPUS_TICKETS_NODE` | `/node` vekilinin hedefi (varsayılan `http://127.0.0.1:18504`, yerel ağın `campus` düğümü) |
| `VITE_NODE_NAME` | Ekranda düğümün adı (varsayılan `campus`) |
| `VITE_NODE_REST` | Vekil yerine doğrudan REST kökü |

Testlerde (`api` verilince) düğüm yoktur; koçan yine çıktıyı gösterir.

## Keys (WALLET-01)

- A 12-word BIP39 recovery phrase (128-bit entropy, English wordlist) is
  generated with `crypto.getRandomValues` (via `@scure/bip39`).
- The holder key is derived with BIP32 at `m/84'/1'/0'/0/0`: the BIP84 layout
  with coin type `1`, which all test networks (signet) use. It is a compressed
  secp256k1 key (33 bytes) and is what the organizer puts in the ticket's
  P2WSH script and what the gate checks signatures against.
- Only the phrase and public metadata are stored; private keys are derived
  in memory when needed.
- The phrase is stored sealed with the holder's PIN (WALLET-03, below).

## Backup and restore (WALLET-02)

Until the words are confirmed the wallet shows "Kurtarma kelimelerinizi
yedekleyin" above the tickets.

1. **Warn.** The words are the key to the tickets; staff never ask for them.
2. **Show.** On "Kelimeleri göster" the phrase is read from IndexedDB and shown
   as a numbered list (1–6 and 7–12 in two columns). It is held only while the
   screen is open and never put in React state outside it.
3. **Confirm.** After "Kelimeleri sırasıyla kâğıda yazdım" the list is hidden
   and three positions picked with `crypto.getRandomValues` (no modulo bias)
   must be typed; case and spaces do not matter. Wrong words are marked; the
   list can be shown again. Passing stores `backedUpAt` on the wallet record
   (the keys themselves cannot be changed by `store.update`).
4. **Again later.** A backed-up wallet has "Kelimeleri yeniden göster" (no check).

**Restore** ("Kelimelerle geri yükle" on the first-run screen) takes 12, 15, 18,
21 or 24 English BIP39 words in any case and spacing and checks them in this
order, so the message says what to fix:

| Problem | Message |
| --- | --- |
| a word not in the list | its position and spelling, e.g. `6. “sausag”` |
| wrong number of words | how many were typed |
| checksum fails | the order or one word is wrong |

The same words give the same holder key (`m/84'/1'/0'/0/0`), so restored
tickets work again. A restored wallet counts as backed up.

## PIN ile şifreleme ve eski cüzdanların taşınması (WALLET-03)

- **Şifreleme** (`src/keys/pin.js`): kurtarma kelimeleri AES-256-GCM ile, PIN'den
  PBKDF2-SHA256 (600 000 tur, her kayıtta rastgele 16 baytlık tuz) ile türetilen
  anahtarla şifrelenir; WebCrypto kullanılır, yeni bağımlılık yoktur. GCM'in ek
  verisi bilet anahtarıdır: şifreli kelimeler başka bir cüzdan kaydına taşınamaz.
  Tur sayısı kayıtla saklanır; ileride artırılsa da eski cüzdanlar açılır.
- **PIN**: 6–12 rakam. Aynı rakamlar (000000) ve sıralı rakamlar (123456, 654321)
  reddedilir. Yeni cüzdan oluşturulurken ve kelimelerle geri yüklenirken iki kez
  sorulur.
- **Kayıt**: sürüm 2 kayıtta yalnızca `sealed` vardır, düz `mnemonic` yoktur;
  `update` ikisini de değiştiremez.
- **Kilit**: şifreli cüzdan sayfa açılınca kilitlidir ("Cüzdan kilitli"). PIN
  girilince kelimeler yalnızca bu sayfanın belleğinde tutulur; "Kilitle" ve
  sayfayı yenilemek onları unutur. İmzalayıcılar (kapı, devir, hatıra) kilitli
  cüzdanla imza atmaz.
- **Yanlış PIN**: ilk 5 yanlış denemede bekleme yoktur, sonra 30 sn'den başlayıp
  her denemede ikiye katlanan (en çok 1 saat) bekleme gelir. Sayaç kayıtta tutulur,
  sayfayı yenilemek sıfırlamaz. Bekleme sürerken doğru PIN de denenemez.
- **PIN'i unuttum**: uyarıdan sonra cüzdan bu cihazdan silinir. Biletler kaybolmaz;
  kelimelerle geri yükleyip yeni PIN belirlenir.
- **Taşıma**: WALLET-03'ten önce oluşturulan (sürüm 1, düz metin) cüzdan kilitlenmez,
  kapıda kimse dışarıda kalmasın diye kullanılmaya devam eder. Ama en üstte
  "Kurtarma kelimeleriniz şifresiz duruyor." kartı PIN ister. PIN girilince
  kelimeler şifrelenir ve şifreli kopyanın açılıp aynı anahtarı verdiği
  denetlenir. Sonra kayıt tek yazmada sürüm 2'ye çevrilir; düz kopya kalmaz.
  Yazma başarısız olursa eski kayıt olduğu gibi durur.

Testler: `tests/wallet/pin.test.jsx`.

## Run

```bash
npm run dev --workspace @campus-tickets/wallet
```

Open http://127.0.0.1:5175.

## Bilet devri isteği (WALLET-10)

Kullanılmamış, devir hakkı kalmış her biletin kartında "Devret" düğmesi vardır.
Form alıcının cüzdan anahtarını (alıcının "Bilet anahtarı" QR'ı okutularak ya da
yapıştırılarak) ve anlaşılan fiyatı alır, sonra `POST /tickets/{id}/transfers`
gönderir. Ödeme sistem dışında yapılır; hediye için fiyat 0'dır.

Cüzdan, sunucudaki yeniden satış kurallarını (API-07) yazarken de denetler:
anahtar biçimi, kendi anahtarına devir, fiyatın yeniden satış üst sınırını ve ilk
fiyatı aşmaması, en çok 3 devir. Sunucunun `rule_violation` ve `transfer_pending`
yanıtları aynı Türkçe metinlerle ilgili alanda gösterilir. İstek kabul edilince
"beklemede" durumundadır; zincirdeki taşıma API-08 ile gelir.

`src/api/mockWalletApi.js`, sözleşme biçimli bir bellek içi API'dir; testler ve
sunucusuz geliştirme için aynı kuralları uygular.

## Geçmiş etkinlik biletleri (WALLET-13)

Etkinliği biten biletler "Geçmiş etkinlikler" bölümünde, en yeni etkinlik üstte
listelenir. Bu kartlarda işlem düğmesi yoktur; rozet katılımı gösterir:

| Rozet | Koşul |
| --- | --- |
| ✓ Katıldım | bilet `used` ya da `checked_in_at` dolu (giriş saati de gösterilir) |
| – Katılmadım | etkinlik bitti, bilet kullanılmadı |
| ✕ Geçersiz | bilet `void` |

v1'de bu bilgi sözleşme biçimli veriden gelir: `?demo` ile açılan cüzdan
(`src/data/demoTickets.js`), cüzdanın anahtarı için bugüne göre tarihlenmiş biri
katılınmış, biri kaçırılmış iki geçmiş ve bir yaklaşan bilet gösterir. Gerçek
bilet durumu ve check-in kayıtlarına bağlantı v2'dedir (WALLET-05, WALLET-14).

```bash
npm run dev --workspace @campus-tickets/wallet   # http://127.0.0.1:5175/?demo
```

## Kapı challenge'ı: sürüm ve süre kuralları (WALLET-08)

Cüzdan kapı QR'ını imzalamadan önce `contracts/gate-message-v1.md` kurallarını kapının
sırasıyla uygular (`gate/gateMessage.js`, `checkChallenge` / `readChallenge`):

| Kural | Red sebebi | Cüzdanda |
| --- | --- | --- |
| `v == 1` | `unsupported_version` | "yeni bir sürümde, cüzdanı güncelleyin" |
| `0 < expires_at - issued_at <= 120` | `invalid_window` | görevliye haber verin |
| `now <= expires_at` | `challenge_expired` | "süresi dolmuş, yeni QR'ı okutun" |
| `issued_at <= now + 300` | `clock_skew` | "telefonun saati yanlış görünüyor" |

`parseChallenge` artık her tamsayı `v`'yi kabul eder ki yeni sürüm "QR değil" yerine
"desteklenmiyor" diye raporlansın. `signWithWallet` aynı kontrolü yapar ve reddederse
`ChallengeError(reason)` atar; **anahtar hiç yüklenmez**. Süre, telefonun saatiyle
(`Date.now`) ölçülür; kapının yerel kontrolü (`GATE-08`) ve API yine kendi saatleriyle bakar.

## Bilet durumları ve transfer geçmişi (WALLET-05)

- **Durumlar** (`tickets/ticketState.js`): API'nin `status` alanı ile etkinliğin bitiş
  saati birleştirilir. *Kullanılmamış* (atanmış, etkinlik sürüyor ya da gelecekte),
  *Kullanıldı* (kapıdan geçildi), *Hatıra* (etkinlik bitti; katıldıysa yanında
  "Katıldım" rozeti) ve *Geçersiz* (organizatör yeniden bastı ya da iptal etti).
  Etkinliği alınamayan bilet hatıraya dönmez, kullanılabilir kalır.
- **Geçmiş** (`tickets/TicketHistory.jsx`): her kartta "Geçmişi göster" düğmesi
  `GET /tickets/{id}` çağırır ve `history` listesini basımdan güncel sahibe kadar
  gösterir: işlem türü (basıldı, atandı, devredildi), tarih, devir fiyatı, sahibi
  (sizseniz "siz", değilse kısaltılmış anahtar) ve işlemin txid'i. Liste yalnızca
  istenince yüklenir; hata olursa "Tekrar dene" ile yeniden istenir.

## Devir PSBT'sini imzalama (WALLET-11)

Devir isteği kabul edilince (`POST /tickets/{id}/transfers`, API-08) yanıt kulübün
kurduğu PSBT'yi taşır. Cüzdan onu `bitcoinjs-lib` ile okur ve **imzalamadan önce**
denetler (`src/transfers/transferPsbt.js`):

* bir girdi tam olarak biletin şu anki outpoint'ini harcar; girdinin witness
  script'i bilet script'idir (`OP_IF <sahip> OP_CHECKSIGVERIFY <kulüp> OP_CHECKSIG
  OP_ELSE <kilit> OP_CLTV OP_DROP <sahip> OP_CHECKSIG OP_ENDIF`) ve sahip bu
  cüzdanın anahtarıdır, kilit yüksekliği biletinkidir, tutar 1000 sat'tır;
* 0. çıktı aynı script'in yalnızca sahibi alıcının anahtarıyla değiştirilmiş
  hâlinin P2WSH'idir (aynı kulüp anahtarı, aynı kilit, 1000 sat);
* imzasız işlemin txid'i isteğin `txid`'idir; bilet girdisi daha önce imzalanmamıştır.

Uymayan PSBT imzalanmaz (`PsbtCheckError`, kod: `not_my_ticket`,
`wrong_new_holder`, `wrong_txid`, …) ve ekranda "İşlem imzalanmadı." görünür.
Uyan PSBT'de yalnızca bilet girdisi imzalanır: BIP143, `SIGHASH_ALL`, düşük S
(noble secp256k1), imza `validateSignaturesOfInput` ile doğrulanır. Özel anahtar
kayıtlı ifadeden yalnızca imza için türetilir ve hemen silinir. Ücret girdileri
ve para üstü kulübündür, onları kulüp imzalar.

İmzalı PSBT `POST /transfers/{id}/psbt` ile gönderilir. Sonuç:

| Yanıt | Ekran |
| --- | --- |
| 200 `completed` | "Bilet devredildi." ve işlem kimliği |
| 202 `flagged` | "Organizatör onayı bekleniyor." ve bayrakların açıklaması |
| 422 / 409 | Sunucunun nedeni (ör. "Bilet bu arada başka bir işlemle taşındı.") |
| ağ hatası, 502 | "Tekrar dene": aynı imza yeniden gönderilir, yeniden imzalanmaz |

`bitcoinjs-lib` için tarih istisnası `7.0.2` sürümüyle sınırlıdır. Bu sürüm
7 Eylül 2026'da yayımlandı ve [GHSA-8vv3-6qpc-gpw6](https://github.com/advisories/GHSA-8vv3-6qpc-gpw6)
düzeltmesini içerir. Cüzdan tam sürümün npm tarball adresini kullanır. Lockfile
paketin bütünlük değerini kaydeder. npm, diğer paketleri ve alt bağımlılıkları
5 Haziran 2026 kesimine göre çözmeye devam eder.

## Hatıra bileti tek başına kontrol etme (WALLET-14)

Bilet çıktısının betiği iki yol içerir: kulüp + sahip (devir ve check-in) ve
`lock_height`'tan sonra yalnızca sahip (CLTV). Etkinlik bittikten sonra geçmiş bilet
kartında "Hatıra" bölümü görünür:

- Kilit kapalıyken kalan blok sayısı ve yaklaşık süre (blok başına 10 dk) gösterilir.
- Kilit açılınca "Hatırayı cüzdanıma al…" onay ister; ardından cüzdan
  `GET /tickets/{id}/souvenir` bilgisinden işlemi kendisi kurar ve imzalar
  (`souvenir/souvenirTx.js`), `POST /tickets/{id}/souvenir` ile gönderir.
- İşlem tek girdi (bilet çıktısı) ve tek çıktı (cüzdanın kendi anahtarına P2WPKH)
  içerir. Witness `<imza> <boş> <witness_script>` (ELSE yolu), `nLockTime` güncel
  yükseklik, `nSequence` 0xfffffffd. Ücret bilet değerinden (1000 sat) düşülür;
  boyut en uzun imzayla hesaplandığı için ödenen oran istenenin (varsayılan 2 sat/vB)
  altına düşmez. Kalan 294 sat'ın (dust) altına düşecekse imzalanmaz.
- Sunucudan gelen hiçbir şey kontrolsüz imzalanmaz: witness script bu cüzdanın
  anahtarı ve biletin kilit yüksekliğiyle yeniden kurulup karşılaştırılır, değer
  1000 sat olmalı, kilit açık olmalı.
- Hatıraya alınan bilet devredilemez (`ticket_released`) ve kapıda kullanılamaz.

`tests/wallet/fixtures/souvenir_tx.json` cüzdanın ürettiği deterministik bir işlemdir;
`tests/api/test_souvenir_wallet_fixture.py` aynı işlemi API'nin kontrolleriyle doğrular.

## Koleksiyonu dışa aktarma ve paylaşma (WALLET-15)

"Geçmiş etkinlikler" bölümünün altında koleksiyon iki yolla cihazdan çıkar
(`src/collection/`):

- **Koleksiyonu paylaş**: tarayıcının paylaşım menüsü (Web Share). Menü dosya alıyorsa
  metinle birlikte JSON dosyası da gider; almıyorsa yalnızca metin. Paylaşım menüsü
  olmayan ya da hata veren tarayıcıda metin panoya kopyalanır. Menüyü kapatmak
  "iptal edildi" olarak gösterilir.
- **Dosya olarak indir**: `bilet-koleksiyonu-YYYY-AA-GG.json`.

Paylaşılacak metin düğmelerin üstünde açılıp görülebilir, örneğin:

```text
Bilet koleksiyonum: 1 etkinliğe katıldım.
– Caz Gecesi · Mavi Salon · 14 May 2027
✓ Kış Konseri · Kültür Merkezi · 1 Şub 2027 · hatırası cüzdanımda
```

JSON biçimi `campus-tickets-collection/v1`: `exported_at`, `attended` ve en yeni
etkinlik başta olmak üzere `items` (etkinlik kimliği, adı, yeri, başlangıç ve bitiş;
`attendance` `attended`/`missed`/`void`; `checked_in_at`; `kept_as_souvenir`, yani
bilet WALLET-14 ile cüzdanın kendi anahtarına alındı mı).

**Gizlilik**: anahtar, sahip pubkey'i, outpoint ve hatıra işlemi hiçbir zaman dışarı
çıkmaz. Bilet kimlikleri yalnızca "Bilet kimliklerini ekle" işaretlenirse eklenir; bir
bilet kimliği zincirdeki kayda, oradan da cüzdanın anahtarına götürür. Varsayılan
kapalıdır.

`tests/wallet/collection.test.jsx` içeriği, gizliliği, paylaşım yollarını (dosyalı,
yalnızca metin, pano, iptal, hata) ve ekrandaki akışı dener.

## Karanlık salonda okunabilirlik ve çevrimdışı kullanım (WALLET-06)

**Okunabilirlik.** Kartlar artık saydamlıkla soluklaştırılmıyor: eski 0.7 opaklık
"Geçersiz" rozetini 3.7:1 kontrasta düşürüyordu. Kullanılmış/geçersiz bilet rozeti ve
kesikli çerçeveyle ayrılır; bütün mürekkepler kartlarda en az 4.5:1, gövde metni 7:1.
En küçük yazı 15 px; `prefers-contrast: more` isteyen kullanıcıya soluk metin tam
renkte gösterilir. Kapıda yanıt QR'ı beyaz bir panelde, panelin izin verdiği en büyük
boyutta (en çok 404 px = modül başına 4 px) ve modül başına **tam sayı cihaz pikseliyle**
çizilir (`gate/qrFit.js`): 398 px'e sıkıştırılmış 101 modüllük bir kod 3 ve 4 piksellik
modüllerle çizilir ve kapı kamerası onu okuyamaz (e2e'de görüldü). iPhone 13'te (390 px,
DPR 3) kod 303 px, modül başına 9 cihaz pikselidir ve sayfayı taşırmaz; geri sayım büyük yazılır ve son
10 saniyede uyarı rengine döner. QR gösterilirken Screen Wake Lock ile ekran açık
tutulur (`gate/useWakeLock.js`; sekme gizlenince tarayıcının bıraktığı kilit sayfa
dönünce yeniden alınır; desteklemeyen tarayıcıda sessizce devre dışı).

**Çevrimdışı.** `offline/ticketCache.js` her anahtar için okunan son bilet listesini
(etkinlik bilgileriyle) `localStorage`'da tutar: liste açılışta hemen gösterilir ve
yerinde yenilenir. Ağ yoksa kayıtlı liste "Çevrimdışı" uyarısı ve son güncelleme
zamanıyla kalır; kapıda giriş (imza telefonda atılır) çalışır, devir düğmesi bağlantı
gelene kadar kapalıdır. Tarayıcı `online` olayını verince liste kendiliğinden yenilenir.
60 günden eski, bozuk ya da başka sürümdeki kayıtlar atılır; cüzdan "unutulunca" bütün
kayıtlı listeler silinir. Sunucu hatası (5xx) çevrimdışı sayılmaz, hata olarak gösterilir.

`public/sw.js` derlenmiş cüzdanın bağlantısız açılmasını sağlar: sayfa yüklemeleri önce
ağdan (yeni sürüm hemen gelir), olmazsa son yüklenen sayfadan; içerik özetli `/assets/`
dosyaları önbellekten; `/api/` hiçbir zaman çalışan tarafından önbelleğe alınmaz (bilet
verisini uygulama, yaşını göstererek kendisi saklar). Geliştirme sunucusunda kayıt yapılmaz.
Testler: `tests/wallet/offline.test.jsx`, `tests/wallet/darkHall.test.jsx`.

## Bilet almak: alıcı tarafı (WALLET-12)

- **Satıcı**: devir isteği gönderilince sonuç kartında bir **devir kodu** (isteğin
  kimliği) ve onun QR'ı (`campus-transfer:<kimlik>`) görünür; alıcıya bunu gönderir
  ya da okutur.
- **Alıcı**: "Bilet al" kartına kodu, QR metnini ya da kodu taşıyan bir bağlantıyı
  yapıştırır, "Devri takip et"e basar. Takip edilen kodlar anahtar başına
  localStorage'da (`campus-tickets-wallet-incoming:<anahtar>`, en çok 20) tutulur;
  sayfa yenilense de takip sürer. "Takipten çıkar" kodu unutur.
- Her devir kartı `GET /transfers/{id}` ile durumu, tamamlanınca
  `GET /tickets/{ticket_id}` ile işlemin blokta olup olmadığını (geçmiş kaydındaki
  `block_height`) okur ve aşamaları gösterir: **Satıcının imzası → (yalnızca
  bayraklı devirde) Organizatör onayı → Zincire gönderildi → Blokta onaylandı**.
  Kart kendiliğinden 5, 10, 20, 40 sn sonra, ardından dakikada bir yenilenir;
  "Şimdi yenile" beklemeden okur. Onaylanınca ya da devir reddedilince/iptal
  edilince yenileme durur. Onaylandığında "Biletlerim" listesi yeniden yüklenir.
- **Hata durumları**: devir başka bir anahtara yapılmışsa ayrıntıları gösterilmez
  ve "Bu devir sizin anahtarınıza değil." uyarısı çıkar; kod tanınmazsa ya da
  bilinmiyorsa (404) yeniden denenmez; sunucuya ulaşılamıyorsa ya da sunucu 5xx
  verirse kart son bilinen durumu korur ve denemeyi sürdürür ("Şimdi dene").
  Organizatörün reddettiği ya da iptal edilen devirde bilet satıcıda kalır.

Kod: `src/transfers/incoming.js`, `src/transfers/ReceiveTransfer.jsx`. Testler:
`tests/wallet/receiveTransfer.test.jsx`. Mock API (`confirm`, `decide`) işlemin
onaylanmasını ve bayraklı devrin kararını sunucu olmadan canlandırır.

## Kendin doğrula ve kart aralıkları (WALLET-17)

Biletin "Zincirdeki kanıt" bölümünün altında açılır bir "Kendin doğrula" var:
çıktının betiği ve kilit türü (P2WSH: sahibin ve kulübün anahtarı birlikte),
değeri (sat) ve aynı soruyu başka bir düğüme sormak için kopyalanabilir
`bitcoin-cli gettxout <txid> <vout>` komutu. Düğüm çıktıyı bilmiyorsa
gösterilmez.

Kart içi aralıklar artık tek kuraldan geliyor: kart gövdesi parçalarını 16 px
aralıkla diziyor, parçalar kendi dış boşluklarını bırakıyor. Böylece ipucu metni
altındaki alana, uyarı üstündeki butona yapışmıyor. Bilet kartındaki "Kapıda
göster", "Devret" ve "Geçmişi göster" butonları 8 px aralıklı bir yığında.

## Merkle kanıtı (WALLET-18)

"Kendin doğrula" açıldığında cüzdan, bileti taşıyan işlemin bloğunu kendi
düğümünden okur: işlem kimlikleri ve başlıktaki Merkle kökü. Kökü bu cihazda
yeniden hesaplar, işlemin köke giden yolunu ayrıca çıkarır ve ikisinin de
başlıkla aynı olmasını ister:

| Durum | Metin |
| --- | --- |
| `included` | İşlem blok 108 başlığına bağlı: 3 adımlık Merkle yolu, 6 işlem arasından |
| `absent` | İşlem blok 108 içinde bulunamadı |
| `mismatch` | blok 108 işlemleri başlıktaki Merkle köküne uymuyor |
| düğüm yanıt vermedi | Blok düğümden okunamadı |

Hesaplanan kök de gösterilir. Blok yalnızca bölüm açılınca okunur. Mempool'daki
(henüz blokta olmayan) bir bilet için bu adım atlanır.

## Başlık zinciri (WALLET-19)

Merkle kanıtı geçince cüzdan, biletin bloğundan düğümünün ucuna kadar olan
başlıkları (en fazla 100) okur ve her birini bu cihazda yeniden hashler.
Her başlığın iş kanıtını taşıdığını ve bir öncekine bağlandığını denetler.
İlk başlığın Merkle kökü, Merkle kanıtında kullanılan blokla aynı olmalıdır.
Böylece işlem, bloğu ve üstündeki onaylar cihazın denetlediği tek bir zincir olur:

| Durum | Metin |
| --- | --- |
| `valid` | Blok 116 ve üstündeki 2 blok bu cihazda hashlendi: hepsi iş kanıtını taşıyor ve birbirine bağlı |
| `bad-hash` | Blok 117 başlığı bildirilen hash'e uymuyor |
| `bad-work` | Blok 117 hash'i hedefin üstünde: iş kanıtı yok |
| `broken-link` | Blok 118 bir önceki bloğa bağlanmıyor |
| `other-block` | Blok 116 başlığı Merkle kanıtındaki bloğa uymuyor |

Başlıklar tutmazsa kutu uyarı rengine döner (`data-state="bad-header"`).

## İkinci düğüm (WALLET-20)

Cüzdan, biletin çıktısını kendi düğümünün yanında ikinci bir düğüme de sorar
(`/peer` vekili; varsayılan olarak yerel ağın `club` düğümü, 18501). Kanıtın
altına bir satır eklenir:

| Durum | Metin |
| --- | --- |
| aynı blok ya da ikisinde de yok | İkinci düğüm club: aynı cevap · 2/2 düğüm |
| başka blok | İkinci düğüm club: farklı cevap · blok 115 |
| çıktı ikinci düğümde yok | İkinci düğüm club: farklı cevap · çıktı bu düğümde yok |
| ikinci düğümde mempool'da | İkinci düğüm club: farklı cevap · mempool'da |
| yanıt yok | İkinci düğüm club: ulaşılamadı |

Farklı cevap ya da ulaşılamama durumunda satır uyarı renginde görünür. Geride
kalan ya da yanlış söyleyen tek bir düğüm bileti tek başına "zincirde"
gösteremez.

Ayarlar: `CAMPUS_TICKETS_PEER_NODE` ikinci düğümün REST adresini verir.
`CAMPUS_TICKETS_NODE` verilip `CAMPUS_TICKETS_PEER_NODE` verilmezse ikinci
düğüm kapanır (`VITE_PEER_REST=off`). Adını `VITE_PEER_NAME` belirler.

## Kanıtı indir (WALLET-21)

Merkle kanıtı ve başlık zinciri tuttuğunda "Kendin doğrula" bölümünde bir
"Kanıtı indir" düğmesi çıkar. Düğme, cihazın denetlediği kanıtı
`bilet-kaniti-<txid>-<vout>.json` dosyası olarak kaydeder (MODEL-20). Düğümü
olmayan biri de bu dosyayı doğrulayabilir; örneğin organizatör panelin
"Bilet kanıtı doğrula" bölümünde.

Düğmenin altındaki not, dosyanın neyi göstermediğini de söyler: işlemin
blokta olduğunu gösterir, çıktının hâlâ harcanmamış olduğunu göstermez.
Başlık zinciri tutmazsa düğme çıkmaz.

## Satıcının kanıtı (WALLET-22)

"Bilet al" kartının altındaki "Satıcının kanıtı" kartı, alıcının ödemeden önce
satıcının kanıt dosyasını (WALLET-21) denetlemesini sağlar:

1. Dosya bu cihazda doğrulanır (MODEL-20 `verifyBundle`). Dosya, işlemin hangi
   blokta ve kaç bloğun iş kanıtı altında olduğunu söyler.
2. Dosyanın gösteremediği şeyi alıcının kendi düğümü söyler: çıktı hâlâ
   harcanmamış mı? Satıcı bileti başkasına devretmişse çıktı harcanmıştır.

| Durum | Metin (sonu) |
| --- | --- |
| harcanmamış, aynı blok | Cüzdanın düğümü (campus): bilet hâlâ bu çıktıda, harcanmamış |
| harcanmış | … çıktı harcanmış, bilet başkasına geçmiş olabilir |
| başka blokta | … çıktı başka bir blokta, kanıt eski bir dalda |
| düğüm yanıt vermedi | … yanıt vermedi; çıktının harcanmadığı denetlenemedi |

Yalnızca ilk durum yeşil kenarla ve `role="status"` ile gösterilir. Geri
kalanlar ve tutmayan dosyalar uyarı rengindedir ve `role="alert"` ile
duyurulur.

## Kanıtı QR ile paylaşmak (WALLET-24)

"Kanıtı indir" düğmesinin yanında "QR olarak göster" düğmesi vardır. Aynı
kanıtı tek bir QR koduna yazar (MODEL-23 `encodeProofQr`, en fazla 3 üst
başlık). Düğme `aria-expanded` taşır ve "QR'ı gizle" olur.

Alıcı tarafında "Satıcının kanıtı" kartında, dosya seçicinin altında "Kanıt
QR'ını okut" düğmesi kamerayı açar. Okunan `CTP1:` metni `decodeProofQr` ile
açılır ve dosyayla aynı yoldan denetlenir: önce cihazda kanıt, sonra alıcının
düğümüne çıktının hâlâ harcanmamış olup olmadığı. Kamera kullanılamazsa kart
bunu söyler ve dosyayı istemeyi önerir. Sonuç satırı artık "Dosya:" yerine
"Kanıt:" ile başlar, çünkü kanıt QR'dan da gelebilir.

## Son doğrulanan kanıt (WALLET-23)

Kapıda telefonun bağlantısı olmayabilir. Cüzdan, her bilet çıktısı için
düğümün son cevabını (blok, onay, uç) localStorage'da tutar
(`campus-tickets-wallet-proof:<outpoint>`). "Kendin doğrula" çalıştıysa,
cihazın kendisinin denetlediklerini de saklar: Merkle yolu ve başlık sayısı.

Düğüm yanıt vermediğinde kanıtın altında tarihli bir satır çıkar:

> Son doğrulama 12 dk önce: blok 116, 3 onay (campus) · Merkle yolu ve 3 başlık bu cihazda denetlendi

Cihazın denetimi başka bir bloğa aitse (örneğin bilet sonradan başka bir
blokta yer aldıysa) bu blok için iddia edilmez. Düğüm cevap verdiği sürece
satır görünmez.
