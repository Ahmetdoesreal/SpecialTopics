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
Bilet başına sınırlar (`transferCount` ≤ `maxTransfers`, kullanılmış bilet transfer edilemez)
`MODEL-04`'teki TicketShape/TransferShape'tedir. Okunur ihlal mesajları `MODEL-05`'tedir.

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
