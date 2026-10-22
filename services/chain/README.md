# services/chain

Bilet çıktıları için Bitcoin script, PSBT ve Bitcoin Core RPC yardımcıları.
**Yalnızca signet ve regtest**; mainnet adresi üretilmez.

## Bilet script'i (CHAIN-01)

```
OP_IF
    <holder> OP_CHECKSIGVERIFY <club> OP_CHECKSIG                       # 2-of-2
OP_ELSE
    <lock_height> OP_CHECKLOCKTIMEVERIFY OP_DROP <holder> OP_CHECKSIG   # CLTV sonrası yalnız holder
OP_ENDIF
```

```python
from campus_tickets_chain import TicketScript, lock_height_for

ticket = TicketScript.from_hex(holder_hex, club_hex, lock_height_for(event_end_block))
ticket.witness_script      # bayt
ticket.script_pubkey       # OP_0 <sha256(script)>
ticket.address("signet")   # tb1q...
```

- Kilit yüksekliği varsayılanı `event_end_block + 288` (`contracts/bitcoin-params.json`); `delta_blocks` ile değiştirilebilir.
- Açık anahtarlar 33 bayt sıkıştırılmış ve eğri üzerinde olmalı; holder ve club farklı olmalı.
- Adres yalnızca `regtest` (`bcrt1…`) ve `signet` (`tb1…`) için üretilir.

## Mint (CHAIN-04)

`campus_tickets_chain.mint.mint_tickets(wallet, club_pubkey, count)` bir etkinliğin
tüm biletlerini **tek işlemde** üretir: her bilet, kulüp anahtarına kilitli 1000 sat'lık
bir P2WPKH çıktısıdır (vout `0 .. count-1`); cüzdan girdileri ekler, para üstü en sona gider.

- `createrawtransaction` aynı adresi iki kez kabul etmediği için çıktılar burada
  serileştirilip `fundrawtransaction`'a verilir (`tx.serialize_unsigned`).
- Yayından önce çıktılar (değer, script, sıra) ve `testmempoolaccept` kontrol edilir;
  hata olursa kilitlenen girdiler serbest bırakılır. `broadcast=False` kuru çalıştırmadır.
- `tx.dust_limit` Bitcoin Core'un formülüdür: P2WPKH 294, P2WSH 330 sat
  (`contracts/bitcoin-params.json` ile aynı; regtest testi düğüm politikasıyla doğrular).
- `rpc.BitcoinRpc`: stdlib JSON-RPC istemcisi; kullanıcı/parola ya da `.cookie`,
  tutarlar `Decimal`.
