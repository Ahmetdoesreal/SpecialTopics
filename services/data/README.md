# services/data

Oxigraph tabanlı RDF deposu (kütüphane; HTTP ucu açmaz, HTTP `services/api`'dedir).

## TicketStore (DATA-01)

```python
from campus_tickets_data import TicketStore
from campus_tickets_model import load_example

store = TicketStore()                 # bellek içi; TicketStore("path/") disk üzerinde
iri = store.put(load_example("ticket-used"))
store.get(iri)                        # sıkıştırılmış JSON-LD, ortak context URL'si ile
store.records("https://schema.org/Ticket")
```

- Her kayıt, kök `id`'si adında **ayrı bir named graph**'ta tutulur.
- `put`, eski graph'ı silip yenisini **tek bir SPARQL update** ile yazar (atomik).
- JSON-LD ↔ RDF dönüşümü `packages/model` (MODEL-02) yardımcılarıyla yapılır;
  ortak context yerelden çözülür, ağa çıkılmaz.
- Oxigraph tipli literal'leri kanonik biçimde saklar: değer korunur, yazım
  değişebilir (`"250.00"^^xsd:decimal` → `"250"`). Karşılaştırmalar değer üzerinden yapılmalıdır.

## Bilet geçmişi, PROV-O (DATA-04)

`campus_tickets_data.provenance.ProvenanceLog(store)` mint, atama ve transfer
işlemlerini `MODEL-06` PROV-O eşlemesiyle yazar. Her işlem kendi adlandırılmış
grafına (`/tx/{txid}`) tek seferde yazılır; böylece geçmiş hiçbir zaman yarım kalmaz.

| Metot | İş |
| --- | --- |
| `record_mint(txid, vouts, organizer=, event=, at=, block_height=)` | vout başına bir bilet ve çıktı |
| `record_move("assignment" \| "transfer", txid, mint_outpoint=, spent=, vout=, holder_pubkey=, price=)` | eski çıktıyı harcar, yenisini yazar |
| `history(mint_outpoint)` | mint'ten güncele `HistoryEntry` listesi |
| `current(...)`, `transfer_count(...)` | güncel çıktı; ilk atama hariç transfer sayısı |

Yazmadan önce kontrol edilir: harcanan çıktı kayıtlı olmalı (`UnknownOutputError`),
aynı bilete ait olmalı (`TicketMismatchError`) ve daha önce harcanmamış olmalı
(`OutputAlreadySpentError`). Atama yalnızca mint çıktısını, transfer yalnızca
atanmış çıktıyı harcayabilir. Aynı işlemi tekrar yazmak etkisizdir; aynı txid
altında farklı veri `ConflictingTransactionError` verir. İş kuralları (en çok 3
transfer, fiyat sınırı) `API-07`'dedir; bu katman zincirde olanı kaydeder.

## Check-in kaydı (DATA-07)

`campus_tickets_data.CheckInLog(store)` kapıdaki girişleri PROV-O etkinliği
(`ct:CheckIn`) olarak bilete bağlı adlandırılmış grafa (`/checkin/{mint txid}:{vout}`)
yazar. Graf adı yalnızca bilete bağlı olduğundan bir biletin en çok bir girişi
olabilir. Bunu depo sağlar: yazım, graf boşsa ekleyen tek bir SPARQL güncellemesidir.
Aynı bilet için yarışan iki kapıdan yalnızca biri kazanır.

| Metot | İş |
| --- | --- |
| `record(mint_outpoint, gate_id=, at=)` | `CheckInResult(accepted, check_in)`: ilk girişte `accepted=True`; sonrakilerde `False` ve ilk girişin kaydı (saat, kapı) |
| `get(...)`, `is_checked_in(...)` | biletin girişi (yoksa `None`) |
| `check_ins(event=None)`, `count(event=None)` | tüm girişler veya bir etkinliğin girişleri, giriş sırasıyla |

Giriş, biletin güncel çıktısını (`prov:used`) ve sahibini kaydeder. Kayıtsız bilet
için `UnknownTicketError`, henüz sahibi olmayan (yalnızca mint edilmiş) bilet için
`TicketNotAssignedError` döner.

## Etkinlik başına bilet sayıları (DATA-09)

`campus_tickets_data.TicketReport(store)`, tüm adlandırılmış graflar üzerinde tek bir
SPARQL sorgusuyla her etkinlik için üç sayı döner:

```python
from campus_tickets_data import TicketReport

report = TicketReport(store)
report.ticket_counts()   # [EventTicketCounts(event, minted, transferred, used), ...]
report.counts_for(event_iri("spring-fest-2027"))
```

| Alan | Anlamı |
| --- | --- |
| `minted` | etkinlik için mint işlemiyle üretilen biletler |
| `transferred` | en az bir kez sahipten sahibe transfer edilen biletler (kulüpten alıcıya ilk atama transfer sayılmaz) |
| `used` | kapıda check-in yapılmış biletler (DATA-07) |

`ticket_counts_query(event=None)` aynı SPARQL metnini verir; yığındaki Oxigraph
sunucusu gibi herhangi bir SPARQL 1.1 uç noktasında çalışır (DATA-12).

Bileti mint edilmemiş etkinlikler `ticket_counts()` sonucunda yer almaz; `counts_for`
bu etkinlikler için sıfır döner. Rapor ekranı (`apps/reports`, MODEL-08) bu sayıları
gösterir.

## Transfer geçmişi ve saatlik giriş dağılımı (DATA-10)

`TicketReport` (`reports.py`) iki etkinlik sorgusu daha sunar; HTTP ucu `API-14`'tedir.

- `transfer_history(event)`: etkinliğin her bileti (mint outpoint sırasıyla) ve
  basımdan sonraki tüm hareketleri: atama, sonra devirler. Her hareket için önceki ve
  yeni sahip, txid, outpoint, zaman, blok yüksekliği ve fiyat. Tek bir SPARQL sorgusu
  (`transfer_history_query`) tüm satırları getirir; sıralama zaman damgasına değil
  zincire göre yapılır (her çıktı bir öncekini harcar), zamanı kaydedilmemiş bir devir
  de doğru yerine oturur. `transfer_count` ilk atamayı saymaz.
- `hourly_entries(event, tz=UTC, fill_gaps=True)`: kapı girişleri saat başına ve kapı
  başına (`by_gate`). Saatler Python'da sayılır, çünkü SPARQL 1.1 bir `dateTime`'ı başka
  saat dilimine taşıyamaz (`checkin_times_query` yalnızca zamanları ve kapıları seçer).
  Kovalar UTC anlarıyla anahtarlanır: yaz saati dönüşünde tekrarlanan yerel saat iki
  ayrı satır olur. `fill_gaps` ilk ve son giriş arasındaki boş saatleri 0 ile doldurur.

## Repository sınıfları (DATA-02)

v1 modülleri Oxigraph'a doğrudan (`store.oxigraph.query/update`) erişiyordu. Artık
paketteki her SPARQL çağrısı `TicketStore` üzerinden geçer:

| Metot | İş |
| --- | --- |
| `select(q)` | SELECT; her satır `{değişken: str \| None}` (IRI ve literal'ler düz metin) |
| `ask(q)`, `construct(q, graph=)` | ASK sonucu; CONSTRUCT üçlüleri rdflib grafına |
| `update(u)` | SPARQL update; bir çağrı = bir işlem |
| `insert_graph(iri, graph)`, `has_graph(iri)` | adlandırılmış grafa tek işlemde ekleme; varlık kontrolü |

Alan sorularını SPARQL'i bilmeden soran üç repository:

```python
from campus_tickets_data import (
    EventRepository, TicketOutputRepository, TicketRepository, TicketStore,
)

store = TicketStore()
events = EventRepository(store)
events.save(event_jsonld)              # schema:MusicEvent, id /event/{slug}
events.list()                          # EventSummary: başlangıca göre sıralı
tickets = TicketRepository(store)
tickets.for_event("spring-fest-2027")  # TicketRecord: güncel çıktı, sahip, transfer, check-in
tickets.held_by(pubkey)                # yalnızca güncel çıktısı bu anahtarda olanlar
outputs = TicketOutputRepository(store)
outputs.unspent()                      # zincir izleyicisinin takip edeceği çıktılar
outputs.spent_by("txid:vout")          # harcayan işlemin txid'si
```

- `TicketRecord.status`: `unassigned` / `assigned` / `used` (`void`, CHAIN-14 ile gelir).
  Durum, işlem ve check-in graflarından türetilir (DATA-03'ten beri dört dar sorgu); ayrıca saklanmaz.
- Yazma yolu değişmedi: işlemler `ProvenanceLog`, girişler `CheckInLog` ile yazılır.
- Sorgulara giren her değer önceden doğrulanır (etkinlik slug'ı/IRI'si, outpoint,
  sıkıştırılmış public key); kullanıcı girdisi SPARQL'e kontrolsüz ulaşmaz.
- Sorgu metinleri (`EVENTS_QUERY`, `TICKET_ROOTS`, `CURRENT_OUTPUTS`, `TRANSFER_COUNTS`,
  `CHECK_INS`, `HELD_BY`, `OUTPUTS_QUERY`)
  `campus_tickets_data.repositories` içinde dışa açıktır; yığındaki Oxigraph
  sunucusunda da çalışırlar.

## İşlem güvenliği ve sorgu performansı (DATA-03)

**Tek yazar, tek istek.** Her `TicketStore`'un tek bir yeniden girilebilir kilidi
vardır (`store.write_lock`). Paketteki her yazar ("oku, karar ver, yaz" adımlarında)
bu kilidi alır: iki ayrı `ProvenanceLog` aynı çıktıyı aynı anda harcayamaz, kapı
girişi kontrol ettiği sahibi yazar. Oxigraph bir disk deposunu tek sürece açtığı
için kilit deponun tüm yazarlarını kapsar.

```python
with store.transaction() as tx:   # kilidi blok boyunca tutar
    tx.put(event_jsonld)
    tx.insert_graph(iri, graph)
    tx.update("DELETE DATA { ... }")
    tx.drop(old_iri)
# blok hatasız biterse hepsi tek update isteğiyle (tek Oxigraph işlemi) yazılır;
# blok hata verirse ya da update reddedilirse hiçbiri yazılmaz
store.put_many([kayit1, kayit2])  # ya hepsi ya hiçbiri
```

Blok içindeki okumalar deponun blok öncesi halini görür; aynı işlemdeki sonraki
update'ler ise öncekilerin etkisini görür. Zincir senkronu bir onayı (harici harcama
grafı + zincir durumu) ve bir reorg'u (harcamayı geri alma, boş kalan grafı silme,
durumu temizleme) artık tek işlemde yazar. API'nin Oxigraph HTTP deposu
(`SparqlHttpStore`) aynı `write_lock`/`transaction()` arayüzünü sunar.

**Sorgular.** Bilet durumu her grafı her grafla birleştiren tek sorgu yerine dört dar
sorgudan (`VALUES` ile istenen biletlere daraltılmış) Python'da birleştirilir;
`history` yalnızca biletin çıktılarını ve onları üreten etkinliklerin gereken
alanlarını okur (300 biletlik mint grafının tamamını değil). 300 + 60 biletlik
depoda ölçüm:

| İşlem | Önce | Sonra |
| --- | --- | --- |
| `for_event` (300 bilet) | 6,2 sn | 29 ms |
| `held_by` | 8,4 sn | 0,8 ms |
| `all` (900 bilet) | 7,6 sn | 41 ms |
| `get` | 17 ms | 0,6 ms |
| `history` / `current` | 190 / 270 ms | 39 ms |
| 900 biletlik veri yükleme | 102 sn | 12 sn |

`tests/data/test_repository_performance.py` dolu bir etkinlikte süre bütçelerini
(`BUDGET_S`) denetler ve yeni sorguların eski tek sorguyla (`ONE_QUERY`, referans
olarak testte duruyor) aynı cevabı verdiğini rastgele bir geçmişte doğrular.
`test_store_transactions.py` geri almayı, kilidi, yarışan harcamaları ve tek
istekte yazılan onay/reorg'u test eder.

## Zincirden UTXO senkronu (DATA-05)

`UtxoSync(store)`, CHAIN-12 izleyicisinin (`SpendWatcher`) harcama olaylarını
depoya işler ve izlenecek çıktıları güncel tutar. Provenance grafları hiç
yeniden yazılmaz; zincir durumu tek bir graf'tadır (`/chain/state`):
`ct:chainStatus` (`pending` | `confirmed`), `ct:spendingTxid`, `ct:blockHeight`,
`ct:blockHash`.

| Olay | Kayıtlı hareket | Sonuç (`SyncResult.action`) |
| --- | --- | --- |
| mempool | var ya da yok | `pending`; başka işlem harcıyorsa `replaced` (RBF) |
| confirmed | aynı txid | `confirmed`; biletin güncel outpoint'i hareketin yeni çıktısı |
| confirmed | yok | `external_spend`: `/tx/{txid}` içinde `ct:ExternalSpend` ile harcanmış işaretlenir (ör. kilit sonrası sahibin kendi harcaması); bilet sistemden çıkar |
| confirmed | farklı txid | `conflict` (çift harcama); kayıt değişmez, yalnızca zincir durumu |
| reorged | — | onay geri alınır; senkronun yazdığı harici harcama silinir |

Bilet çıktısı olmayan outpoint'ler `ignored` döner.

- **İzleme listesi** (`watch_list`): harcanmamış bilet çıktıları, kayıtlı bir
  hareketin harcadığı ama zincirin henüz onaylamadığı çıktılar ve onayı
  `REORG_DEPTH` (6) bloktan sığ olanlar. Bu sonuncular, izleyicinin reorg'u
  bildirebilmesi için izlenmeye devam eder.
- **Sıra**: API bir atama/devri yayından **önce** kaydeder; böylece onay geldiğinde
  harcayan işlem zaten kayıtlıdır. Kayıtsız bir harcama onaylandıktan sonra aynı
  txid ile farklı içerik kaydetmek `ConflictingTransactionError` verir.
- **Yoklama** (`sync_once(watcher)`): izleme listesini izleyiciye uygular, bir kez
  yoklar, olayları işler, yeni güncel çıktıları izlemeye ekler. İzleyicinin
  `start_height`'ı ilk çalıştırmada mint bloğu olmalıdır. Olay tabanlı akış ve
  kaldığı yerden devam CHAIN-13'tedir.

```python
sync = UtxoSync(store)
watcher = SpendWatcher(rpc, start_height=mint_block)
while True:
    for result in sync.sync_once(watcher):
        log.info("%s %s -> %s", result.action, result.outpoint, result.current)
    time.sleep(10)
```

### Zincir servisinden olaylar (CHAIN-13)

`UtxoSync.consume(feed)` zincir servisinin numaralı olaylarını imleçten sonra okur
(`ChainEventFeed`, bkz. `services/chain/README.md`). İmleç (`ct:syncCursor`)
`/chain/state` grafiğinde tutulur ve her olaydan sonra ilerler; yeniden başlayan
senkron kaldığı yerden devam eder. Bir olayı iki kez uygulamak depoyu değiştirmez,
bu yüzden imleç yazılmadan önce çökme en çok o olayı tekrarlatır. Her partiden sonra
beslemeye `watch_list` bildirilir; `follow`'un eski bloklarda bulduğu harcamalar
aynı çağrıda uygulanır.

## Tek kullanımlık kapı nonce'ları (DATA-08)

`NonceStore` kapı challenge'larının nonce'larını depoda tutar; bellek yerine depoda olduğu
için yeniden başlatmada kaybolmaz ve birden çok API işçisi aynı kümeyi görür.

```python
from campus_tickets_data import NonceStore

nonces = NonceStore(store)
issued = nonces.issue("spring-fest-2027", "north-1", now=unix_now, lifetime_s=60)
issued.challenge()       # gate-challenge v1 QR yükü
result = nonces.consume(nonce, event_id=..., gate_id=..., issued_at=..., expires_at=..., now=unix_now)
result.accepted, result.reason   # True, None | False, "unknown_nonce" | "nonce_reused"
nonces.purge(now=unix_now)       # süresi 120 sn'den uzun süre önce dolanları siler
```

- Her nonce kendi adlı grafıdır: `/nonce/{nonce}` (`ct:GateNonce`; event, gate, zamanlar).
- **Verme**: graf boşsa yazar (tek SPARQL update); çakışan nonce yeniden çekilir. Yazanın
  kendisi olduğu `ct:issueAttempt` ile doğrulanır, aynı alanlı eski bir challenge sayılmaz.
- **Tüketme**: alanlar birebir tutuyor ve henüz `ct:consumedAttempt` yoksa ekleyen tek bir
  update; ardından kimin denemesinin yazıldığı okunur. Oxigraph her update'i tek işlemde
  çalıştırdığı için yarışan kapı/işçilerden **tam biri** kabul edilir. Alanları tutmayan
  yanıt nonce'u yakmaz (gerçek yanıt yine kabul edilir).
- Süre kontrolü bu sınıfta değildir: kapı önce süreye bakar (gate-message-v1, adım 3);
  `purge` 120 sn'lik bir ek süre bırakır ki geç gelen tekrar "unknown" değil "expired" okunsun.
- İki kapı senaryosu (`tests/data/test_nonce_concurrency.py`): aynı bilet iki kapıda aynı
  anda okutulursa iki nonce da geçerlidir; girişi `CheckInLog` (DATA-07) belirler, ikinci
  kapı ilk girişin kapısını ve saatini görür.

## CI'da regtest ve zincirde kişisel veri olmaması (DATA-13)

**Regtest entegrasyonu.** Gerçek düğüm isteyen testler `regtest` fixture'ını kullanır ve
bitcoind yoksa kendini atlar; CI'da sessizce atlanmasınlar diye:

- `chain`, `api` ve `data` takımları CI'da checksum'ı doğrulanmış Bitcoin Core 29.0 ile
  koşar (`bitcoind: true`). Ardından `-m regtest` yeniden çalıştırılır: tek bir
  `SKIPPED` ya da hiç geçen test olmaması işi düşürür.
- `tests/data/test_ci_regtest.py` `tests/` altındaki her test dosyasını AST ile tarar:
  `regtest` fixture'ını kullanan her test `regtest` işaretini taşımalı ve takımı CI
  matrisinde bitcoind almalıdır.

Yerelde aynı kontrol:

```bash
BITCOIND=/yol/bitcoind uv run pytest tests/api -m regtest -rs
```

**Zincirde kişisel veri yok.** `tests/data/test_chain_pii_regtest.py` bir biletin tüm
hayatını gerçek API ve regtest düğümüyle çalıştırır: mint, atama, sahibin ve kulübün
imzasıyla devir, kayıp bilet yenileme ve CLTV'den sonra sahibin hatıra harcaması.
Etkinliğe bilerek kişisel metin verilir (isim, adres, telefon). Sonra test boyunca
kazılan her bloktaki her işlem düğümden okunur ve şunlar istenir:

- çıktılar yalnızca P2WPKH (kulüp, hatıra), P2WSH (bilet betiği) ya da P2TR (kulüp
  cüzdanının para üstü); OP_RETURN ya da başka veri taşıyıcısı yok;
- scriptSig'ler boş; witness öğeleri yalnızca imza (ECDSA/Schnorr), sıkıştırılmış
  anahtar, dal seçici ya da bilet witness betiği;
- etkinlik metni (UTF-8, UTF-16, Türkçe harfleri sadeleştirilmiş, büyük/küçük harf,
  rakam dizileri) ham baytların hiçbir yerinde yok.

Kişileri tanımlayan bilgiler (etkinlik alanları) yalnızca depoda kalır; zincirde
sahipler takma adlı anahtarlarla görünür.

## Onaysız işlemler ve reorg'lar (DATA-06)

Zincir izleyicisi (`campus_tickets_chain.watch`) artık dördüncü bir olay da verir:
**`dropped`** — `mempool` olarak bildirilen bir harcama onaylanmadan mempool'dan
çıktı (tahliye, süre aşımı). Önceden bu sessizce unutuluyordu ve depodaki durum
sonsuza dek `pending` kalıyordu. `UtxoSync` bu olaylara şöyle davranır:

| Olay | Önceki durum | Sonuç |
| --- | --- | --- |
| `mempool` | yok / `pending` / `dropped` | `pending`; aynı harcama tekrar görülürse ilk görülme zamanı (`ct:seenAt`) korunur, başka harcama `replaced` |
| `dropped` | aynı harcamayla `pending` | `dropped` (izlenmeye devam eder; yeniden yayın `pending` yapar) |
| `dropped` | başka her durum | `ignored` |
| `confirmed` | başka bir harcamayla `confirmed` (kaçırılmış reorg) | eski dış harcama kaydı geri alınır, yenisi yazılır — tek işlemde |
| `reorged` | aynı harcama **ve aynı blokla** `confirmed` | onay geri alınır |
| `reorged` | başka harcama, başka blok, tekrar | `ignored` (geç ya da sırası bozuk olay yeni onayı silmez) |

`attention()` bir kişinin bakması gerekenleri listeler: `STUCK_AFTER_S` (6 saat)
süredir onaylanmayan (`stuck`), mempool'dan düşen (`dropped`) ve kayıtlı taşımanın
çıktısını başka bir işlemin harcadığı (`conflict`, kayıtlı txid ile) harcamalar.
`move_status(bilet)` biletin son taşımasının zincirdeki durumunu verir: `confirmed`,
`pending`, `dropped`, `unseen`, `replaced` ya da `conflict`.

`tests/data/test_unconfirmed_and_reorg.py` rastgele olay sıralarını basit bir
modele karşı dener (her adımda zincir durumu ve dış harcama kayıtları modelle aynı)
ve her olayı iki kez uygulamanın tek uygulamayla aynı sonucu verdiğini doğrular
(imleç taşınmadan çöken bir tüketici). Bu testler, kaçırılmış bir reorg'dan sonra
başka bir işlemle gelen onayın eski dış harcama kaydını bıraktığını ortaya çıkardı;
düzeltildi.

## Sorgu optimizasyonu ve elle sayım doğrulaması (DATA-11)

İki sorgu yeniden yazıldı; ikisi de aynı sonucu verir, testler eskisiyle
karşılaştırır:

| Sorgu | Önce | Sonra | Ne değişti |
| --- | --- | --- | --- |
| `TicketReport.ticket_counts()` (üç 300 biletlik etkinlik) | 2,3 sn | 8 ms | Her ölçü (basılan, devredilen, kullanılan) kendi `SELECT DISTINCT` alt sorgusunda; bilet üzerinden birleştirilir. Eski sorgu her bileti her devir çıktısı ve her girişle çarpıp sonra `COUNT(DISTINCT)` yapıyordu. |
| `counts_for(etkinlik)` | 0,75 sn | 6 ms | Etkinlik `FILTER` yerine basım alt sorgusunda `VALUES` ile bağlanır; yalnızca o etkinliğin biletleri birleştirilir. |
| `ProvenanceLog.history()` (her kapı girişi bunu okur) | 37 ms | <1 ms | Her `UNION` kolu bilet IRI'sinden başlar ve etkinlik yüklemleri `VALUES` yerine `FILTER(?ap IN …)` ile seçilir. Oxigraph `VALUES`'u önce birleştirip depodaki tüm `rdf:type` üçlülerini okuyordu; giriş süresi her yeni etkinlikle uzuyordu. |

Eski sayım sorgusu `reports.LEGACY_COUNTS_QUERY` olarak duruyor (yalnızca
karşılaştırma için).

**Elle sayım doğrulaması** (`tests/data/test_report_manual_counts.py`): 
`tests/data/report_plan.py` bilet bilet bir plan üretir (kime atandığı, kaç kez ve
kime devredildiği, fiyatları, ne zaman hangi kapıdan girdiği, ikinci giriş denemesi)
ve bunu API'nin yazdığı gibi (`ProvenanceLog`, `CheckInLog`) depoya yazar. Beklenen
sayılar SPARQL'den değil, planın üzerinde düz Python sayımından gelir. DATA-11 veri
seti: **50 bilet, 10'u devredilmiş (1–3 kez, bazen eski sahibine geri), 40'ı
kullanılmış** (3'üne ikinci giriş denenir ve reddedilir), yanında sızıntıyı yakalamak
için 20/5/12'lik ikinci bir etkinlik; üç farklı tohumla. Sayımlar, bilet başına devir
geçmişi (sahipler, fiyatlar, devir sayısı) ve saatlik/kapı başına girişler planla
birebir aynı olmalıdır. Hız bütçesi: üç tam etkinlikte tüm sayımlar 0,25 sn, tek
etkinlik 0,15 sn altında; yeni sorgu eskisinden en az 10 kat hızlı.
