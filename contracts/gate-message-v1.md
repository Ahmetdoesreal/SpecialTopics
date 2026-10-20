# Gate mesaj formatı v1

Kapıda giriş doğrulaması için challenge/response protokolü. Kapı cihazı bir
challenge QR'ı gösterir, cüzdan bunu okuyup bilet sahibinin anahtarıyla
imzalar ve yanıt QR'ı gösterir. API (`/gate/verify`) ve offline kapı
(`GATE-08`) imzayı bu belgedeki kurallarla doğrular.

Makinece okunur karşılıkları:

- `schemas/gate-challenge.schema.json`
- `schemas/gate-response.schema.json`
- `test-vectors/gate-v1.json`

## 1. Challenge (kapı → cüzdan)

```json
{
  "v": 1,
  "type": "gate-challenge",
  "event_id": "spring-fest-2027",
  "gate_id": "north-1",
  "nonce": "<32 bayt, 64 küçük harf hex>",
  "issued_at": 1767225600,
  "expires_at": 1767225660
}
```

- `nonce` tek kullanımlıktır; aynı nonce ikinci kez kabul edilmez.
- `expires_at - issued_at` en fazla **120 saniyedir**. Süresi geçmiş challenge reddedilir.

## 2. İmzalanan mesaj

Mesaj, aşağıdaki satırların **bu sırayla**, `\n` (LF) ile birleştirilmiş
UTF-8 baytlarıdır. Son satırdan sonra `\n` yoktur.

```
version=1
event_id=<event_id>
gate_id=<gate_id>
ticket_id=<ticket_id>
outpoint=<txid>:<vout>
nonce=<nonce>
issued_at=<issued_at>
expires_at=<expires_at>
```

Alan biçimleri katıdır, böylece hiçbir alan satır sonu ya da `=` içeremez:

| Alan | Biçim |
| --- | --- |
| `event_id`, `gate_id` | `^[A-Za-z0-9_-]{1,64}$` |
| `ticket_id` | mint outpoint'i, `^[0-9a-f]{64}:[0-9]{1,10}$` |
| `outpoint` | biletin güncel outpoint'i, aynı biçim |
| `nonce` | `^[0-9a-f]{64}$` |
| `issued_at`, `expires_at` | Unix saniyesi, ondalık, başında sıfır yok |

## 3. Domain ayrımı ve özet

Özet, BIP340 tarzı **etiketli hash**'tir:

```
tag    = "campus-tickets/gate/v1"
digest = SHA256( SHA256(tag) || SHA256(tag) || message )
```

Bitcoin işlem imzaları çift SHA256 sighash kullanır. Bu etiketli özet onlardan
ayrı bir alandadır, bu yüzden bir gate imzası işlem imzası olarak yeniden
kullanılamaz (ve tersi).

## 4. İmza

- Eğri: **secp256k1**, ECDSA.
- Nonce: RFC 6979 deterministik.
- **Low-S zorunludur**; `s > n/2` olan imza reddedilir.
- Kodlama: 64 bayt kompakt `r || s`, 128 küçük harf hex.
- Anahtar: bilet çıktısının `holder` açık anahtarı, 33 bayt sıkıştırılmış
  (66 hex). Offline kapı bu anahtarı `GATE-07` listesindeki `holder_pubkey`
  alanından alır.

## 5. Yanıt (cüzdan → kapı)

```json
{
  "v": 1,
  "type": "gate-response",
  "event_id": "spring-fest-2027",
  "gate_id": "north-1",
  "ticket_id": "<txid>:<vout>",
  "outpoint": "<txid>:<vout>",
  "nonce": "<challenge'daki nonce>",
  "issued_at": 1767225600,
  "expires_at": 1767225660,
  "pubkey": "<66 hex>",
  "sig": "<128 hex>"
}
```

## 6. Doğrulama sırası

1. `v == 1`, değilse `unsupported_version`.
2. Şemaya uygunluk, değilse `malformed`.
3. `now <= expires_at` ve süre kuralı, değilse `challenge_expired`.
4. Nonce bu kapı tarafından üretilmiş ve kullanılmamış, değilse `nonce_reused` / `unknown_nonce`.
5. `pubkey`, biletin güncel `holder_pubkey`'i ile aynı, değilse `not_holder`.
6. Low-S ve imza geçerliliği, değilse `bad_signature`.
7. Bilet daha önce kullanılmamış, değilse `already_used` (ilk giriş saati döner).

Red sebepleri `schemas/gate-response.schema.json` içindeki `GateVerifyResult.reason` enum'u ile aynıdır.
