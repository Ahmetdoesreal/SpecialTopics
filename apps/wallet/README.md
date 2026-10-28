# apps/wallet

The ticket holder's wallet: a phone-first web app that holds the holder key,
shows tickets and signs gate challenges.

> **Uyarı / Warning — v3'e kadar anahtar şifresiz, yalnızca signet.**
> Until v3 (`WALLET-03`) the recovery phrase is stored **unencrypted** in this
> browser's IndexedDB. Anyone with access to the device or browser profile can
> read it. Use it **only on signet**: signet coins have no value. Never import
> a phrase that controls real bitcoin.

## Keys (WALLET-01)

- A 12-word BIP39 recovery phrase (128-bit entropy, English wordlist) is
  generated with `crypto.getRandomValues` (via `@scure/bip39`).
- The holder key is derived with BIP32 at `m/84'/1'/0'/0/0`: the BIP84 layout
  with coin type `1`, which all test networks (signet) use. It is a compressed
  secp256k1 key (33 bytes) and is what the organizer puts in the ticket's
  P2WSH script and what the gate checks signatures against.
- Only the phrase and public metadata are stored; private keys are derived
  in memory when needed.
- The backup screen (showing and confirming the words) is `WALLET-02`; PIN
  encryption is `WALLET-03`.

## Run

```bash
npm run dev --workspace @campus-tickets/wallet
```

Open http://127.0.0.1:5175.

## Bilet devri isteği (WALLET-10)

Kullanılmamış, devir hakkı kalmış her biletin kartında "Devret" düğmesi vardır.
Form alıcının cüzdan anahtarını (alıcının "Bilet anahtarı" QR'ı okutularak ya da
yapıştırılarak) ve anlaşılan fiyatı alır, sonra `POST /tickets/{id}/transfers`
gönderir. Ödeme sistem dışında yapılır; hediye için fiyat 0'dır.

Cüzdan, sunucudaki yeniden satış kurallarını (API-07) yazarken de denetler:
anahtar biçimi, kendi anahtarına devir, fiyatın yeniden satış üst sınırını ve ilk
fiyatı aşmaması, en çok 3 devir. Sunucunun `rule_violation` ve `transfer_pending`
yanıtları aynı Türkçe metinlerle ilgili alanda gösterilir. İstek kabul edilince
"beklemede" durumundadır; zincirdeki taşıma API-08 ile gelir.

`src/api/mockWalletApi.js`, sözleşme biçimli bir bellek içi API'dir; testler ve
sunucusuz geliştirme için aynı kuralları uygular.

## Geçmiş etkinlik biletleri (WALLET-13)

Etkinliği biten biletler "Geçmiş etkinlikler" bölümünde, en yeni etkinlik üstte
listelenir. Bu kartlarda işlem düğmesi yoktur; rozet katılımı gösterir:

| Rozet | Koşul |
| --- | --- |
| ✓ Katıldım | bilet `used` ya da `checked_in_at` dolu (giriş saati de gösterilir) |
| – Katılmadım | etkinlik bitti, bilet kullanılmadı |
| ✕ Geçersiz | bilet `void` |

v1'de bu bilgi sözleşme biçimli veriden gelir: `?demo` ile açılan cüzdan
(`src/data/demoTickets.js`), cüzdanın anahtarı için bugüne göre tarihlenmiş biri
katılınmış, biri kaçırılmış iki geçmiş ve bir yaklaşan bilet gösterir. Gerçek
bilet durumu ve check-in kayıtlarına bağlantı v2'dedir (WALLET-05, WALLET-14).

```bash
npm run dev --workspace @campus-tickets/wallet   # http://127.0.0.1:5175/?demo
```
