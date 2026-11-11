# docker/data: tam yerel yığın (DATA-12)

`docker/docker-compose.yml` üç servisi birlikte çalıştırır. Hepsi yalnızca
`127.0.0.1`'e bağlanır:

| Servis | Port | İmaj |
| --- | --- | --- |
| `api` | 8000 | `docker/data/api.Dockerfile`: `services/api`, `uv.lock`'tan kurulur |
| `oxigraph` | 7878 | `ghcr.io/oxigraph/oxigraph:0.5.8` (services/data'daki pyoxigraph ile aynı sürüm), SPARQL `/query`, `/update`, `/store` |
| `bitcoind` | 18443 | `docker/bitcoind`: Bitcoin Core 29.0, regtest |

```bash
docker compose -f docker/docker-compose.yml up -d --build --wait
curl http://127.0.0.1:8000/events
CAMPUS_TICKETS_STACK=1 uv run pytest -m stack tests/data/test_stack.py
docker compose -f docker/docker-compose.yml down -v
```

API'nin organizatör ve kapı uçları cihaz token'ı ister (API-13). Yığın varsayılan
olarak yalnızca yerel bir organizatör tanır (`stack-organizer`, token
`stack-organizer-token`); yığın testleri bunu kullanır. Paylaşılan her ortamda
`CAMPUS_TICKETS_API_TOKENS`'ı kendi kayıtlarınızla verin
(`uv run python -m campus_tickets_api.auth new organizer panel-1`).

```bash
curl -X POST http://127.0.0.1:8000/events -H 'Authorization: Bearer stack-organizer-token' \
  -H 'Content-Type: application/json' -d @event.json
```

Temel imajlar özetle (digest) sabitlenmiştir; Python bağımlılıkları `uv.lock`'tan
`--locked` ile kurulur. `api.Dockerfile.dockerignore` derleme bağlamını depo
kökünden yalnızca gereken dosyalara indirir.

v1'de API verisini hâlâ bellekte tutar ve sahte zincir kullanır. `OXIGRAPH_URL` ve
`BITCOIN_RPC_*` ortam değişkenleri, API'yi Oxigraph'a ve bitcoind'e bağlayacak v2
görevleri (API-02, DATA-02, CHAIN-08) için şimdiden verilir. Signet düğümü ayrıdır:
`docker/chain/`.

> Not: kökteki `.gitignore`, çalışma verisi için `docker/**/data/` kalıbını yok
> sayar; bu klasör de o kalıba uyar. Buraya yeni dosya eklerken `git add -f` gerekir
> (izlenen dosyalar etkilenmez).
