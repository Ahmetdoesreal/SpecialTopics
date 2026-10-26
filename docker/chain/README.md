# docker/chain: signet düğümü (CHAIN-10)

Kulüp cüzdanı için Bitcoin Core 29.0 signet düğümü. Signet coin'lerinin değeri
yoktur; bu düğüm yalnızca signet'te çalışır. İmaj, `../bitcoind/Dockerfile`'daki
sabitlenmiş ve SHA256 ile doğrulanmış Bitcoin Core'dur.

```bash
export SIGNET_RPC_PASSWORD='uzun-rastgele-bir-parola'
docker compose -f docker/chain/compose.yml up -d
docker compose -f docker/chain/compose.yml logs -f signet      # eşzamanlama
```

| Ayar | Değer | Neden |
| --- | --- | --- |
| RPC | `127.0.0.1:38332`, kullanıcı `club` (`SIGNET_RPC_USER`) | yalnızca bu makineden erişilir; parola zorunludur |
| P2P | `38333` | düğüm eşlere bağlanır |
| `prune=2000` | ~2 GB blok deposu | bilet çıktıları `gettxout` ile (UTXO kümesi) okunur, `txindex` gerekmez |
| `fallbackfee` | 2 sat/vB | ücret tahmini oluşana kadar |

İlk eşzamanlama zincirin boyuna göre birkaç saat sürebilir. Düğüm hazır olunca
cüzdanı fonlamak ve ücret UTXO havuzunu kurmak için:

```bash
uv run python -m campus_tickets_chain.funding --rpc http://127.0.0.1:38332 \
  --user club --password "$SIGNET_RPC_PASSWORD" status
```

Ayrıntılar `services/chain/README.md` içinde ("Cüzdan fonlama ve ücret havuzu").
