# packages/model

Bilet sisteminin anlamsal modeli (kütüphane; HTTP ucu açmaz).

## JSON-LD context (MODEL-01)

`src/campus_tickets_model/jsonld/context/tickets.context.jsonld`, schema.org
`MusicEvent`, `Offer` ve `Ticket` terimlerini ve zincire özgü `ct:` terimlerini
tanımlar. Kayıtlar context'e sabit URL ile başvurur:

```
https://campus-tickets.example/contexts/tickets.jsonld
```

Bu URL yayınlanmaz; işleyiciler belgeyi paketten yükler
(`campus_tickets_model.load_context()`).

| Alan | Kaynak | Not |
| --- | --- | --- |
| `price`, `resaleCap` | `schema:price`, `ct:resaleCap` | Ondalık **ana birim** (ör. `"250.00"` TRY). API ise küçük birim kullanır (`25000` kuruş). |
| `ticketStatus` | `ct:ticketStatus` | `contracts/openapi.yaml` içindeki `Ticket.status` enum'u ile aynı. |
| `mintOutpoint`, `outpoint` | `ct:` | `txid:vout`; bilet IRI'si mint outpoint'inden türetilir. |
| `holderPubkey` | `ct:holderPubkey` | 33 bayt sıkıştırılmış secp256k1 anahtarı (hex). Kişisel veri içermez. |

Örnek kayıtlar: `src/campus_tickets_model/jsonld/examples/`.

## RDF yardımcıları (MODEL-02)

`campus_tickets_model.rdf` (RDFLib 7.6.0):

| Fonksiyon | İş |
| --- | --- |
| `jsonld_to_graph(doc)` | JSON-LD kaydını grafa çevirir. Context URL'si paketten çözülür; başka bir uzak context `RemoteContextError` verir (ağa çıkılmaz). |
| `graph_to_jsonld(graph)` | Ortak context'i kullanır. Boş düğüm içeren graflarda tüm üçlüleri korumak için genişletilmiş gösterim üretir. |
| `serialize(graph, fmt)` | `json-ld`, `turtle` veya `nt` (satırları sıralı N-Triples) çıktısı. |
| `parse(data, fmt)` | Aynı üç biçimi grafa okur. |

`MEDIA_TYPES`, `Accept` eşlemesi için medya türü → biçim tablosudur (HTTP ucu `API-05`'te).
Zaman damgaları grafta normalleşir (`Z` → `+00:00`); karşılaştırmalar graf düzeyinde yapılır.

## SHACL şekilleri (MODEL-03)

`campus_tickets_model.shacl` (pySHACL 0.31.0). Şekiller pakette Turtle olarak durur:

| Dosya | Şekil | Hedef | Kurallar |
| --- | --- | --- | --- |
| `shacl/event.ttl` | `ct:EventShape` | `schema:MusicEvent` | tek `name` (1-200), `startDate` < `endDate` (`xsd:dateTime`), `eventStatus` ∈ {Scheduled, Cancelled}, kapasite 1-300, tek `organizer` ve tek `Offer`, en çok bir `Place` |
| `shacl/resale.ttl` | `ct:ResaleRuleShape` | `schema:Offer` | `price` ≥ 0, `priceCurrency` ISO 4217, **`resaleCap` ≤ `price`**, **`maxTransfers` ≤ 3** |

```python
from campus_tickets_model.shacl import validate

result = validate(record)           # JSON-LD kaydı ya da rdflib Graph
result.conforms                     # bool
result.violations                   # (Violation(focus_node, path, component, message, value, ...), ...)
result.for_path(CT.resaleCap)       # tek alanın ihlalleri (API-02 alan eşlemesi için)
```

Ondalıklar sayı olarak karşılaştırılır (`"999.99"` ≤ `"1000"`), tarihler zaman dilimine göre.
Okunur ihlal mesajları `MODEL-05`'tedir.

### Bilet, transfer ve giriş şekilleri (MODEL-04)

| Dosya | Şekil | Hedef | Kurallar |
| --- | --- | --- | --- |
| `shacl/ticket.ttl` | `ct:TicketShape` | `schema:Ticket` | tek `forEvent` ve `mintOutpoint`; IRI `/ticket/{mintOutpoint}`; `ticketStatus` ∈ {unassigned, assigned, used, void}; atanmış/kullanılmış bilette `holderPubkey` + `lockHeight`; atanmamış bilette sahip yok, outpoint mint'te, transfer yok; `transferCount` ≤ teklifin `maxTransfers`'ı ve ≤ 3; PROV geçmişinde en çok 3 transfer |
| `shacl/transfer.ttl` | `ct:TransferShape` | `ct:Transfer`, `ct:Assignment` | tek `txid`, tek `prov:used` / `prov:generated` çıktı; iki çıktı aynı bilet; bir çıktı tek kez harcanır (çift harcama); atama mint çıktısını, transfer atanmış çıktıyı harcar; `price` ≤ etkinliğin `resaleCap`'i; girişten (ya da `used` durumdan) sonra transfer yok |
| `shacl/checkin.ttl` | `ct:CheckInShape` | `ct:CheckIn` | bilet başına bir giriş; kullanılan çıktı o biletin ve atanmış; anahtar çıktının sahibi; çıktı giriş anında harcanmamış; giriş etkinlik bitmeden |

SPARQL kuralları aynı graftaki etkinlik, `prov.mint_graph`/`move_graph` geçmişi ve `DATA-07`
giriş kayıtları üzerinden çalışır; bu yüzden tek bir kaydı değil, deponun bir kesitini
doğrulamak için `validate(graph)` kullanın. `prefixes.ttl` SPARQL önekleri (`sh:declare`) içindir.

## Okunur ihlaller ve şekil sürümleri (MODEL-05)

Her `sh:message` hem `@en` hem `@tr` olarak, her özellik şekli de `sh:name "…"@tr, "…"@en`
etiketiyle yazılır. `Violation.message` İngilizce kalır; `message_in("tr")` Türkçesini,
`messages` tüm dilleri, `constraint` SPARQL kuralının düğümünü verir.

```python
from campus_tickets_model.shacl import validate
from campus_tickets_model.shacl.explain import explain_all

explain_all(validate(record).violations, "tr")
# ["Kapasite en çok 300 olabilir; 301 verildi.", "Ad eksik.", ...]
```

`explain` kısıt bileşenine göre (minCount, maxInclusive, pattern, in…) alan adını ve
kısıtın kendi değerini kullanan bir cümle kurar; SPARQL kuralları kendi mesajını kullanır.

Şekil grafiği `shacl/version.ttl` içinde `owl:versionInfo` ile sürümlenir
(`validate(...).shapes_version`), değişiklikler `shacl/CHANGES.md`'de tutulur.
`shapes.lock.json` sürümü ve her şekil dosyasının sha256'sını saklar:

```bash
uv run python -m campus_tickets_model.shacl check   # kilit güncel mi?
uv run python -m campus_tickets_model.shacl lock    # sürüm artırıldıktan sonra kilidi yaz
```

Bir şekil sürüm artırılmadan değişirse `check` (ve testler) başarısız olur.
`tests/model/test_shacl_cases.py` her özellik kısıtı için şekillerden üretilen geçersiz
kayıtları, 17 SPARQL kuralı için elle yazılmış geçmişleri ve sınırdaki geçerli kayıtları
dener; yeni bir kısıt testi olmadan eklenemez.

## IRI belgeleri ve içerik müzakeresi (MODEL-07)

`campus_tickets_model.documents` bir proje IRI'sinin "belgesini" depodaki graftan keser ve
istemcinin istediği biçimde yazar. HTTP ucu `API-05`'tedir.

```python
from campus_tickets_model.documents import document_for, negotiate, render, respond, NotAcceptable

doc = document_for(graph, "https://campus-tickets.example/ticket/<txid>:0")  # boşsa 404
rep = respond(doc, request.headers.get("accept"))   # NotAcceptable -> 406
rep.body, rep.headers   # {"Content-Type": "text/turtle; charset=utf-8", "Vary": "Accept"}
```

| IRI | Belge |
| --- | --- |
| `/event/{id}` | etkinlik + teklif (`/offer`), mekân, organizatör |
| `/ticket/{txid}:{vout}` | bilet + geçmişi: tuttuğu tüm çıktılar, mint/atama/transfer faaliyetleri, girişi (mint'in diğer biletleri çıkarılır) |
| `/output/{...}` | çıktı + onu üreten ve harcayan işlem |
| `/tx/{txid}` | işlem + harcadığı ve ürettiği çıktılar |
| `/key/{pubkey}` | anahtarın kendi üçlüleri |

Her belge düğümün *concise bounded description*'ıdır (boş düğümler izlenir). Sunulan
tipler sırasıyla `application/ld+json` (varsayılan), `text/turtle`, `application/n-triples`;
`application/json` JSON-LD olarak sunulur. `Accept` RFC 9110'a göre okunur: q-değerleri,
`text/*` ve `*/*`, en özgül aralık kazanır, eşitlikte sunucu sırası. `media_type_for("turtle")`
`?format=` gibi bir geçersiz kılma içindir.

## Stable IRI'ler ve PROV-O (MODEL-06)

`campus_tickets_model.iri` her şey için tek, kanonik IRI üretir (küçük harf txid, baştaki sıfırı olmayan vout):

| IRI | Ne | Not |
| --- | --- | --- |
| `/ticket/{txid}:{vout}` | bilet | **mint** outpoint'inden; bilet ne kadar el değiştirirse değiştirsin aynı kalır |
| `/output/{txid}:{vout}` | biletin tuttuğu her UTXO | |
| `/tx/{txid}` | mint, atama veya transfer işlemi | |
| `/event/{id}`, `/event/{id}/offer` | etkinlik, teklif | |
| `/key/{pubkey}` | sahip anahtarı (`prov:Agent`) | kişisel veri değil |

`campus_tickets_model.prov` bir biletin zincirdeki hayatını W3C PROV-O ile kurar:
`mint_graph` (bir `ct:Mint` faaliyeti, vout başına bir bilet + çıktı) ve `move_graph`
(`assignment` ya da `transfer`: eski çıktıyı `prov:used`, yenisini `prov:generated`;
yeni çıktı eskisinden `prov:wasDerivedFrom`, eskisi `prov:wasInvalidatedBy`).
`output_chain`, `current_output` ve `transfer_count` (ilk atama sayılmaz) grafı okur;
çatallanan geçmiş hata verir. Graf yazma `DATA-04`'tedir.

## Sentetik veri üreteci (MODEL-14)

`campus_tickets_model.synthetic.generate(seed, events=5, now=...)` aynı tohum için
hep aynı veriyi üretir: sözleşme biçiminde (`Event`, `Ticket`, `TransferRequest`)
etkinlikler, biletler, transferler ve kapı girişleri. Proje kurallarına uyar:
kapasite ≤ 300, yeniden satış üst sınırı ≤ fiyat, bilet başına en çok 3 transfer,
transferler etkinlikten önce ve üst sınırın altında, girişler yalnızca başlamış
etkinliklerin atanmış biletleri için ve bilet başına bir kez.

```bash
uv run python -m campus_tickets_model.synthetic --seed 7 --events 5 > data.json
uv run python -m campus_tickets_model.synthetic --seed 7 --report   # rapor ekranı verisi
```

`--report`, rapor ekranının (`apps/reports`, MODEL-08) okuduğu biçimi verir.
Anahtarlar ve txid'ler yalnızca biçim olarak doğrudur; gerçek secp256k1 noktası
ya da işlem değildir, zincirde kullanılmamalıdır.

## Yük testi veri seti (MODEL-15)

`campus_tickets_model.loadtest` MODEL-14 üretecinin kurallarıyla üç etkinlik üretir:
her biri 300 çıktıya kadar mint edilmiş (CHAIN-05 sınırı) ve tamamen satılmış, toplam
900 bilet. Etkinlikler yük testinin ilgilendiği üç ana yerleştirilir:

| Etkinlik | Zaman | Ne için |
| --- | --- | --- |
| `finished` | iki hafta önce bitti, biletlerin çoğu kullanıldı | rapor ve geçmiş sorguları (DATA-09/10, API-14) |
| `live` | kapılar `--doors-open` (25) dakika önce açıldı | kapı yolu (API-11, GATE-08'in 300 biletlik listesi) |
| `upcoming` | on gün sonra, devirler sürüyor | devir kuralları ve PSBT (API-07/08) |

Hiçbir kayıt veri setinin `now` anından sonrasına düşmez. `gate_plan.json` canlı
etkinlikte henüz gelmemiş biletlerin okutmalarını (`expect: accepted`) ve kopya
okutmaları (`expect: already_used`) zaman sırasıyla (`at_offset_ms`, `now`'dan itibaren)
ve kapılara dağıtılmış olarak verir; varışlar ilk yarım saatte yoğunlaşır.

```bash
uv run python -m campus_tickets_model.loadtest --out build/load          # tohum 15
uv run python -m campus_tickets_model.loadtest --out build/load --seed 3 --now 2027-06-01T18:00:00Z
```

Çıktı: `events.json`, `tickets.json`, `transfers.json`, `check_ins.json`, `report.json`
(rapor ekranı verisi), `gate_plan.json` ve sayılarla her dosyanın SHA-256'sını içeren
`manifest.json`. Aynı tohum aynı baytları üretir; anahtarlar ve txid'ler yalnızca
biçim olarak doğrudur, zincirde kullanılmamalıdır. `tests/model/fixtures/load_report.json`
rapor ekranının 900 biletlik testinde (`reportsLoad.test.jsx`) kullanılır.
