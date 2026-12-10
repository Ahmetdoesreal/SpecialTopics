# Kullanım kılavuzu

Campus Tickets dört uygulamadan oluşur. Hepsi aynı API'yi ve aynı Bitcoin
zincirini (yerelde regtest) kullanır:

| Uygulama | Kim kullanır | Ne yapar | Geliştirme portu |
|---|---|---|---|
| [Organizatör paneli](#1-organizatör-paneli) | Kulüp / organizatör | Etkinlik açar, bilet basar (mint), alıcılara atar, devirleri onaylar, zinciri izler | 5173 |
| [Cüzdan](#2-cüzdan) | Bilet sahibi | Biletleri tutar, kanıtı doğrular, kapıda gösterir, bileti devreder | 5175 |
| [Kapı tarayıcı](#3-kapı-tarayıcı) | Kapı görevlisi | Cüzdanın QR'ını okur, bileti zincirde doğrular, girişi kaydeder | 5174 |
| [Raporlar](#4-raporlar) | Organizatör | Etkinlik başına bilet, giriş ve devir raporları | 5176 |

Bu sayfadaki bütün ekran görüntüleri, yerel 4 düğümlü ağda baştan sona
yürütülen tek bir senaryodan alındı: "Bahar Konseri" etkinliği açılır, 4 bilet
basılır, ikisi bir alıcıya atanır, biri başka bir cüzdana devredilir, diğeri
kapıdan geçer.

İçindekiler

- [0. Kurulum](#0-kurulum)
- [1. Organizatör paneli](#1-organizatör-paneli)
- [2. Cüzdan](#2-cüzdan)
- [3. Kapı tarayıcı](#3-kapı-tarayıcı)
- [4. Raporlar](#4-raporlar)
- [5. Uçtan uca akış özeti](#5-uçtan-uca-akış-özeti)
- [6. Sık karşılaşılan uyarılar](#6-sık-karşılaşılan-uyarılar)

---

## 0. Kurulum

İki yol var:

- **A. Docker:** API, Oxigraph ve tek bir regtest düğümünü tek komutla kurar.
  API'yi denemek için en kısa yoldur.
- **B. Yerel ağ ve uygulamalar:** dört düğümlü yerel ağ, API ve dört arayüz.
  Bu sayfadaki senaryonun tamamı (mint, devir, kapı) bu kurulumla çalışır.

### Gereksinimler

| Araç | Sürüm | Hangi yol |
|---|---|---|
| Docker Engine + Compose | 24+ | A |
| Python + [uv](https://docs.astral.sh/uv/) | 3.12.10 / 0.7.3 | B |
| Node.js + npm | 22.14.0 / 10.9.2 | B |
| Bitcoin Core (`bitcoind`) | 29.0 | B (yerel ağ) |
| Chrome ya da Chromium | güncel | arayüzler (kamera için) |

### A. Docker ile

```bash
docker/setup.sh --release v1.0.1
```

Betik ne yapar:

1. Yayınlanmış imajları indirir (`--release` vermezseniz imajları bu
   checkout'tan derler).
2. `docker/.env` dosyasını yazar: rastgele RPC bilgileri ve anahtar özetleri.
3. **Organizatör** ve **kapı** anahtarlarını bir kez ekrana yazar; ayrıca
   `docker/.secrets/tokens` dosyasında saklar. API yalnızca SHA-256 özetlerini
   tutar.

API `http://127.0.0.1:8000` adresinde açılır. Kontrol etmek için:

```bash
curl http://127.0.0.1:8000/events
```

Diğer komutlar:

```bash
docker/setup.sh --status
```

```bash
docker/setup.sh --down
```

```bash
docker/setup.sh --reset --yes
```

`--status` neyin çalıştığını ve adresleri gösterir. `--down` yığını durdurur;
veri kalır. `--reset --yes` veri hacimlerini de siler. Portlar doluysa
`CAMPUS_TICKETS_API_PORT`, `CAMPUS_TICKETS_OXIGRAPH_PORT` ve
`CAMPUS_TICKETS_BITCOIND_PORT` ile değiştirin. Ayrıntılar:
[docker/README.md](../../docker/README.md).

Arayüzleri bu API'ye bağlamak için B yolunun 4. adımını uygulayın; arayüzler
varsayılan olarak `127.0.0.1:8000` adresine bağlanır.

### B. Yerel ağ, API ve arayüzler

**1. Bağımlılıklar:**

```bash
uv sync --frozen && npm ci
```

**2. Yerel ağ.** Bu komut dört düğümü başlatır (club, campus, gate-north,
gate-south), kulüp cüzdanını fonlar ve her 15 saniyede bir blok üretir:

```bash
uv run python -m campus_tickets_chain.localnet up --fresh --block-interval 15
```

`bitcoind` PATH'te değilse `--bitcoind /yol/bitcoind` verin. Ağ, API'nin
ihtiyaç duyduğu düğüm ve cüzdan bilgilerini `.localnet/api.env` dosyasına
yazar. Durumu görmek için `localnet status`, durdurmak için `localnet down`
kullanın.

**3. Cihaz anahtarları ve API.** Her cihaz için bir anahtar üretin:

```bash
uv run python -m campus_tickets_api.auth new organizer panel-1
```

```bash
uv run python -m campus_tickets_api.auth new gate north-1
```

Her komut iki satır yazar. `token:` satırını cihaza verin; panelde ya da kapı
ayarlarında girilir. `entry:` satırlarını virgülle birleştirip API'yi
başlatın:

```bash
set -a; . .localnet/api.env; set +a
CAMPUS_TICKETS_API_TOKENS="organizer:panel-1:…,gate:north-1:…" \
  uv run uvicorn campus_tickets_api.app:app --host 127.0.0.1 --port 8000
```

**4. Arayüzler.** Her uygulamayı ayrı bir terminalde başlatın:

```bash
cd apps/organizer-panel && npx vite
```

```bash
cd apps/wallet && npx vite
```

```bash
cd apps/gate-scanner && npx vite
```

```bash
cd apps/reports && npx vite
```

Adresler: panel <http://127.0.0.1:5173>, kapı <http://127.0.0.1:5174>,
cüzdan <http://127.0.0.1:5175>, raporlar <http://127.0.0.1:5176>. API başka
bir adresteyse panel ve raporlarda `CAMPUS_TICKETS_API_URL`, cüzdan ve kapıda
`CAMPUS_TICKETS_API` değişkenini verin. Örneğin:

```bash
CAMPUS_TICKETS_API=http://127.0.0.1:8765 npx vite
```

Raporlar uygulaması API olmadan da açılır: `VITE_CAMPUS_TICKETS_API=sample`
ile yerleşik örnek raporu gösterir.

**5. İlk adımlar:**

1. Panelde organizatör anahtarıyla giriş yapın; [1.1](#11-giriş)'den başlayın.
2. Cüzdanı telefonda ya da dar bir tarayıcı penceresinde açın.
3. Kapıyı tablette açın; kapı anahtarını [3.1](#31-kurulum)'deki gibi girin.

Kamera `localhost` / `127.0.0.1` üzerinde izin ister. Başka bir cihazdan
bağlanacaksanız HTTPS gerekir.

> Cüzdan deneme cüzdanıdır: yalnızca regtest/signet ile çalışır, gerçek
> bitcoin tutmaz. Ana ağ (mainnet) ile kullanmayın.

### Sorun giderme

| Belirti | Neden / çözüm |
|---|---|
| Panel "Anahtar reddedildi" diyor | API'yi başlatırken verilen `CAMPUS_TICKETS_API_TOKENS` bu anahtarın `entry:` satırını içermiyor. |
| Mint son aşamada ("Biletler zincirde onaylandı" gelmeden) kalıyor | Blok üretilmiyor: `localnet up` komutuna `--block-interval` verin. Docker yolundaki tek düğüm kendiliğinden blok üretmez. |
| Kapı "Kapı anahtarı reddedildi" diyor | Kapı adı, anahtarın üretildiği cihaz kimliğiyle (ör. `north-1`) aynı olmalı. |
| Port dolu | Vite'a `--port` verin; API için `--port` değiştirip uygulamalara yeni adresi bildirin. |

---

## 1. Organizatör paneli

### 1.1 Giriş

Panel, organizatör anahtarı olmadan hiçbir veri göstermez. `setup.sh`'nin
verdiği organizatör anahtarını yapıştırıp **Anahtarı kaydet**'e basın. Anahtar
yalnızca bu tarayıcı oturumunda tutulur.

![Organizatör anahtarı girişi](img/panel-token.png)

Girişten sonra sol menüde bütün bölümler görünür: Ağ, Kanıt, Yeni etkinlik,
Etkinlikler, Detay, Yeniden satış, Onay bekleyen, Mint, Atama, Kayıp bilet.

![Panel genel görünüm](img/panel-overview.png)

### 1.2 Ağ: düğümler, uzlaşı ve bloklar

**Ağ** kartı her düğümü (club, campus, gate-north, gate-south) ayrı ayrı sorar.
Kart şunları gösterir:

- her düğümün blok yüksekliğini ve uç blok hash'ini;
- düğümlerin aynı zincirde olup olmadığını ("4/4 düğüm aynı blokta");
- çatallanma olursa hangi düğümün ayrıldığını;
- son blokları bir şerit hâlinde. Bekleyen işlemler (mempool) şeridin solundadır.

![Ağ kartı](img/panel-network.png)

Bilet işlemi içeren bloklar şeritte işaretlidir. Bir bloğa tıklayınca **blok
ayrıntısı** açılır. Panel bu ekranda iki kontrolü kendisi yapar:

- **Merkle kökü:** bloktaki işlemlerden yeniden hesaplanır ve başlıktaki kökle
  karşılaştırılır.
- **Başlık hash'i:** hesaplanır ve iş kanıtı hedefinin (bits) altında olup
  olmadığına bakılır.

Bir işlemin yanındaki **Merkle yolu** düğmesi, o işlemden köke giden yolu ağaç
olarak çizer.

![Blok ayrıntısı ve Merkle ağacı](img/panel-block.png)

### 1.3 Yeni etkinlik

**Yeni etkinlik** formunda şu alanlar vardır: ad, mekân, başlangıç ve bitiş,
kapasite, fiyat, para birimi ve **yeniden satış üst sınırı**. Form hataları
alanın altında gösterir. Örneğin üst sınır bilet fiyatını aşamaz:

![Form hatası: üst sınır fiyatı aşamaz](img/panel-event-error.png)

Düzeltip **Etkinliği oluştur**'a basınca etkinlik taslak olarak kaydedilir:

![Etkinlik oluşturuldu](img/panel-event-created.png)

Etkinlik mint edilene kadar düzenlenebilir ve silinebilir.

### 1.4 Mint (bilet basma)

**Mint** kartında etkinliği seçin. Mint işleminden sonra etkinlik
düzenlenemez ve silinemez; bunu onaylayan kutuyu işaretleyip **Mint başlat**'a
basın.

![Mint başlangıcı](img/panel-mint-start.png)

İlerleme üç aşamada gösterilir: istek alındı, işlem ağa gönderildi, biletler
zincirde onaylandı.

![Mint sürüyor](img/panel-mint-progress.png)

Her bilet zincirde ayrı bir çıktıdır. Bilet çıktısı, kulübün anahtarıyla
kilitlenir.

![Mint tamamlandı](img/panel-mint-done.png)

### 1.5 Etkinlikler ve etkinlik detayı

**Etkinlikler** listesi ada göre arama, tarih ve durum süzgeçleri sunar.

![Etkinlik listesi](img/panel-events.png)

Bir etkinliğe tıklayınca **Detay** kartı dolar. Kartta şunlar bulunur:

- satılan, devredilen ve kullanılan bilet sayıları ile kapıdan geçiş oranı;
- bilet arama: numara, kimlik ya da sahip anahtarıyla;
- durum süzgeçleri: Satılan, Devredilen, Kullanılan, Atanmamış, Geçersiz;
- her biletin işlemi (kopyalanabilir txid);
- **İşlem geçmişini göster** düğmesi.

Görüntü, senaryonun sonundaki hâli gösteriyor: 2 bilet satılmış, 1'i devredilmiş,
1'i kapıdan geçmiş.

![Etkinlik detayı](img/panel-event-detail-after.png)

### 1.6 Yeniden satış kuralı

**Yeniden satış** kartı bir etkinliğin devir kurallarını belirler:

- üst sınır türü: sabit tutar ya da yüzde;
- en fazla devir sayısı.

Kural yalnızca **taslak** etkinliklerde değiştirilebilir; mint sonrası
kilitlenir. Kurala uymayan devir istekleri cüzdanda daha gönderilmeden
reddedilir (bkz. [2.7](#27-bileti-devretme)).

![Yeniden satış kuralı](img/panel-resale.png)

### 1.7 Bilet atama (satış)

Ödemeyi sistem dışında (nakit veya havale) aldıktan sonra **Atama** kartında
şu adımları izleyin:

1. Etkinliği ve bileti seçin.
2. Alıcının cüzdanındaki **Bilet anahtarı**nı yapıştırın ya da **QR okut** ile
   okutun.
3. Ödemeyi aldığınızı onaylayan kutuyu işaretleyin.
4. **Bilet #N ata**'ya basın.

![Bilet atama formu](img/panel-assign-form.png)

Aynı anahtara ikinci bir bilet verilecekse panel durur ve ayrıca onay ister.
Böylece aynı QR'ın yanlışlıkla iki kez okutulması yakalanır.

![Aynı anahtara ikinci bilet uyarısı](img/panel-assign2-same-key.png)

**Toplu atama (CSV)** için her satıra `alıcı_anahtarı[,bilet_numarası]`
yazın ya da bir CSV dosyası açın. Panel her satırı ayrı denetler: geçersiz
anahtarları ve aynı anahtarın tekrarını gösterir. Uyarılı satırlar ancak ayrı
bir onayla atanır. Dosyaya ad, e-posta ya da telefon yazmayın. Kartın altındaki
**Atama geçmişi** tablosu CSV olarak indirilebilir.

![Toplu atama ve atama geçmişi](img/panel-bulk.png)

### 1.8 Onay bekleyen devirler

Olağandışı görünen devirler, örneğin bilet bir saat içinde el değiştirdiyse,
zincire gönderilmeden önce organizatöre düşer. Kart şunları gösterir: devrin
kimden kime yapıldığı, fiyat, devir sırası ve işaretlenme nedeni.

![Onay bekleyen devir](img/panel-flagged.png)

**Onayla…** düğmesi bir onay penceresi açar. Onaylarsanız kulüp ortak imzayı
atar ve işlem yayınlanır. **Reddet…** ile bilet satıcıda kalır.

![Devir onayı](img/panel-flagged-confirm.png)

![Devir yayınlandı](img/panel-flagged-done.png)

### 1.9 Kayıp bilet (yeniden düzenleme)

Bir sahip cüzdanını kaybettiyse kimliğini ve bileti aldığını doğrulayın. Sonra
bilet numarasını ya da eski anahtarı girip yeni cüzdan anahtarını verin. Eski
bilet zincirde geçersiz kılınır ve aynı numarayla yeni sahibine basılır.

![Kayıp bilet](img/panel-lost.png)

### 1.10 Bilet kanıtı doğrulama

**Kanıt** kartı, bir cüzdandan indirilen `bilet-kaniti-….json` dosyasını
düğüme sormadan kendi başına doğrular:

- işlemden Merkle köküne giden yol;
- başlıkların iş kanıtı ve birbirine bağlı olup olmadıkları;
- kulüp düğümünün o çıktı için verdiği cevap.

![Kanıt dosyası doğrulama](img/panel-proof.png)

---

## 2. Cüzdan

Cüzdan telefon için tasarlanmıştır. Bütün anahtarlar cihazda üretilir ve
cihazda kalır.

### 2.1 Cüzdan oluşturma ya da geri yükleme

İlk açılışta iki seçenek vardır:

- **Cüzdan oluştur:** 12 kurtarma kelimesi üretir.
- **Kelimelerle geri yükle:** var olan kelimelerle cüzdanı geri getirir.

![Cüzdan kurulumu](img/wallet-setup.png)

Her iki durumda da 4–12 haneli bir **PIN** belirlenir. Kelimeler bu PIN ile
şifrelenerek cihazda saklanır. Yeni cüzdanda kelimeleri kâğıda yazmanız ve
sırasıyla doğrulamanız istenir. Yedek doğrulanana kadar ekranın üstünde
hatırlatma görünür.

![Kelimelerle geri yükleme](img/wallet-restore.png)

### 2.2 Ana ekran ve bilet anahtarı

Ana ekranda yukarıdan aşağıya şunlar bulunur: **Biletlerim**, **Bilet al**,
**Satıcının kanıtı** ve **Bilet anahtarınız**.

![Cüzdan ana ekranı](img/wallet-home.png)

Bilet alırken bu QR'ı organizatöre ya da satıcıya okutun. Bilet bu anahtara
bağlanır. **Anahtarı kopyala** ile metin olarak da paylaşabilirsiniz.

![Bilet anahtarı](img/wallet-key.png)

### 2.3 Bilet kartı

Her bilet kartında şunlar görünür:

- etkinlik, tarih, yer ve durum (Kullanılmamış, Kullanıldı…);
- zincirdeki çıktı ve onay sayısı;
- hangi düğümün sorulduğu ve ikinci bir düğümün aynı cevabı verip vermediği.

Düğmeler: **Kapıda göster**, **Devret** ve **Geçmişi göster**.

![Bilet kartı](img/wallet-ticket.png)

### 2.4 Kendin doğrula

**Kendin doğrula** bölümü, biletin zincirde olduğunu cüzdanın kendisinin
hesapladığını gösterir:

- Merkle yolu, işlemi blok başlığına bağlar;
- başlıklar cihazda hashlenir; iş kanıtı ve birbirine bağlılık kontrol edilir;
- Merkle kökü cihazda yeniden hesaplanır;
- kilit türü (P2WSH: sizin ve kulübün anahtarı), betik ve değer gösterilir;
- **Komutu kopyala** başka bir düğümde aynı çıktıyı sormak için
  `bitcoin-cli gettxout …` komutunu verir.

![Kendin doğrula](img/wallet-verify.png)

**Kanıtı indir**, kanıtı bir JSON dosyası olarak kaydeder. Düğümü olmayan biri
de bu dosyayı doğrulayabilir (bkz. [1.10](#110-bilet-kanıtı-doğrulama)).

**QR olarak göster** aynı kanıtı tek bir QR kodunda gösterir. Kod `CTP1:`
önekini taşır ve en fazla 3 üst başlık içerir. Alıcı bu QR'ı kendi
cüzdanındaki "Satıcının kanıtı" bölümünden okutur; dosya göndermeye gerek
kalmaz.

![Kanıt QR'ı](img/wallet-proof-qr.png)

### 2.5 Satıcının kanıtını kontrol etme (alıcı)

İkinci el bilet alırken ödemeden önce satıcıdan kanıtı isteyin.
**Satıcının kanıtı** bölümüne kanıt dosyasını (.json) yükleyin ya da **Kanıt
QR'ını okut** ile satıcının ekranını okutun. Cüzdan kanıtı cihazda doğrular,
ardından biletin hâlâ harcanmamış olduğunu kendi düğümüne sorar.

![Satıcının kanıtı doğrulandı](img/wallet-seller-proof.png)

### 2.6 Kapıda gösterme

1. Bilet kartında **Kapıda göster**'e basın. Kamera açılır.
2. Kapı ekranındaki QR'ı okutun.
3. Cüzdan bileti imzalayan bir **giriş yanıtı QR'ı** üretir. Yanıtın kısa bir
   geçerlilik süresi vardır ve süresi ekranda sayılır.
4. Bu QR'ı kapının kamerasına gösterin.

![Giriş yanıtı QR'ı](img/wallet-gate-answer.png)

Girişten sonra bilet **Kullanıldı** olarak işaretlenir. Kullanılmış bilet
koleksiyonda hatıra olarak kalır.

![Kullanılmış bilet](img/wallet-used.png)

**Geçmişi göster**, biletin zincirdeki hareketlerini sıralar: basım, atama ve
devirler.

![Bilet geçmişi](img/wallet-history.png)

### 2.7 Bileti devretme

1. Bilet kartında **Devret**'e basın.
2. Alıcının cüzdan anahtarını yapıştırın ya da **Alıcının QR'ını okut** ile
   okutun.
3. Fiyatı girin. Hediye için 0 yazın.
4. **Devir isteği gönder**'e basın.

Ödeme sistem dışında yapılır. Bilet sahibi değişince ödeme geri alınamaz;
parayı almadan devretmeyin.

Cüzdan yeniden satış kuralını göndermeden önce denetler. Örneğin üst sınırı
aşan fiyat hemen reddedilir:

![Üst sınırı aşan fiyat](img/wallet-transfer-error.png)

Geçerli bir istek imzalanıp gönderilir. Ekranda bir **devir kodu** (ve QR'ı)
çıkar; alıcı devri bu kodla izler. Devir olağandışı görünürse organizatör
onayına düşer (bkz. [1.8](#18-onay-bekleyen-devirler)). Onaylanana kadar bilet
satıcıda kalır.

![Devir isteği gönderildi](img/wallet-transfer-sent.png)

### 2.8 Bilet alma ve devri izleme (alıcı)

Satıcıya **Bilet anahtarınızı** verin. Satıcının verdiği devir kodunu **Bilet
al** bölümüne yapıştırıp **Devri takip et**'e basın.

![Bilet al](img/wallet-receive.png)

Devir kartı dört aşamayı gösterir:

1. satıcının imzası;
2. organizatör onayı;
3. zincire gönderim;
4. blokta onay.

Kart kendiliğinden yenilenir; **Şimdi yenile** ile elle de yenileyebilirsiniz.
Blokta onaylanınca bilet "Biletlerim" listesine düşer.

![Gelen devir](img/wallet-incoming.png)

### 2.9 Diğer özellikler

- **Koleksiyonu paylaş:** kullanılmış ve geçmiş biletleri bir dosya olarak
  paylaşır ya da indirir.
- **Çevrimdışı:** son görülen biletler cihazda önbelleklenir. Bağlantı yokken
  bilet kapıda gösterilebilir; devir için bağlantı gerekir.
- **Kilit:** cüzdan bir süre sonra kilitlenir ve PIN ile açılır.
- **PIN'i unuttum:** cüzdanı bu cihazdan siler. Biletler kurtarma kelimeleriyle
  geri yüklenir.

---

## 3. Kapı tarayıcı

Kapı tarayıcı tablet için tasarlanmıştır.

### 3.1 Kurulum

**Kapı ayarları**'na şunları girin:

- etkinlik kimliği (panelde etkinlik detayında görünür);
- kapı adı;
- kapı anahtarı (`setup.sh`'nin verdiği kapı anahtarı).

**Kaydet**'e basın.

![Kapı ayarları](img/gate-settings.png)

### 3.2 Ana ekran

Ana ekranda şunlar bulunur:

- **Düğüm rozetleri:** kapının sorduğu düğümler (gate-north, gate-south) ve
  aynı zincirde olup olmadıkları.
- **Kapı QR'ı:** cüzdanın okuttuğu, kısa ömürlü bir giriş isteği (challenge).
  **Yeni QR** ile yenilenir.
- **Ses açık/kapalı**, **Titreşim açık/kapalı**, **Sürekli tarama**: sonuç
  bildirimi ve tarama davranışı.
- **Zamanlama ölçümü:** her okutmanın aşama aşama süresini kaydeder.
- **Kamerayı aç**, **Giriş sayacı** ve **Çevrimdışı bilet listesi**.

![Kapı ana ekranı](img/gate-home.png)

### 3.3 Çevrimdışı bilet listesi

**Bilet listesini indir**, etkinliğin geçerli biletlerini blok yüksekliğiyle
birlikte cihaza alır. Bağlantı koparsa kapı bu listeyle çalışmaya devam eder.
**Listeyi yenile** ile güncelleyin.

![Çevrimdışı bilet listesi](img/gate-offline-list.png)

### 3.4 Okutma ve sonuç

Kamerayı açın. Cüzdan kapı QR'ını okuttuktan sonra kendi giriş yanıtını
gösterir; bu yanıtı kameraya tutun. Kapı şunları kontrol eder:

- yanıtın imzası ve süresi;
- biletin zincirde harcanmamış olması (kapının kendi düğümünden);
- iş kanıtı: başlıkların cihazda hashlenmesi;
- **ikinci bir düğümün** aynı cevabı verip vermediği.

Sonuç tam ekran gösterilir. Altındaki satırlar zincir doğrulamasının
ayrıntısını verir: düğüm, blok, onay sayısı, iş kanıtı ve ikinci düğüm.

![Giriş onaylandı](img/gate-accepted.png)

Aynı yanıt ikinci kez okutulursa giriş reddedilir. Her giriş yanıtı tek
kullanımlıktır; yeniden giriş için cüzdan yeni bir QR üretmelidir.

![Giriş reddedildi: yanıt zaten kullanıldı](img/gate-refused.png)

### 3.5 Giriş sayacı

**Giriş sayacı** toplam girişi, reddedilenleri ve son 15 dakikadaki girişleri
gösterir. Altında her okutmanın saati, bileti ve sonucu listelenir.
**Sayacı sıfırla…** yalnızca bu cihazdaki sayacı sıfırlar.

![Giriş sayacı](img/gate-counter.png)

---

## 4. Raporlar

Raporlar uygulaması organizatör anahtarıyla açılır (**Raporları aç**). Ana
ekranda şunlar bulunur:

- etkinlik sayısı, üretilen ve transfer edilen bilet sayıları, katılım oranı;
- **Etkinlik başına biletler** grafiği: üretilen, transfer edilen ve kullanılan.

Her grafiğin **Tablo** düğmesi aynı veriyi tablo olarak gösterir.

![Raporlar ana ekranı](img/reports-home.png)

Bir etkinliğin ayrıntısında şunlar bulunur:

- **Saatlik giriş:** Europe/Istanbul saatiyle.
- **Bilet hareketleri:** her biletin şimdiki sahibi, devir sayısı ve son
  fiyatı. **CSV olarak indir** ile dışa aktarılır; CSV'de fiyatlar kuruş
  cinsindendir.
- **Devir zinciri:** tablodan seçilen biletin düzenleyiciden bugünkü sahibine
  kadar bütün el değiştirmeleri.

![Etkinlik raporu](img/reports-event.png)

---

## 5. Uçtan uca akış özeti

```text
Panel: Yeni etkinlik ─► Mint ─► Atama (alıcının bilet anahtarına)
                                   │
Cüzdan A: bileti görür ─► Kendin doğrula / Kanıt (dosya ya da QR)
   │                                 │
   │ Devret (fiyat ≤ üst sınır)      └─► Cüzdan B: Satıcının kanıtı ✔
   ▼
Panel: Onay bekleyen ─► Onayla ─► zincire yayın ─► Cüzdan B: Devri takip et ✔
Cüzdan A: Kapıda göster ─► Kapı: QR okut ─► Giriş onaylandı (2 düğüm) ─► Raporlar
```

## 6. Sık karşılaşılan uyarılar

| Mesaj | Nerede | Anlamı / ne yapmalı |
|---|---|---|
| Yeniden satış üst sınırı fiyatı aşamaz | Panel · Yeni etkinlik | Üst sınırı bilet fiyatına eşit ya da daha düşük girin. |
| Bu anahtar bu etkinlikte zaten Bilet #N sahibi | Panel · Atama | Aynı QR iki kez okutulmuş olabilir. Alıcı gerçekten ikinci bilet aldıysa kutuyu işaretleyin. |
| En çok … TRY. Fiyat, etkinliğin yeniden satış üst sınırını aşıyor | Cüzdan · Devret | Fiyatı üst sınıra indirin. |
| Organizatör onayı bekleniyor | Cüzdan · Devret | Devir incelemeye düştü. Bilet onaylanana kadar sizde kalır. |
| Bu yanıt zaten kullanıldı. Yeni QR'ı okutun | Kapı | Cüzdan kapının yeni QR'ını okutup yeni bir yanıt üretmeli. |
| Kapı QR'ının süresi doldu | Cüzdan · Kapıda göster | Kapıda **Yeni QR**'a basın ve tekrar okutun. |
| Kamera kullanılamıyor | Her uygulama | Tarayıcıya kamera izni verin ya da anahtarı/kodu yapıştırın. |
