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
