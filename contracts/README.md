# contracts/

Tek doğru kaynak (single source of truth). Servisler ve uygulamalar bu
dosyalara uyar; bir uyuşmazlık olduğunda bu dizindeki tanım geçerlidir.

| Dosya | İçerik |
| --- | --- |
| `openapi.yaml` | `services/api` HTTP uçları (OpenAPI 3.1) |
| `schemas/error.schema.json` | Hata formatı (RFC 9457 `application/problem+json`) |
| `gate-message-v1.md` | Domain-separated gate challenge/response mesaj formatı v1 |
| `schemas/gate-*.schema.json` | Gate challenge, yanıt, doğrulama sonucu, offline bilet listesi ve çevrimdışı girişlerin senkronu (`gate-sync`, API-12) |
| `bitcoin-params.json` | Çıktı değeri (1000 sat), dust limitleri, CLTV (`event_end_block + 288`), resale kuralları |
| `test-vectors/` | Diller arası ortak test vektörleri |
| `test-vectors/wallet-gate-v1.json` | Cüzdanın kendi koduyla imzaladığı gate yanıtları (WALLET-09; `node contracts/tools/gen_wallet_vectors.mjs`); API `tests/api/test_wallet_vectors.py` ile hepsini kabul eder |
| `tests/` | Sözleşmelerin kendi doğrulama testleri (pytest + vitest) |

Bu dizini değiştirme yetkisi `INFRA-*` (ilk sürüm) ve `API-*` görevlerindedir.

## Hata kodları (API-03)

Her hata `application/problem+json` gövdesidir; gövdedeki `status` HTTP durumuyla
aynıdır ve üst düzey `code` her yerde tek bir durumla gelir. İstemciler `code`
üzerinden karar verir; `title` ve `detail` insan içindir. Yeni bir kod hem
`services/api/src/campus_tickets_api/problems.py` içindeki `ERROR_CODES`'a hem bu
tabloya eklenir (`tests/api/test_error_codes.py` ikisini de kaynak koda karşı denetler).

| Durum | `code` | Ne zaman |
| --- | --- | --- |
| 400 | `bad_request` | İstek çözümlenemedi (çerçeve düzeyi) |
| 401 | `unauthorized` | Bearer belirteci yok ya da tanınmıyor |
| 403 | `role_not_allowed` | Belirtecin rolü bu işlemi çağıramaz |
| 403 | `gate_mismatch` | Kapı belirteci başka bir kapı için kullanıldı |
| 403 | `forbidden` | Diğer yasaklar (çerçeve düzeyi) |
| 404 | `not_found` | Kaynak ya da yol yok |
| 405 | `method_not_allowed` | Yol var, yöntem yok (`Allow` başlığıyla) |
| 406 | `not_acceptable` | İstenen medya türü sunulmuyor |
| 409 | `event_not_editable`, `event_not_draft` | Etkinlik taslak değil |
| 409 | `ticket_used`, `ticket_void`, `ticket_not_assigned`, `ticket_not_unassigned` | Biletin durumu işleme uymuyor |
| 409 | `output_spent`, `ticket_changed` | Biletin zincir çıktısı istekten sonra değişti |
| 409 | `transfer_pending`, `transfer_not_pending`, `transfer_not_flagged` | Devir isteğinin durumu işleme uymuyor |
| 409 | `no_lock_height`, `lock_not_open`, `already_released` | Hatıra (CLTV) harcaması henüz/artık yapılamaz |
| 409 | `assignment_pending` | Bilet için başka bir anahtara atama zincire gönderildi, sonucu bekleniyor |
| 413 | `payload_too_large` | Gövde 65536 bayttan büyük |
| 414 | `uri_too_long` | Yol + sorgu 2048 bayttan uzun |
| 415 | `unsupported_media_type` | Gövde JSON olarak bildirilmemiş (`Content-Type` yok ya da başka) |
| 422 | `validation_failed` | Girdi hatalı; `errors[]` alan başına bir kayıt (`required`, `unknown_field`, `out_of_range`, `invalid_cursor`, `too_deep`, ...) |
| 422 | `rule_violation` | Yeniden satış kuralı çiğnendi (`errors[]` hangi kural) |
| 422 | `invalid_psbt`, `invalid_tx` | İmzalı PSBT ya da ham işlem geçersiz |
| 500 | `internal_error` | Beklenmeyen hata; ayrıntı verilmez |
| 502 | `chain_error` | Bitcoin düğümü işlemi reddetti ya da yanıt vermedi |
| 503 | `store_unavailable` | Oxigraph'a ulaşılamıyor; sonra yeniden deneyin (`Retry-After` varsa o kadar saniye sonra) |
| 503 | `chain_outcome_unknown` | Atama imzalanıp gönderildi ama düğüm yanıt vermedi; aynı isteği yineleyin, aynı işlem yeniden gönderilir |

### Sınırlar ve sayfalama

- Gövde en çok 64 KiB, yol + sorgu en çok 2048 bayt, JSON en çok 32 düzey iç içe.
- `GET /events`, `/tickets`, `/transfers` sayfalıdır: `limit` (1–500, varsayılan
  100) ve `cursor`. Yanıtta `X-Total-Count` (tüm sayfalardaki öğe sayısı) ve, devamı
  varsa, `Link: <?...&cursor=...>; rel="next"` bulunur. Bağlantı yalnız sorgu
  içerir; çağrılan URL'ye göre çözülür, böylece `/api` önekli bir vekilin
  arkasında da doğru kalır. İmleç bir anahtar imlecidir (son öğenin sıralama
  anahtarı): sayfalar arasında eklenen ya da silinen bir öğe eski bir öğeyi
  tekrarlatmaz ya da atlatmaz.
