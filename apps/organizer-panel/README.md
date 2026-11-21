# apps/organizer-panel

Organizatör paneli (React 19 + Vite 6). Ortak bileşenler `@campus-tickets/ui`'den gelir.

```bash
npm run dev --workspace @campus-tickets/organizer-panel     # http://127.0.0.1:5173
npm run build --workspace @campus-tickets/organizer-panel
```

Testler `tests/panel/` altındadır.

## Bilet atama (PANEL-10)

"Bilet atama" kartı mint edilmiş bir etkinliğin atanmamış biletini alıcıya verir:

1. Etkinlik ve bilet seçilir (varsayılan: ilk atanmamış bilet).
2. Alıcının cüzdanındaki "Bilet anahtarı" QR'ı kamerayla okutulur ya da anahtar
   yapıştırılır. Kabul edilen biçim 02/03 ile başlayan 66 karakterlik sıkıştırılmış
   anahtardır; boşluk ve büyük harf temizlenir.
3. Ödeme sistem dışında (nakit, havale) alınır; görevli bunu onay kutusuyla teyit eder.
4. `POST /tickets/{id}/assign` çağrılır; kulüp tek başına imzalar.

Atama `listTickets` ve `assignTicket` çağrılarıyla yapılır (gerçek API ya da mock).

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

"Onayla…" ve "Reddet…" önce bir onay adımı açar. Onay
(`POST /transfers/{id}/approve`) kulübün ortak imzasıyla işlemi yayınlar ve geri
alınamaz; ret (`POST /transfers/{id}/reject`) bileti sahibinde bırakır. Başka bir
organizatör önce karar verdiyse (409), bilet bu arada taşındıysa, kurallar artık
tutmuyorsa (422) ya da zincir işlemi yapılamadıysa (502, istek bayraklı kalır)
kart nedenini söyler ve listeyi yeniler.
