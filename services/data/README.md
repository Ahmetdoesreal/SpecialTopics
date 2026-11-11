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
  Durum, işlem ve check-in graflarından **tek bir sorguyla** türetilir; ayrıca saklanmaz.
- Yazma yolu değişmedi: işlemler `ProvenanceLog`, girişler `CheckInLog` ile yazılır.
- Sorgulara giren her değer önceden doğrulanır (etkinlik slug'ı/IRI'si, outpoint,
  sıkıştırılmış public key); kullanıcı girdisi SPARQL'e kontrolsüz ulaşmaz.
- Sorgu metinleri (`EVENTS_QUERY`, `TICKETS_QUERY`, `OUTPUTS_QUERY`, `tickets_query()`)
  `campus_tickets_data.repositories` içinde dışa açıktır; yığındaki Oxigraph
  sunucusunda da çalışırlar.
