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
