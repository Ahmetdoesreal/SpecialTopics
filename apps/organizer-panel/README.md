# apps/organizer-panel

Organizatör paneli (React 19 + Vite 6). Ortak bileşenler `@campus-tickets/ui`'den gelir.

```bash
npm run dev --workspace @campus-tickets/organizer-panel     # http://127.0.0.1:5173
npm run build --workspace @campus-tickets/organizer-panel
```

Testler `tests/panel/` altındadır.

## Ağ kartı ve geniş ekran düzeni (PANEL-16)

- Sayfanın ilk kartı **Ağ**: API'nin kullandığı düğüm (`GET /chain/status`),
  ağı, tepe yüksekliği, eş sayısı, mempool ve son sekiz blok. Beş saniyede bir
  yenilenir.
- Panel her mint işleminin hangi bloğa girdiğini kulüp düğümünün kendisinden
  okur (`/node/rest/tx/<txid>.json`; düğüm `-txindex` ile çalışır) ve o bloğu
  şeritte turuncuyla işaretler (`Mint · <etkinlik>`).
- bitcoind REST CORS başlığı göndermez, bu yüzden Vite `/node` yolunu düğüme
  aktarır. Vekil anahtarı `^/node/` düzenli ifadesidir; düz `/node` Vite'ın
  kendi `/node_modules` isteklerini de yakalardı.
- İşlem kimlikleri ortak `TxId` ile gösterilir: ilk ve son 8 karakter, kopyalama
  düğmesi, signet'te explorer bağlantısı.
- 1024 px ve üstünde bölüm bağlantıları sol kenar çubuğuna geçer; kartlar
  720 px'lik tek sütun yerine 960 px'e kadar genişler.

Yerel ağla denemek için:

```bash
uv run python -m campus_tickets_chain.localnet up --block-interval 30
set -a; . .localnet/api.env; set +a; uv run uvicorn campus_tickets_api.app:app
npm run dev -w @campus-tickets/organizer-panel
```

## Mobil uyum ve erişilebilirlik (PANEL-03)

- **Telefonda tablolar** (`max-width: 600px`): her satır bir karta dönüşür, başlık satırı
  yalnızca görsel olarak gizlenir. `layout/LabelledTable.jsx` her hücreye sütun adını
  `data-label` olarak yazar; CSS bunu değerin önünde gösterir. Satır blok düzene geçince
  bazı tarayıcılar tablo anlamını düşürdüğü için açık ARIA rolleri (`table`, `row`,
  `columnheader`, `rowheader`, `cell`) de verilir. Panelin dört tablosu bunu kullanır.
- **320 px'e sığma**: kart ızgaraları `minmax(0, 1fr)` ile daralabilir (uzun etkinlik adlı
  seçim kutusu sayfayı genişletmez), anahtar/txid'ler `overflow-wrap: anywhere` ile kırılır,
  araç ve buton satırları sarılır, özet listeleri tek sütuna iner, çentikli ekranlarda
  `safe-area-inset` boşluğu korunur. Dokunma hedefleri en az 44 px.
- **Gezinme**: ilk odaklanan öğe "İçeriğe geç" bağlantısıdır (`#panel-main`); üstte yapışkan
  "Bölümler" çubuğu her karta bağlanır (`SECTIONS`), kart başlıkları çubuğun altında kalmaz.
- **Formlar**: her alanın görünür etiketi var; ipucu ve hata `aria-describedby` ile alana
  bağlı, hatalı alan `aria-invalid`; gönderimde ilk hatalı alana odak gider; istek sürerken
  form `aria-busy`. Sayı ve tutar alanları telefonda rakam klavyesini açar (`inputMode`).
- **Testler**: `a11y.test.jsx` paneli boş, anahtar kartlı, form hatalı ve tüm kartları dolu
  hallerde axe-core ile (WCAG 2.2 AA + best practice; renk kontrastı jsdom'da ölçülemez)
  tarar; `mobileLayout.test.jsx` hücre etiketlerini ve telefon kurallarını, `formUi.test.jsx`
  form davranışını denetler. Elle denemek için: `VITE_CAMPUS_TICKETS_API=mock npm run dev …`
  ve tarayıcıda 320–375 px genişlik.

## Bilet atama (PANEL-10)

"Bilet atama" kartı mint edilmiş bir etkinliğin atanmamış biletini alıcıya verir:

1. Etkinlik ve bilet seçilir (varsayılan: ilk atanmamış bilet).
2. Alıcının cüzdanındaki "Bilet anahtarı" QR'ı kamerayla okutulur ya da anahtar
   yapıştırılır. Kabul edilen biçim 02/03 ile başlayan 66 karakterlik sıkıştırılmış
   anahtardır; boşluk ve büyük harf temizlenir.
3. Ödeme sistem dışında (nakit, havale) alınır; görevli bunu onay kutusuyla teyit eder.
4. `POST /tickets/{id}/assign` çağrılır; kulüp tek başına imzalar.

Atama `listTickets` ve `assignTicket` çağrılarıyla yapılır (gerçek API ya da mock).

## Toplu atama ve atama geçmişi (PANEL-11)

"Toplu atama" bölümü bir CSV dosyasındaki her satıra bir bilet atar:

```
holder_pubkey,ticket
02ab…,12
03cd…
```

- Her satır bir cüzdan anahtarı ve isteğe bağlı bilet numarası içerir (#1 = vout 0).
  Numarası olmayan satırlar en küçük numaralı boş biletleri sırayla alır.
- Başlık satırı isteğe bağlıdır; ayırıcı virgül ya da noktalı virgül olabilir
  (Türkçe Excel). Bir dosyada en çok 300 satır olabilir.
- Dosyaya isim, e-posta ya da telefon yazılmaz: fazladan sütunu olan satır reddedilir.
- Atamadan önce plan tablosu gösterilir; hatalı satırlar (geçersiz anahtar, alınmış
  ya da iki kez yazılmış bilet, boş bilet kalmaması) atlanır ve nedeni yazılır.
- Atamalar sırayla yapılır; ağ hatası ya da yetki hatası (401/403) olursa durur,
  yapılanlar geçmişte kalır.

"Atama geçmişi" tekli ve toplu atamaları bu tarayıcıda (localStorage) en yeniden
eskiye listeler: anahtar, bilet, txid ve yöntem. "CSV olarak indir" geçmişi
`holder_pubkey,ticket,ticket_id,txid,mode,at` sütunlarıyla indirir; bu dosya toplu
atamaya geri yüklenebilir (fazladan sütunlar panelin kendi sütunları olduğu için
kabul edilir). Geçmiş onaylanarak temizlenebilir; zincirdeki atamalar etkilenmez.

## Çift atama koruması ve doğrulama mesajları (PANEL-12)

API aynı bileti iki kez atamaz (`409 ticket_not_unassigned`). Panelin ayrıca
yakaladığı hata, aynı alıcıya yanlışlıkla **ikinci bir bilet** vermektir:
aynı QR'ın iki kez okutulması ya da CSV'de aynı satırın iki kez yapıştırılması.
Bir alıcının iki koltuk alması mümkün olduğundan bu engellenmez; organizatöre
sorulur.

- **Tekli atama:** "Bilet #N ata" tıklanınca panel önce
  `GET /tickets?event_id=…&holder_pubkey=…` ile anahtarın bu etkinlikte bileti
  olup olmadığına bakar. Varsa "Bu anahtar bu etkinlikte zaten Bilet #3
  sahibi." uyarısı çıkar. Ayrıca kutu işaretlenmeden istek gönderilmez.
  Kontrol yapılamazsa (ağ hatası) yine sorulur. Anahtar değişince onay sıfırlanır.
- **Çift tıklama:** istek sürerken ikinci tıklama yeni istek göndermez
  (React durumu güncellenmeden gelen tıklamalar dahil, eşzamanlı `ref` kilidi).
- **Toplu atama:** dosyada birden çok satırda geçen anahtarlar ve etkinlikte
  zaten bileti olan anahtarlar planda "Hazır. Uyarı: …" olarak işaretlenir
  (`data-state="warning"`). "Uyarılı N satırı da atamak istiyorum." onayı
  olmadan çalıştırılmaz. Dosya değişince onay sıfırlanır. Atanan satırlar artık
  uyarı göstermez.
- **Doğrulama mesajları:** "ata" düğmesi eksik bilgi varken artık sessizce
  devre dışı kalmaz. Tıklanınca her eksik, kendi alanının altında yazılır:
  anahtar boş, kısa ("40 karakter var, 66 olmalı"), uzun, içinde boşluk ya da
  geçersiz karakter var, 02/03 ile başlamıyor; ödeme onayı işaretlenmemiş.
  Kutuların hatası `aria-describedby` ile bağlıdır (ortak `CheckboxField`, MODEL-13).

Saf yardımcılar `src/assign/duplicates.js` (`ticketsHeldBy`,
`duplicateWarnings`, `numbersText`) ve `holderKey.js` içinde `keyProblemText`.
Testler: `tests/panel/doubleAssign.test.jsx`.

## Gerçek API ve organizatör anahtarı (PANEL-02)

Panel varsayılan olarak `services/api`'ye bağlanır. Geliştirmede Vite, `/api`
isteklerini `http://127.0.0.1:8000`'e aktarır (aynı köken, CORS gerekmez):

```bash
uv run python -m campus_tickets_api.auth new organizer panel-1   # token + entry
CAMPUS_TICKETS_API_TOKENS="organizer:panel-1:<sha256>" \
  uv run uvicorn campus_tickets_api.app:app --port 8000
npm run dev --workspace @campus-tickets/organizer-panel
```

| Değişken | Etki |
| --- | --- |
| `VITE_CAMPUS_TICKETS_API` | API adresi (varsayılan `/api`); `mock` bellek içi mock API'yi kullanır |
| `CAMPUS_TICKETS_API_URL` | Vite proxy hedefi (varsayılan `http://127.0.0.1:8000`) |
| `CAMPUS_TICKETS_NODE` | `/node` vekilinin hedefi: kulüp düğümünün REST arayüzü (varsayılan `http://127.0.0.1:18501`, yerel ağın `club` düğümü) |
| `VITE_NODE_REST` | Düğüm REST kökü, vekil yerine (varsayılan `/node/rest`) |

- **Anahtar**: "Organizatör anahtarı" kartına `token:` satırındaki değer girilir.
  `sessionStorage`'da tutulur; sekme kapanınca silinir. Oluşturma, düzenleme,
  mint ve atama istekleri `Authorization: Bearer <token>` taşır; liste anahtarsız
  çalışır. 401 gelirse kart "Anahtar reddedildi" der ve yeni anahtar ister.
- **SHACL hataları**: API bir etkinliği önce JSON olarak, sonra pySHACL ile
  (EventShape, ResaleRuleShape) denetler. Her ihlal `{field, code, message}`
  olarak döner; panel `field` işaretçisini forma, `code`'u Türkçe metne eşler
  (`src/events/serverErrors.js`). Bilinmeyen kodlarda sunucunun mesajı gösterilir.

  | code | alan | metin |
  | --- | --- | --- |
  | `required` | her zorunlu alan | "… zorunludur." |
  | `ends_before_start` | Bitiş | Bitiş, başlangıçtan sonra olmalıdır. |
  | `out_of_range` | Kapasite | 1 ile 300 arasında tam sayı |
  | `invalid_money` | Fiyat, üst sınır | sıfır ya da pozitif tutar |
  | `resale_cap_exceeds_price` | Üst sınır | fiyatı aşamaz |
  | `invalid_currency` | Para birimi | TRY, EUR, USD |

  401, 403, 404, 409 ve 503 alan dışı uyarı olarak gösterilir.
- **Yeniden satış kuralı**: taslak etkinliklerde üst sınır fiyatın yüzdesi
  (aşağı yuvarlanır) ya da sabit tutar olarak verilir ve `PUT /events/{id}` ile
  kaydedilir. Devir sınırı sözleşmede sabittir (3). Mint başladıktan sonra API
  değişikliği 409 ile reddeder.

## Gerçek mint, işlem durumu ve explorer bağlantıları (PANEL-05)

- **Mint isteği** `POST /events/{id}/mint`'e `Idempotency-Key` ile gider (API-05). Her deneme
  yeni bir anahtar alır; yanıt ağda kaybolursa (bağlantı koptu) düğme **Tekrar dene** olur ve
  aynı anahtarı gönderir: sunucu zaten başlattığı işi döndürür, ikinci mint olmaz. Başarısız
  biten bir mint'ten sonra yeni deneme yeni anahtarla başlar.
- **İşlem durumu** `GET /events/{id}` sorgulanarak izlenir: istek alındı → ağa gönderildi
  (txid) → onaylandı. Gönderildikten sonra "Onay bekleniyor · son kontrol" gösterilir.
  `slowAfterPolls` (varsayılan 30 sorgu) boyunca onay gelmezse **Onay gecikiyor** uyarısı ve
  **Durumu yeniden sorgula** düğmesi çıkar: aynı anahtarla istek, sunucu aynı txid'yi
  beklemeye devam eder. `409 event_not_draft` "zaten izleniyor" olarak açıklanır.
- **Explorer bağlantıları**: mint ve atama işlemlerinin txid'leri kısaltılmış gösterilir
  (tamamı `title`'da) ve signet explorer'a bağlanır (`target=_blank`,
  `rel="noopener noreferrer"`). Önek `VITE_SIGNET_EXPLORER` (varsayılan
  `https://mempool.space/signet/tx/`); `none` bağlantıları kapatır (regtest). Yalnızca
  `http(s)` önekler ve 64 hex txid'ler bağlanır.

## Etkinlik detayı (PANEL-08)

"Etkinlik detayı" kartı mint edilmiş bir etkinliğin biletlerini `GET /tickets?event_id=`
ile canlı gösterir (anahtar gerekmez). Kart açıkken liste 10 sn'de bir yenilenir; kapıdan
geçen bir bilet sayfayı yenilemeden "Kullanılan" sayısına eklenir. "Yenile" hemen sorar.

- **Sayılar**: basılan, satılan (atanmış ya da kullanılmış), devredilen (en az bir kez
  sahip değiştirmiş), kullanılan ve satılanların kapıdan geçme oranı; altında kapasite,
  atanmayı bekleyen ve geçersiz (yeniden basılmış) bilet sayısı.
- **Tablo**: bilet no, durum, sahibin kısaltılmış anahtarı, devir sayısı, giriş saati ve
  güncel çıktının işlemi (explorer bağlantısıyla). Süzgeçler: tümü, satılan, devredilen,
  kullanılan, atanmamış, geçersiz.
- Bir istek başarısız olursa son sayılar ekranda kalır ve hata ayrıca yazılır.

## Onay bekleyen devirler (PANEL-13)

"Onay bekleyen devirler" kartı, geçmişi olağandışı göründüğü için kulübün ortak
imzalamadığı devirleri listeler (`GET /transfers?status=flagged`, API-08; 15 sn'de
bir yenilenir, organizatör anahtarı girilmeden istek atılmaz). Her satırda
etkinlik ve bilet numarası, devir sırası, fiyat, bayraklanma zamanı, satıcı ve
alıcı anahtarı, işlem kimliği ve bayrakların açıklaması görünür:

| Bayrak | Açıklama |
| --- | --- |
| `rapid_resale` | Bilet bir saatten kısa süre önce el değiştirdi |
| `bounce_back` | Alıcı bu bileti daha önce tutmuştu |
| `bulk_buyer` | Alıcının bu etkinlikte zaten 4 ya da daha çok bileti var |

"Onayla…" ve "Reddet…" önce bir onay penceresi açar (PANEL-15). Onay
(`POST /transfers/{id}/approve`) kulübün ortak imzasıyla işlemi yayınlar ve geri
alınamaz; ret (`POST /transfers/{id}/reject`) bileti sahibinde bırakır. Başka bir
organizatör önce karar verdiyse (409), bilet bu arada taşındıysa, kurallar artık
tutmuyorsa (422) ya da zincir işlemi yapılamadıysa (502, istek bayraklı kalır)
kart nedenini söyler ve listeyi yeniler.

## İşlem geçmişi ve onay pencereleri (PANEL-15)

**İşlem geçmişi.** Etkinlik detayının altında "İşlem geçmişini göster", etkinliğin
bütün biletlerinin atama ve devirlerini tek listede gösterir
(`GET /reports/events/{id}/transfers`, DATA-10; rapor bütün geçmiş deposunu okuduğu
için yalnızca açılınca ve "Yenile" ile istenir):

- En yeni üstte: zamana, sonra blok yüksekliğine göre. Zamanı henüz olmayan (onay
  bekleyen) işlem en üsttedir ve "Onay bekliyor" yazar.
- Satırda zaman, bilet numarası, tür (atama/devir), kimden (atamada "Kulüp") ve kime
  (kısaltılmış anahtar, tamamı üzerine gelince), fiyat ve explorer bağlantısı.
- "Tür" süzgeci (tümü, atamalar, devirler), 25'erli sayfalar, görünen satırların CSV'si
  (en eski üstte; `=`, `+`, `-`, `@` ile başlayan hücreler tablo programında formül
  olarak çalışmasın diye `'` ile başlar).
- Etkinlik değişince liste kapanır; önceki etkinliğin geç gelen cevabı gösterilmez.
- Anahtar reddi ya da sunucu hatası "Tekrar dene" ile birlikte açıklanır.

**Onay pencereleri.** Geri alınamayan işler artık satır içi düğmeler yerine bir onay
penceresi (`src/layout/ConfirmDialog.jsx`, `<dialog>` + `showModal()`) açar: atama
geçmişini temizlemek ve bayraklı bir devri onaylamak ya da reddetmek. Pencere:

- başlığı ve açıklamasıyla okunur (`aria-labelledby`, `aria-describedby`); arkadaki
  sayfa etkisizdir;
- tehlikeli işlerde odağı "Vazgeç"e, diğerlerinde işin kendisine koyar: hızlıca
  basılan Enter bir şeyi silmez;
- Escape ile kapanır, ama istek sürerken kapanmaz ve düğmeleri kilitlidir;
- kapanınca odağı açan düğmeye geri verir.

Kayıp biletin geçersiz kılınması zaten "kimliği doğruladım" kutusuyla ayrı bir adım
olduğu için pencere eklenmedi.

`tests/panel/transactionHistory.test.jsx` sıralamayı, süzgeci, sayfalamayı, CSV'yi,
hata ve geç cevap durumlarını, mock API'nin raporunun sözleşmeye uymasını ve
pencerelerin odak, Escape ve meşgul davranışını dener.

## Kayıp bilet (PANEL-14)

"Kayıp bilet" kartı, cüzdanını (anahtarını) kaybeden bir sahibin biletini geçersiz
kılar ve yerine yeni bir bilet basar (`POST /tickets/{id}/reissue`, API-09):

1. Etkinlik seçilir; bilet numarasıyla (`#12` ya da `12`) veya eski anahtarla aranır.
   Yedek biletler numara aramasında çıkmaz, "#12 yedeği" olarak gösterilir.
2. Yalnızca atanmış ve kullanılmamış bilet yeniden düzenlenebilir. Kullanılmış,
   zaten geçersiz kılınmış ya da atanmamış biletler için neden yazılır ve istek atılmaz.
3. Görevli, sahibin kimliğini ve bileti aldığını doğruladığını onay kutusuyla teyit eder.
   "Eski bileti geçersiz kıl ve yedek bas" geri alınamaz: eski çıktı harcanır, eski
   anahtarla yapılan bir giriş ya da devir artık reddedilir.
4. Yedek bilet hemen sahibin yeni cüzdan anahtarına atanır ("Yedek bileti ata") ya da
   "Sonra ata" ile atanmamış kalır; kaybolan anahtar kabul edilmez. Atama, geçmişe
   "Yedek" yöntemiyle yazılır.

Zincir hatasında (502) eski bilet geçerli kalır; bilet bu arada başka bir işlemle
taşındıysa (409 `output_spent`) kart bunu söyler. Etkinlik detayında geçersiz bilet
"→ #12 yedeği" notuyla yedeğine bağlanır.

## Hata kurtarma ve yeniden deneme (PANEL-06)

- **Hangi hatalar yeniden denenir** (`src/api/retry.js`): yanıt hiç gelmediğinde
  (status 0), 502/504'te, `503 store_unavailable`'da ve `503 chain_outcome_unknown`'da.
  Reddedilen istekler (4xx, 500) yeniden denenmez.
- **Okumalar kendiliğinden tekrarlanır:** `createHttpApi` GET isteklerini geçici bir
  hatadan sonra en çok 3 kez gönderir (300 ms'den başlayıp iki katına çıkan bekleme).
  API `Retry-After` gönderdiyse o kadar beklenir (en çok 30 s). `retry: { attempts: 1 }`
  bunu kapatır.
- **Yazmalar hiçbir zaman kendiliğinden tekrarlanmaz.** Atama geçici bir hatayla
  başarısız olursa panel `RetryNotice` gösterir ve "Aynı atamayı yinele" düğmesi
  *aynı* bileti *aynı* anahtarla yeniden gönderir; form bu arada değişmiş olsa da.
- **Sonucu bilinmeyen atama** (`chain_outcome_unknown`): API imzalı işlemi sakladı.
  Panel bunu açıkça söyler ("bilet iki kez atanmaz") ve `Retry-After` dolunca
  isteği kendisi yineler. Geri sayım uyarı bölgesinin dışındadır, böylece ekran
  okuyucu her saniyeyi okumaz. "Şimdi dene" beklemeyi atlar, "Bekleme" geri
  sayımı durdurur. `assignment_pending` (başka anahtara bekleyen atama) ayrı bir
  metinle açıklanır.
- **Toplu atama:** sonucu bilinmeyen satır işaretlenir (`data-state="unknown"`) ve
  bileti başka bir satıra verilmez. Çalışma sürer; Oxigraph kapalıysa
  (`store_unavailable`) durur. Düğme "Kalan N satırı yeniden dene" olur; atanmış
  satırlar yeniden gönderilmez, sonucu bilinmeyenler aynı biletle gönderilir.
- Bilet ve etkinlik listesi alınamazsa "Tekrar dene" düğmesi vardır.
- Testler: `tests/panel/retry.test.jsx`.

## Süzgeçler, boş ve hata durumları (PANEL-09)

**Etkinlikler**: "Ara" kutusu adı ya da kimliği arar; her kelime eşleşmelidir ve
Türkçe büyük/küçük harf ile aksanlar önemsizdir ("senlig", "ŞENLİĞİ" ve
"Şenliği" aynı etkinliği bulur). "Tarih" süzgeci etkinliği bitiş saatine göre
**Yaklaşan** (sürmekte olan dahil) ya da **Geçmiş** sayar; "Durum" süzgeci
sayılarıyla durumları listeler. Süzgeçler birlikte uygulanır; "N etkinlikten M
tanesi gösteriliyor." satırı ekran okuyucuya duyurulur ve "Süzgeçleri temizle (n)"
hepsini sıfırlar.

**Etkinlik detayı**: "Bilet ara" kutusu bilet numarasını (`#12` ya da `12`; yedek
bilet, etiketindeki gibi asıl biletin numarasıyla), bilet kimliğinin ya da güncel
çıktının bir parçasını (en az 4 karakter) ya da sahibin anahtarını bulur. Durum
düğmeleri aramanın sonucunu sayar ve aramayla birlikte uygulanır; "Süzgeci temizle"
ikisini de sıfırlar. Etkinlik değişince arama ve süzgeç sıfırlanır.

**Boş durumlar**: henüz hiç etkinlik yoksa formla oluşturma önerisi; yükleme ya
da hata sırasında bu öneri gösterilmez. Süzgeçlere uyan etkinlik/bilet yoksa ne
yapılacağı yazılır. Mint edilmiş ama bileti henüz görünmeyen etkinlikte ("Mint
işlemi henüz onaylanmamış olabilir") arama ve süzgeçler gizlenir.

**Hata durumları**: ilk yükleme başarısızsa "Etkinlikler alınamadı." /
"Biletler alınamadı." ve "Tekrar dene". Daha önce yüklenmiş veri varken yenileme
başarısız olursa veri ekranda kalır, uyarı "Liste yenilenemedi; son alınan liste
gösteriliyor." / "Biletler yenilenemedi." der ve gösterilen verinin saatini verir;
süzgeçler ve arama korunur.

Kod: `src/events/filters.js`, `EventList.jsx`, `EventDetail.jsx`. Testler:
`tests/panel/filters.test.jsx`.

## Ağ uzlaşısı ve düzen düzeltmeleri (PANEL-17)

"Ağ" kartı artık API düğümünün eşlerini de gösteriyor: her düğüm, o düğümle
eşitlediği son blok ve kulüp düğümüyle aynı uçta olup olmadığı ("aynı uçta",
"N blok geride", "eşitleniyor"). Üstteki özet "3/4 düğüm aynı blokta · 118" der.
Veri `GET /chain/status` yanıtındaki `peer_tips` alanından gelir (API-16); yerel
ağda her düğüm adını user agent yorumunda taşır (CHAIN-16). Aynı düğüme giden iki
bağlantı (giden ve gelen) bir kez sayılır. Eşi olmayan mock zincirde bölüm görünmez.

Demo karelerinden çıkan düzeltmeler:

- Bir alanın yanındaki "Yenile" butonu satırın yüksekliğine uzamıyor; alanın
  tabanına hizalanıyor.
- CSV kutusu kenarlıklarıyla birlikte sütuna sığıyor (`box-sizing`).
- Dosya seçici butonu ikincil buton gibi görünüyor.
- Mint adımları numara ve ✓ yerine, biten adımda dolan bir noktayla gösteriliyor;
  ekran okuyucu "Tamamlandı:" önekini duyar.

## Bloğun içi (PANEL-18)

"Ağ" kartındaki blok şeridinde her blok tıklanabilir. Tıklanan blok kulüp
düğümünün REST arayüzünden okunur ve altında açılır:

- Hash, önceki bloğun hash'i, zamanı ve Merkle kökü.
- Bloktaki her işlem. İlki "Coinbase · blok ödülü", mint işlemleri
  "Mint · etkinlik adı" etiketiyle ve turuncu bir kenarla gösterilir.
- Panelin işlemlerden yeniden hesapladığı kök. Başlıkla aynıysa "Kök panelde
  N işlemden yeniden hesaplandı, başlıkla aynı" yazar, değilse uyarır.

Aynı bloğa yeniden tıklamak ya da "Kapat" bölümü kapatır. Kulüp düğümüne
bağlantı yoksa (`nodeRest` verilmediyse) bloklar tıklanmaz.

## İş kanıtı (PANEL-19)

Açılan bloğun başlığı panelde yeniden hashlenir. Panel, alanların bloğun
hash'ini verdiğini ve bu hash'in `bits`'in kodladığı hedefin altında kaldığını
denetler. Kökün altında ikinci bir satır çıkar: "Başlık panelde hashlendi: hash,
207fffff hedefinin altında · nonce 2". Tutmazsa "Başlık alanları bildirilen
hash'e uymuyor" ya da "Hash hedefin üstünde: iş kanıtı yok" yazar ve uyarı
rengine döner. Bilgi listesinde "Hedef (bits)" ve nonce da gösterilir.

## Zincir dalları (PANEL-20)

"Ağ" kartı, uzlaşı satırının altında API düğümünün bildiği dalları gösterir
(`GET /chain/status` → `chain_tips`). Tek dal varsa tek satır çıkar: "Tek
zincir: club düğümü başka bir dal görmedi". Yan dal varsa turuncu kenarlı bir
bölüm açılır. Her dalın uzunluğu, aktif zincirden ayrıldığı blok, hash'i ve
durumu listelenir:

| `status` | Metin |
| --- | --- |
| `valid-fork` | doğrulandı, düğüm bu daldan ayrıldı |
| `valid-headers` | başlıkları geçerli, blokları eksik |
| `headers-only` | yalnızca başlıklar |
| `invalid` | geçersiz, düğüm reddetti (kırmızı) |

Böylece bir yeniden düzenleme (reorg) sessizce geçmez. Bir mint işlemi terk
edilen bir daldaysa, organizatör bunu bu bölümden görür. `chain_tips`
göndermeyen eski bir API için bölüm hiç çıkmaz.

## Bilet kanıtı doğrula (PANEL-21)

"Ağ" kartının altındaki yeni kart, bir bilet sahibinin cüzdandan indirdiği
kanıt dosyasını (WALLET-21) denetler. Dosya hiçbir yere gönderilmez:

1. Panel Merkle yolunu, blok başlığının iş kanıtını ve üstteki başlıkların
   bağlarını dosyanın kendisinden denetler (MODEL-20 `verifyBundle`). Geçerliyse
   "Kanıt geçerli: İşlem blok 116 içinde, üstünde 2 blok daha (3 onay) · 1
   adımlık Merkle yolu" yazar; değilse neyin tutmadığını söyler.
2. Kanıt geçerliyse panel, kulüp düğümüne o yükseklikteki bloğu sorar. Aynı
   blok varsa "Kulüp düğümünün zincirinde de aynı blok · şimdi 5 onay" yazar.
   Başka bir blok varsa kanıtın terk edilmiş bir dalda olduğunu söyler.

Kenar çubuğunda "Kanıt" bağlantısı bu karta gider.

## Bekleyen işlemler (PANEL-22)

"Ağ" kartında blok şeridinin altında "Bekleyen işlemler (N)" düğmesi var.
Düğme, kulüp düğümünün mempool'unu açar (MODEL-21). Mempool yalnızca bölüm
açıkken okunur. Her işlem ücret oranı sırasıyla listelenir: ücret oranı
("2,0 sat/vB"), toplam ücret, boyut (vB) ve ne kadar süredir beklediği.
Başka bir bekleyen işleme bağlı işlemler bunu ayrıca belirtir. Panelin mint
işlemleri "Mint · etkinlik adı" etiketiyle ve turuncu kenarla gösterilir.
Böylece organizatör, blok bekleyen bir mint'i ve sıradaki bloğa girmek için ne
ödediğini görür.

## Merkle ağacı (PANEL-23)

Açılan bloğun işlemlerinin altında bloğun Merkle ağacı çizilir (SVG). Bir
işlemin köke giden yolu dolu turuncu kutularla gösterilir. Kanıtın taşıdığı
kardeş hash'ler turuncu çerçeveyle işaretlenir. Kutularda hash'in ilk dört
karakteri, başlıklarında (`<title>`) tamamı yazar. Başlangıçta bloğun ilk mint
işleminin yolu, mint yoksa coinbase'in yolu çizilir. Her işlemin yanındaki
"Merkle yolu" düğmesi (`aria-pressed`) çizilen yolu o işleme çevirir.

16 işlemden büyük bloklarda ağaç çizilmez. Bunun yerine yol seviye seviye
listelenir. Ağaç yalnızca yeniden hesaplanan kök başlıkla aynıysa çizilir.
