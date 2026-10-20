# docker/

| Yol | İçerik | Sahip |
| --- | --- | --- |
| `docker-compose.yml` | Yerel yığın; şu an yalnızca regtest `bitcoind` | INFRA-00, sonra DATA |
| `bitcoind/Dockerfile` | Bitcoin Core 29.0, SHA256 doğrulamalı indirme | INFRA-00 |
| `<modül>/` | Modüllerin kendi imajları (ör. `chain/` signet düğümü) | ilgili modül |

```bash
docker compose -f docker/docker-compose.yml up -d bitcoind
docker compose -f docker/docker-compose.yml exec bitcoind \
  bitcoin-cli -regtest -rpcuser=regtest -rpcpassword=regtest getblockchaininfo
```

RPC kimlik bilgileri yalnızca regtest içindir (`BITCOIN_RPC_USER`,
`BITCOIN_RPC_PASSWORD` ile değiştirilebilir). Port yalnızca `127.0.0.1`'e bağlanır.
