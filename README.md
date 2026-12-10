# Campus Concert Tickets on Bitcoin Signet

Kampüs etkinlikleri için Bitcoin signet üzerinde bilet sistemi (SEN0401).
Biletler zincir üstü çıktılardır (UTXO); kapıda giriş, bilet sahibinin
anahtarıyla imzalanmış tek kullanımlık bir challenge ile doğrulanır.

> **Uyarı:** Sistem yalnızca **signet/regtest** içindir; gerçek Bitcoin
> (mainnet) ile kullanmayın. Cüzdanın kurtarma kelimeleri PIN ile şifrelenip
> yalnızca o tarayıcıda saklanır (WALLET-03).

**Son sürüm: v1.0.1** (10 Aralık 2026). Bkz.
[sürüm notları](docs/releases/v1.0.1.md) (ilk sürüm:
[v1.0.0](docs/releases/v1.0.0.md), [test raporu](docs/releases/test-report-v1.0.0.md)). Yayınlanmış imajlarla
çalıştırmak için: `docker/setup.sh --release v1.0.1`.
Kurulum ve bütün özelliklerin ekran görüntülü anlatımı:
[kullanım kılavuzu](docs/guide/README.md).

## Monorepo yapısı

| Dizin | Modül | İçerik |
| --- | --- | --- |
| `contracts/` | INFRA / API | OpenAPI, hata formatı, gate mesaj formatı v1, ortak test vektörleri (tek doğru kaynak) |
| `services/api/` | API | FastAPI HTTP servisi (HTTP uçlarını yalnızca bu servis açar) |
| `services/data/` | DATA | Oxigraph deposu ve SPARQL sorguları (kütüphane) |
| `services/chain/` | CHAIN | Script, PSBT ve Bitcoin Core RPC işlemleri |
| `packages/model/` | MODEL | JSON-LD, RDF ve SHACL modeli (kütüphane) |
| `packages/ui/` | MODEL | Ortak UI bileşenleri |
| `apps/organizer-panel/` | PANEL | Organizatör paneli |
| `apps/gate-scanner/` | GATE | Kapı tarayıcı uygulaması |
| `apps/wallet/` | WALLET | Bilet cüzdanı |
| `apps/reports/` | MODEL | Rapor ekranı |
| `docker/` | INFRA / DATA | Compose dosyaları ve imajlar |
| `tests/<modül>/` | ilgili modül | Modül testleri |
| `docs/releases/` | INFRA / DATA | Sürüm notları ve test raporları |
| `docs/guide/` | DATA | Kurulum ve kullanım kılavuzu (ekran görüntüleriyle) |

Modül dizinleri ilgili görevlerde oluşturulur. Görev sırası ve kurallar için
proje planına bakın.

## Gereksinimler

Sürümler sabittir (kesim tarihi: 5 Haziran 2026):

- Python **3.12.10** ve [uv](https://docs.astral.sh/uv/) **0.7.3**
- Node.js **22.14.0** ve npm 10.9.2
- Docker Compose (regtest düğümü için)

## Geliştirme

```bash
uv sync --frozen          # Python bağımlılıkları
npm ci                    # JS bağımlılıkları

uv run ruff check .       # Python lint
uv run pytest             # Python testleri
npm run lint              # JS lint
npm test                  # vitest
```

Regtest düğümü:

```bash
docker compose -f docker/docker-compose.yml up -d bitcoind
```

## Commit kuralı

`type(scope): [GOREV-KODU] açıklama`, ör. `feat(api): [API-01] add /events CRUD endpoints`.
Yalnızca görevle ilgili dosyalar `git add <dosya-yolu>` ile stage edilir.
