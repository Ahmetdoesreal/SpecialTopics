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
