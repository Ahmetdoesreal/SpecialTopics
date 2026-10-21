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
