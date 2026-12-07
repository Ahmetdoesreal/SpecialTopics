# services/api

The only module that serves HTTP. Every endpoint follows `contracts/openapi.yaml`
(same paths, methods and `operationId`s); errors are RFC 9457
`application/problem+json` as in `contracts/schemas/error.schema.json`.

## v1 (API-01)

`/events` CRUD backed by an in-memory repository. Oxigraph and SHACL validation
replace it in v2 (`API-02`).

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/events` | sorted by `starts_at`, then `id` |
| `POST` | `/events` | `201` + `Location`; id is a slug of the name |
| `GET` | `/events/{event_id}` | `404` if missing |
| `PUT` | `/events/{event_id}` | full replace, only while `status` is `draft` (`409` otherwise) |
| `DELETE` | `/events/{event_id}` | only while `status` is `draft` |

Validation error codes match the organizer panel's mock API (`required`,
`unknown_field`, `invalid_date_time`, `ends_before_start`, `out_of_range`,
`invalid_money`, `invalid_currency`, `resale_cap_exceeds_price`, ...).

## Run

```bash
uv run uvicorn campus_tickets_api.app:app --reload
```

Interactive docs: http://localhost:8000/docs

## Gate (API-10)

| Method | Path | Notes |
| --- | --- | --- |
| `POST` | `/gate/challenge` | `{event_id, gate_id}` → `201` GateChallenge; nonce is 32 random bytes, lives 60 s (max 120; `CAMPUS_TICKETS_GATE_CHALLENGE_S` sets it, GATE-13) |
| `POST` | `/gate/verify` | GateResponse → `200` GateVerifyResult (`accepted` / `rejected` + `reason`) |

Verification follows `contracts/gate-message-v1.md` §6 exactly: version →
shape → expiry → nonce (issued here for the same event/gate/times, unused) →
current holder at the current outpoint (or `ticket_void`) → low-S signature over
the tagged digest → first use only (`already_used` returns `first_checkin_at`).
A nonce is burned as soon as it is matched, so it can never be tried twice.
A body without a valid `ticket_id` gets `422`, since a GateVerifyResult must name
the ticket. Challenges and tickets are in memory in v1; API-04 fills tickets.

## Mint and tickets (API-04)

| Method | Path | Notes |
| --- | --- | --- |
| `POST` | `/events/{event_id}/mint` | `202` MintJob; the chain work runs after the response. `409 event_not_draft` unless draft |
| `GET` | `/tickets` | filters `event_id`, `holder_pubkey`; `422` for malformed filters |
| `GET` | `/tickets/{ticket_id}` | `id` is the mint outpoint and never changes; `outpoint` is where the ticket is now |
| `POST` | `/tickets/{ticket_id}/assign` | `{holder_pubkey}`; `409 ticket_not_unassigned`; `502 chain_error` if the chain refuses |

v1 runs against `MockChain` (no bitcoind). Assignment locks the output until the
event's estimated end block plus 288 blocks (`contracts/bitcoin-params.json`).

## Transfer requests and resale rules (API-07)

`POST /tickets/{ticket_id}/transfers` with `{to_pubkey, price}` checks the rules in
`campus_tickets_api.rules` and stores a `pending` request (`201` TransferRequest).
Every broken rule is listed in a `422` with `code: rule_violation`:

| Rule | `errors[].code` | `field` |
| --- | --- | --- |
| price ≤ `resale_cap` (≤ original price) | `price_above_resale_cap`, `price_above_original` | `/price` |
| at most 3 transfers after the first assignment | `max_transfers_reached` | `""` |
| used (status `used` or `checked_in_at` set) | `ticket_used` | `""` |
| void / never assigned | `ticket_void`, `ticket_unassigned` | `""` |
| new key differs from the holder | `same_holder` | `/to_pubkey` |

A malformed body is `422 validation_failed`, a second pending request for the same
ticket is `409 transfer_pending`. In v1 the rules read the in-memory ticket state
written by assignment and the gate (API-10); v2 reads the Oxigraph store. The
request is completed by the signed PSBT (API-08, below).

## Device tokens and roles (API-13)

Organizer panels and gate devices each get their own bearer token. The API keeps
only `sha256(token)` with the device's role and id, read from
`CAMPUS_TICKETS_API_TOKENS` (`role:device_id:sha256hex`, comma or newline separated):

```bash
uv run python -m campus_tickets_api.auth new organizer panel-1   # prints token + entry
uv run python -m campus_tickets_api.auth new gate north-1
export CAMPUS_TICKETS_API_TOKENS="organizer:panel-1:<sha256>,gate:north-1:<sha256>"
uv run python -m campus_tickets_api.auth check                    # lists configured devices
```

| Role | Operations (`x-roles` in the contract) |
| --- | --- |
| `organizer` | `POST/PUT/DELETE /events…`, `POST /events/{id}/mint`, `POST /tickets/{id}/assign` |
| `gate` | `GET /events/{id}/gate-tickets`, `POST /gate/challenge`, `POST /gate/verify` |
| public | `GET /events…`, `GET /tickets…`, `POST /tickets/{id}/transfers` |

No token or an unknown token is `401 unauthorized` with `WWW-Authenticate: Bearer`;
the wrong role is `403 role_not_allowed`. A gate token only speaks for its own gate:
a challenge or response with another `gate_id` is `403 gate_mismatch`. With no
tokens configured every protected operation is `401` (no open default). To revoke a
device, remove its entry and restart the API.

## SHACL doğrulaması ve Oxigraph (API-02)

`POST /events` ve `PUT /events/{id}` iki aşamada doğrulanır:

1. **JSON** (`events/validation.py: check_event_json`): gövde nesne mi, bilinmeyen/eksik
   alan, tipler (`"300"` kapasite değildir), RFC 3339 tarih biçimi.
2. **SHACL** (`events/jsonld.py`): geçen alanlar `schema:MusicEvent` JSON-LD kaydına
   çevrilir ve pySHACL ile `packages/model` şekillerine (EventShape, ResaleRuleShape)
   karşı doğrulanır. Ad uzunluğu, kapasite aralığı, bitişin başlangıçtan sonra olması,
   fiyat/yeniden satış tavanı ≥ 0 ve tavan ≤ fiyat, para birimi kodu buradan gelir.

Her ihlal alanına eşlenir; kodlar panelinkilerle aynıdır, `message` şeklin `sh:message`'ıdır:

| SHACL yolu / bileşeni | `field` | `code` |
| --- | --- | --- |
| `schema:name` | `/name` | `invalid` |
| `schema:startDate` `sh:lessThan` | `/ends_at` | `ends_before_start` |
| `schema:maximumAttendeeCapacity` aralık | `/capacity` | `out_of_range` |
| `schema:price`, `ct:resaleCap` aralık | `/price`, `/resale_cap` | `invalid_money` |
| `ct:resaleCap` `sh:lessThanOrEquals` | `/resale_cap` | `resale_cap_exceeds_price` |
| `schema:priceCurrency` | `/currency` | `invalid_currency` |
| `sh:minCount` | ilgili alan | `required` |

Etkinlikler Oxigraph'ta, her biri kendi adlandırılmış grafında `schema:MusicEvent`
kaydı olarak tutulur (`events/oxigraph_repository.py`, DATA-02 `EventRepository`
üzerinden). Fiyatlar kuruş → TL ondalık (`25000` → `"250.00"^^xsd:decimal`);
durum ve mint txid `ct:lifecycleStatus`, `ct:mintTxid`'dir. Depo ortamdan seçilir:

| Ortam | Depo |
| --- | --- |
| `OXIGRAPH_URL=http://oxigraph:7878` | Oxigraph sunucusu, SPARQL 1.1 protokolü (`storage/sparql_http.py`) |
| `OXIGRAPH_PATH=/data/oxigraph` | gömülü, diskte (`TicketStore(path)`) |
| hiçbiri | gömülü, bellekte |

Sunucuya ulaşılamazsa etkinlik uçları `503 store_unavailable` döner. Yazmalar süreç içi
kilitle okunup yazılır: bir depoya tek API süreci yazmalıdır.

## Gerçek zincir, idempotent mint, bilet sayfaları ve kayıp bilet (API-05)

**Zincir.** `BITCOIND_RPC_URL` verilirse API `MockChain` yerine `BitcoindChain` kullanır:
`services/chain` kulüp cüzdanıyla mint eder (CHAIN-04), atamada taşıma PSBT'sini kurar ve
kulüp cüzdanı tek başına imzalayıp yayınlar (CHAIN-07), kayıp bilette yedek çıktı mint eder
(CHAIN-14). Her hata `ChainError` → `502 chain_error`.

| Değişken | Ne |
| --- | --- |
| `BITCOIND_RPC_URL` | düğüm, ör. `http://127.0.0.1:38332` (signet) |
| `BITCOIND_RPC_USER` / `BITCOIND_RPC_PASSWORD` ya da `BITCOIND_RPC_COOKIE` | kimlik |
| `CLUB_WALLET` | kulüp cüzdanı (varsayılan `club`) |
| `CLUB_PUBKEY` | kulüp anahtarı (zorunlu; mint çıktıları ve bilet script'i) |
| `CHAIN_FEE_RATE_SAT_VB`, `CHAIN_MIN_CONFIRMATIONS` | varsayılan 2 ve 1 |
| `CHAIN_NODE_NAME` | `/chain/status`'ta görünen düğüm adı (varsayılan `club`) |

**Yerel ağ ile.** `uv run python -m campus_tickets_chain.localnet up` dört düğümlü ağı
başlatır ve bu değişkenleri `.localnet/api.env`'e yazar (CHAIN-15):

```bash
set -a; . .localnet/api.env; set +a
uv run uvicorn campus_tickets_api.app:app --port 8000
```

**Ağ durumu (API-15).** `GET /chain/status` (anahtarsız) API'nin düğümünün ağını,
yüksekliğini, uç bloğunu, eş sayısını, mempool büyüklüğünü ve son 8 bloğu (en yenisi önce;
yükseklik, hash, zaman, işlem sayısı) döndürür. Panelin blok şeridi buradan çizilir. Mock
zincir tek düğüm ve sıfır eş bildirir; düğüm yanıt vermezse `502 chain_error`.

**İdempotent mint.** `POST /events/{id}/mint` isteğe bağlı `Idempotency-Key` başlığı alır
(1-128 görünür ASCII). Aynı anahtar etkinliğin işini (202) döndürür, 409 değil. Onay beklemesi
zaman aşımına uğrar ya da düğüm yanıt vermezse iş `broadcast`, etkinlik `minting` kalır; sonraki
istek **aynı txid**'yi beklemeye devam eder, ikinci bir mint yayınlanmaz. Düşen ya da çakışan
işlem eskisi gibi `failed` olur ve etkinlik taslağa döner. Mint ve atamalar PROV-O geçmişi
olarak depoya yazılır (DATA-04 `ProvenanceLog`).

**Bilet sayfaları.** `GET /tickets/{id}` içerik müzakerelidir (`Vary: Accept`):

| `Accept` | Yanıt |
| --- | --- |
| yok, `*/*`, `application/json` | `Ticket` + `history` (mint → atama → transferler; her çıktı, txid, sahip, zaman, `spent`) |
| `application/ld+json`, `text/turtle`, `application/n-triples` | biletin RDF belgesi (MODEL-07): güncel durum + PROV-O geçmişi |
| başka | `406 not_acceptable` |

IRI'ler de çözülür: `GET /ticket/{txid}:{vout}` ve `GET /tx/{txid}` RDF belgesi döner
(varsayılan JSON-LD). Belge biletin diğer 299 kardeşini içermez.

```bash
curl -H 'Accept: text/turtle' http://127.0.0.1:8000/ticket/<mint txid>:0
```

**Kayıp bilet.** `POST /tickets/{id}/reissue` (organizatör): yalnızca atanmış, kullanılmamış
bilet. Kulüp tek bir taze çıktı mint eder (atanmamış; sahibin yeni anahtarına normal atamayla
verilir). Eski bilet `void` olur (`replaced_by`), yenisi `replaces` taşır; kapı void bileti
reddeder. Depoya yazılanlar: yenisinin mint grafı ve `/void/{mint outpoint}` grafı (`ct:Void`
faaliyeti eski çıktıyı `prov:used`, eski bilet `ct:ticketStatus "void"` + `ct:replacedBy`,
yenisi `prov:wasRevisionOf`). 409 kodları: `ticket_not_assigned`, `ticket_used`, `ticket_void`,
`output_spent` (eski çıktı zincirde harcanmış).

## Kapı: zincirde sahiplik, tek kullanımlık nonce, giriş kaydı (API-11)

`/gate/verify` adımları (gate-message-v1 §6) artık API işçileri arasında ve zincire karşı da
tutar:

- **Nonce** (adım 4): varsayılan `StoredChallenges`, services/data `NonceStore` (DATA-08)
  üzerinden ortak depoda. Bir nonce yeniden başlatmada kaybolmaz ve hangi işçiye giderse
  gitsin bir kez kabul edilir. Her 64 challenge'da süresi çoktan dolmuş nonce'lar silinir.
- **Sahiplik** (adım 5): depodaki sahip/outpoint kontrolünden sonra zincire biletin güncel
  çıktısının harcanmadığı sorulur (`ChainClient.is_unspent`, `gettxout` mempool dahil).
  Harcanmışsa `not_holder`. Düğüm hızlı yanıt veremezse (`GATE_CHAIN_TIMEOUT_S`, varsayılan
  0,8 sn) deponun görüşü geçerlidir (UTXO senkronu, DATA-05): kapı bekletilmez.
- **Giriş** (adım 7): `CheckInLog` (DATA-07) depoya yazar; bilet başına tek kayıt, yarışan
  kapı/işçilerden biri kazanır, diğeri ilk girişin saatiyle `already_used` alır. Depoda geçmişi
  olmayan (doğrudan API deposuna eklenmiş) biletler bellek içi kayda düşer.
- **< 2 sn**: düğüm takılsa bile yanıt süresi zaman aşımıyla sınırlıdır; test asılı bir TCP
  ucuyla bunu ölçer (`tests/api/test_gate_store.py`).

## Rapor uçları (API-14)

Üç uç da yalnızca `organizer` token'ıyla çağrılır (yoksa 401, kapı token'ıyla 403).
Sayılar bellekteki bilet deposundan değil, store'daki RDF'ten (mint, hareket ve
giriş kayıtları) SPARQL ile gelir (`campus_tickets_data.TicketReport`).

| Uç | İçerik |
|---|---|
| `GET /reports/summary` | Her etkinlik (başlangıç sırasıyla) için `minted`, `transferred`, `used` (DATA-09) ve tüm etkinliklerin saatlik girişleri (UTC, DATA-10). Rapor ekranının okuduğu biçim. |
| `GET /reports/events/{id}?tz=Europe/Istanbul` | Tek etkinliğin sayıları ve kapı başına saatlik girişleri, istenen IANA saat diliminde (varsayılan UTC; bilinmeyen dilim 422). |
| `GET /reports/events/{id}/transfers` | Her biletin atama ve devirleri zincir sırasıyla: önceki/yeni sahip, txid, zaman, fiyat. |

Bilinmeyen etkinlik 404'tür; hiç bilet basılmamış etkinlik sıfır sayılarla döner.

## Devir PSBT'si, olağandışı geçmiş ve organizatör onayı (API-08)

Devir üç adımdır:

1. `POST /tickets/{id}/transfers` kuralları denetler (API-07) ve kulüp cüzdanı
   devir PSBT'sini kurar (CHAIN-07). Yanıttaki `psbt` sahibin imzalayacağı
   PSBT'dir, `txid` devrin işlemi (bilet `txid:0`'a geçer). Ücret girdileri bu
   devir için kilitli kalır. Zincir hatası 502'dir.
2. Cüzdan imzalı PSBT'yi `POST /transfers/{id}/psbt` ile `{psbt}` olarak gönderir
   (herkese açık uç; `GET /transfers/{id}` isteği ve durumunu verir). Zincir
   servisi PSBT'nin tam olarak bu devir olduğunu ve sahibin imzasının geçerli
   olduğunu yayınlamadan denetler (CHAIN-08). Bozuk ya da başka bir devrin
   PSBT'si `422 invalid_psbt`'dir; nedeni `errors[0].code`'dadır
   (`not_this_move`, `holder_signature_missing`, `bad_holder_signature`,
   `invalid_psbt`). Kurallar yeniden denetlenir; bilet bu arada taşındıysa
   `409 ticket_changed` döner.
3. Geçmiş olağansa kulüp ortak imzayı atar, işlemi yayınlar, bileti ve PROV-O
   geçmişini (fiyatla) günceller: `200`, durum `completed`. Olağandışıysa işlem
   yayınlanmaz, durum `flagged` olur (`202`) ve `flags` alanı dolar:

| Bayrak | Ne zaman |
| --- | --- |
| `rapid_resale` | Bilet son kez 1 saatten kısa süre önce taşındı |
| `bounce_back` | Yeni anahtar bu bileti daha önce tuttu (A → B → A) |
| `bulk_buyer` | Yeni anahtarın bu etkinlikte zaten 4 ya da daha çok bileti var |

Organizatör (`organizer` token'ı) bekleyenleri `GET /transfers?status=flagged`
ile görür. `POST /transfers/{id}/approve` saklanan imzalı PSBT'yi ortak imzalayıp
yayınlar; zincir hatasında istek `flagged` kalır. `POST /transfers/{id}/reject`
isteği `rejected` yapar, bilet sahibinde kalır ve kulüp cüzdanındaki ücret
girdilerinin kilidi açılır. Karar verilmiş ya da henüz `pending` olan istek
`409`'dur.

Gerçek zincirde (`BitcoindChain`) kulüp anahtarı cüzdanın tanımlayıcılarından bir
kez okunur (`ClubSigner.from_wallet`). Mock zincirde PSBT base64 JSON'dur;
`MockChain.sign_as_holder(psbt, pubkey)` cüzdanın imzasını taklit eder.

## Hatıra: kilitten sonra sahibin kendi harcaması (WALLET-14)

`GET /tickets/{id}/souvenir` (herkese açık) biletin CLTV yolunu anlatır: `lock_height`,
`tip_height`, `blocks_left`, `open`, `witness_script_hex` ve `released_txid`.
`POST /tickets/{id}/souvenir` cüzdanın imzaladığı işlemi (`tx_hex`) alır; kulüp imzası
gerekmez, yetki sahibin imzasıdır. Yayından önce `tickets/souvenir.py` denetler:

| Kod | Ne zaman |
| --- | --- |
| 409 `lock_not_open` | tip < `lock_height` |
| 409 `already_released` / `output_spent` | bilet zaten alınmış / çıktı başka işlemle harcanmış |
| 409 `ticket_void` / `ticket_not_assigned` / `no_lock_height` | sahibi ya da kilidi olmayan bilet |
| 422 `invalid_tx` → `errors[0].code` | `invalid_tx`, `not_this_ticket` (tek girdi, bu çıktı), `not_holder_only` (bu betiğin ELSE yolu), `bad_locktime` (`lock_height ≤ nLockTime ≤ tip`, final olmayan nSequence), `no_output` (çıktılar ≤ 1000 sat), `bad_signature` (BIP143, SIGHASH_ALL) |
| 502 `chain_error` | düğüm reddetti (`testmempoolaccept` sebebiyle) |

Başarıda bilete `released_txid` ve `released_at` yazılır; bu bilet artık devredilemez
(`ticket_released`). Zincir istemcileri bunun için `club_pubkey` ve `broadcast(tx_hex)`
sunar; mock zincirin kulüp anahtarı sabit bir test anahtarıdır (`MOCK_CLUB_PUBKEY`).

## Sayfalama, girdi sınırları ve hata kodları (API-03)

- `GET /events`, `/tickets`, `/transfers`: `limit` (1–500, varsayılan 100) ve
  `cursor`; yanıtta `X-Total-Count` ve devamı varsa `Link: <?...>; rel="next"`.
  Gövde biçimi değişmedi; panel ve cüzdan istemcileri sonraki bağlantıları izleyip
  bütün listeyi okur (`paging.py`). İmleç, son öğenin sıralama anahtarıdır; araya
  eklenen öğe sayfaları kaydırmaz.
- `limits.py` (ASGI ara katmanı), yol işlenmeden önce: gövde ≤ 64 KiB (`413`),
  yol + sorgu ≤ 2048 bayt (`414`), gövde JSON olarak bildirilmeli (`415`), JSON en
  çok 32 düzey (`422` / `too_deep`).
- `problems.ERROR_CODES`: her üst düzey `code` tek bir HTTP durumuna sahiptir;
  beklenmeyen hatalar ayrıntısız `500 internal_error` olur, `405` yanıtı yolun bütün
  yöntemlerini `Allow` başlığında verir. Tam tablo `contracts/README.md`'de;
  `tests/api/test_error_codes.py` katalogu kaynak koda, sözleşmeye ve gerçek
  yanıtlara karşı denetler.

## Zaman aşımı, yeniden deneme ve yarıda kalan işler (API-06)

- **Yeniden deneme politikası** (`retry.py`): üstel bekleme (0,1 s'den başlar, en çok
  1 s), tam jitter, en çok 3 deneme ve ilk denemeden itibaren 5 s'lik üst sınır.
  Yalnız yinelenmesi güvenli çağrılar yinelenir.
- **Oxigraph** (`SparqlHttpStore`): her isteğin `OXIGRAPH_TIMEOUT_S` (10) saniyesi
  vardır. Sorgular ulaşılamama, zaman aşımı ve 502/503/504'te yinelenir
  (`OXIGRAPH_ATTEMPTS`, 3). Güncellemeler yalnız bağlantı reddedildiğinde yinelenir
  (sunucu isteği hiç görmedi). Zaman aşımına uğrayan bir güncelleme uygulanmış
  olabilir: yinelenmez, bildirilir. Geçici bir kesintide 503 `store_unavailable`
  yanıtı `Retry-After: 2` taşır.
- **bitcoind** (`BitcoindChain`): salt okunur çağrılar (`getblockcount`,
  `gettransaction`) düğüme ulaşılamadığında yinelenir (`BITCOIND_ATTEMPTS`, 3).
  İmzalı bir işlemin gönderimi de yinelenir: aynı işlem iki kez gönderilse de tek
  işlemdir, "zaten zincirde" (-27) gönderilmiş sayılır. Kapının `is_unspent`
  sorgusu yinelenmez; kapının kendi kısa süresi vardır.
- **Sonucu bilinmeyen atama:** düğüm imzalı hamleyi aldı ama yanıt vermediyse API
  `503 chain_outcome_unknown` (`Retry-After: 5`) döner ve imzalı işlemi bilet için
  saklar (`PendingAssignments`). Hamlenin ücret girdileri kilitli kalır. Aynı istek
  yinelendiğinde *aynı* işlem yeniden gönderilir ve bilet yazılır; bilet çıktısını
  ikinci bir yoldan harcayacak yeni bir hamle kurulmaz. Kilit yüksekliği ilk
  hamleninkidir. Bu sırada bileti başka bir anahtara atama isteği `409
  assignment_pending` alır. Düğüm saklanan hamleyi reddederse (bir girdisi başka
  yerde harcandı) girdileri serbest bırakılır ve yeni bir hamle kurulur.
- **Geçmiş yazılamadı:** zincir hamlesi olduysa istek başarısız sayılmaz. Yoksa
  çağıran, zaten yapılmış bir hamleyi yinelemeye çalışırdı. PROV-O yazımı
  `HistoryBacklog`'a girer ve sonraki hamleden önce (ya da `flush` ile) sırayla
  yazılır. `record_move` idempotenttir: yanıtı kaybolmuş ama uygulanmış bir yazım
  ikilenmez.
- Testler: `tests/api/test_retries.py` (politika ve depo) ve
  `tests/api/test_partial_failures.py`. İkincisi sahte zincir, betikli düğüm ve
  regtest üzerinde çalışır; regtest'te yanıt kaybolmuş, ister düğüme ulaşmış ister
  ulaşmamış bir atama tek bir hamleyle biter.
- Sınır: devir tamamlama (`complete_transfer`) henüz bu kurtarmayı kullanmıyor.
  Yanıtı kaybolan bir devir 502 döner ve devir isteği `pending` kalır.

## Sınır durumları için property-based testler (API-09)

Devir kuralları [Hypothesis](https://hypothesis.readthedocs.io/) (6.155.1, dev
bağımlılığı) ile üretilen binlerce durumda denenir. Örnekler kenarlara ağırlık
verir:

- tavan fiyatına **eşit fiyat**, ilk fiyata eşit fiyat, tavanı ilk fiyata eşit
  etkinlik, bir eksik ve bir fazla;
- **3. devir** (geçer) ve 4. devir (`max_transfers_reached`);
- **eşzamanlı istekler**.

| Test | Ne gösterir |
| --- | --- |
| `tests/api/test_rules_properties.py` | `check_transfer` kuralları sözleşmeden yeniden yazılmış bir kahinle (oracle) aynı kodları aynı sırada verir. Kontrol saftır, tek fiyat şikâyeti verir. Bir fiyat geçiyorsa daha düşüğü de geçer. Bilet, sahibine "devredilemez". Rastgele JSON gövdeleri `POST /tickets/{id}/transfers` için 201/409/422 alır, asla 500 almaz. |
| `tests/api/test_transfer_state_machine.py` | Rastgele devir geçmişleri HTTP API üzerinden yürütülür: istek, sahibin ya da başkasının imzası, işaretli devri onay/ret, tamamlanmış devri yeniden imzalama, zaman geçmesi. Her adımda API bir modelle karşılaştırılır: sahip, devir sayısı (≤ 3), geçmiş ve fiyatlar, bilet başına en çok bir açık istek. Ücret girdileri yalnızca açık istekler için kilitlidir. |
| `tests/api/test_transfer_concurrency_properties.py` | Bir bariyerle aynı anda bırakılan 2–8 istemci: tek bilete birçok devir isteği (bir tanesi oluşur, geçersizler tek başlarına alacakları 422'yi alır), aynı imzalı PSBT'nin defalarca gönderilmesi (bilet bir kez taşınır), onay ve retin yarışı (tek karar kazanır), 3. devrin yarışı ve ardından 4.'nün reddi, tek biletin birçok anahtara atanması. Farklı biletlere istekler birbirini beklemez. |

Profiller `tests/api/conftest.py` içindedir:

- `default`: yerelde 60 rastgele örnek.
- `ci`: aynı örnekler, örnek veritabanı yok, kırmızı derleme yeniden
  üretilebilir; `CI` ortam değişkeni varsa kendiliğinden seçilir.
- `thorough`: 1000 örnek, yerelde hata avlamak için.

```bash
HYPOTHESIS_PROFILE=thorough uv run pytest tests/api/test_rules_properties.py
uv run pytest tests/api/test_transfer_state_machine.py --hypothesis-show-statistics
```

İstatistikler, kenarlara ne sıklıkla varıldığını gösterir: "a third transfer
completed", "a fourth transfer was refused", "a price equal to the cap was
accepted". Testlerin hata yakaladığı, kuralları bilerek bozarak denendi:
tavanı bir artırmak, sayaç sınırını `>` yapmak ve PSBT kilidini kaldırmak. Üçü de
kırmızıya döner.

## Çevrimdışı girişlerin senkronu (API-12)

Ağ koptuğunda kapı biletleri offline listeyle (gate-message-v1 §8) kabul eder ve girişleri
kuyruğa yazar. Ağ dönünce kuyruk `POST /gate/sync` ile gönderilir (şema:
`contracts/schemas/gate-sync*.schema.json`). İstekte en çok 500 giriş olur; her giriş için,
istekteki sırayla, bir sonuç döner ve yanıtta `summary` sayıları bulunur.

- **Her giriş kendi anına göre denetlenir.** İmza, o anda biletin sahibi olan anahtarla
  doğrulanır (`provenance.held_at`). Sonradan devredilmiş biletin eski girişi geçerlidir;
  devirden önce yeni sahibin imzası `not_holder` alır.
- **İlk giriş kazanır.** Girişler `checked_in_at` sırasıyla işlenir. Daha önce kaydedilmiş
  (çevrimiçi ya da başka kapıdan gelmiş) bir girişten erken olan çevrimdışı giriş onun
  yerini alır; sonuçta `superseded` eski kaydı (kapı ve saat) gösterir. Geç kalan giriş
  `duplicate` olur ve `first_checkin_at`/`first_gate_id` ile ilk girişi adlandırır.
- **Yeniden göndermek güvenlidir.** Aynı (kapı, nonce) ikinci kez geldiğinde `already_synced`
  döner, kayıt değişmez. Bir nonce başka bir girişle yeniden kullanılırsa `nonce_reused` olur.
- **Ret nedenleri:** `unsupported_version`, `malformed`, `wrong_event`, `wrong_gate`,
  `challenge_expired`, `future_entry`, `nonce_reused`, `not_holder`, `bad_signature`,
  `ticket_void`. İstek hataları (`too_many`, bozuk gövde, yanlış kapı belirteci) 422/401/403
  ile tüm isteği reddeder.

| Test | Ne gösterir |
| --- | --- |
| `tests/data/test_checkin_earliest.py` | Erken giriş, geliş sırası ne olursa olsun ve yarışlarda geç girişin yerini alır; giriş o anki sahibe göre denetlenir. |
| `tests/api/test_gate_sync.py` | Kapılar, partiler ve çevrimiçi girişler arasında ilk giriş kazanır; yeniden gönderim, o anki sahip, her ret nedeni ve istek hatası. |
| `tests/api/test_gate_sync_load.py` | 300 kişi, üç kapı, 40 dakikalık kesinti: kapılar aynı anda senkronlar, sonunda herkesin tek bir girişi, ilk girişinin saatinde vardır; senkron 30 sn'nin altında biter. |

## Kapının çevrimdışı bilet listesi (GATE-14)

`GET /events/{id}/gate-tickets` (rol `gate`; her kapı anahtarı indirebilir) kapının
kesintiden önce indirdiği listedir (`contracts/schemas/gate-ticket-list.schema.json`).
Sözleşmede vardı ama API'de yoktu; GATE-14'ün çevrimdışı uçtan uca testi bunu yakaladı
(kapının liste indirmesi o güne kadar yalnızca mock'la denenmişti).

- Yalnızca girebilecek biletler listelenir: atanmış, kullanılmamış, geçersiz değil,
  hatıraya alınmamış. İndirmeden önce kullanılmış bilet listede olmadığı için çevrimdışı
  kapı onu tekrar içeri almaz.
- Her bilet için güncel outpoint, sahip anahtarı ve çıktının witness script'i
  (kulüp + sahip + CLTV kilidi).
- `generated_at` API saatidir; `block_height` düğümün ucu, düğüme ulaşılamazsa yazılmaz.

`tests/api/test_gate_ticket_list.py` şemayı, içeriği, dışarıda kalan biletleri, devri,
düğüm kesintisini ve yetkiyi dener.

## Eşlerin uçları (API-16)

`GET /chain/status` yanıtında `peer_tips` alanı var: API düğümünün her eşi için
`name` (yerel ağda user agent yorumundaki rol, örn. `gate-north`; yoksa adres),
`address`, `agent`, `height` (o eşle eşitlenen son blok, henüz yoksa -1),
`inbound` ve `ping_ms`. Panel bununla ağın aynı uçta olup olmadığını gösterir.
Mock zincirin eşi yoktur, liste boş döner.

## Zincir uçları ve çatallar (API-17)

`GET /chain/status` yanıtında `chain_tips` alanı da var: API düğümünün bildiği
her dalın ucu (`getchaintips`). Her uçta `height`, `hash`, `branch_length`
(dalın aktif zincirden ayrıldıktan sonraki blok sayısı; aktif uç için 0) ve
`status` bulunur. `status` bitcoind'nin değerlerinden biridir: `active`,
`valid-fork`, `valid-headers`, `headers-only` ya da `invalid`. Aktif uç ilk
sıradadır, diğerleri yükseklikten aşağı sıralanır. Tek bir uç, düğümün yalnızca
tek bir zincir gördüğü anlamına gelir. Birden fazla uç, ağın çatallandığını ve
düğümün bunu gördüğünü gösterir. Mock zincir yalnızca aktif ucu döner.

Regtest testi gerçek bir çatal kurar: ucu `invalidateblock` ile geçersiz sayar,
yerine iki blok kazar, sonra `reconsiderblock` ile eski bloğu geri alır. Düğüm
o bloğu `valid-fork`, `branch_length` 1 olarak listeler.
