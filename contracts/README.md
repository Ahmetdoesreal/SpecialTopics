# contracts/

Tek doğru kaynak (single source of truth). Servisler ve uygulamalar bu
dosyalara uyar; bir uyuşmazlık olduğunda bu dizindeki tanım geçerlidir.

| Dosya | İçerik |
| --- | --- |
| `openapi.yaml` | `services/api` HTTP uçları (OpenAPI 3.1) |
| `schemas/error.schema.json` | Hata formatı (RFC 9457 `application/problem+json`) |
| `gate-message-v1.md` | Domain-separated gate challenge/response mesaj formatı v1 |
| `schemas/gate-*.schema.json` | Gate challenge, yanıt, doğrulama sonucu ve offline bilet listesi |
| `bitcoin-params.json` | Çıktı değeri (1000 sat), dust limitleri, CLTV (`event_end_block + 288`), resale kuralları |
| `test-vectors/` | Diller arası ortak test vektörleri |
| `tests/` | Sözleşmelerin kendi doğrulama testleri (pytest + vitest) |

Bu dizini değiştirme yetkisi `INFRA-*` (ilk sürüm) ve `API-*` görevlerindedir.
