# docker/

| Yol | İçerik | Sahip |
| --- | --- | --- |
| `setup.sh` | Tek komutla kurulum: API + Oxigraph + regtest `bitcoind` | DATA-14 |
| `docker-compose.yml` | Yerel yığın (`api`, `oxigraph`, `bitcoind`) | INFRA-00, DATA |
| `release.py` | Sürüm, etiket kontrolü, imaj etiketleri ve sürüm notları | DATA-14 |
| `data/api.Dockerfile` | API imajı | DATA |
| `bitcoind/Dockerfile` | Bitcoin Core 29.0, SHA256 doğrulamalı indirme | INFRA-00 |
| `<modül>/` | Modüllerin kendi imajları (ör. `chain/` signet düğümü) | ilgili modül |

## Tek komutla kurulum (DATA-14)

```bash
docker/setup.sh                    # bu checkout'tan imajları derle ve başlat
docker/setup.sh --release v1.0.1   # derlemek yerine yayınlanmış imajları çek
docker/setup.sh --status           # ne çalışıyor, adresler
docker/setup.sh --down             # durdur (veri kalır)
docker/setup.sh --reset --yes      # durdur ve yığının veri hacimlerini sil
```

Diğer seçenekler: `--gate ID` (kapı cihazı, varsayılan `north-1`),
`--registry YOL` (v1.0.1 ve sonrası için varsayılan `ghcr.io/ahmetdoesreal/specialtopics`), `--dry-run`
(docker komutlarını çalıştırmadan yazar), `--no-wait`, `--help`.

İlk çalıştırma:

- `docker/.env` dosyasını yazar (izin 600): rastgele RPC kullanıcı/parolası ve
  yeni bir organizatör ile bir kapı anahtarının sha256 özetleri.
- Anahtarların kendisini **bir kez** ekrana basar ve `docker/.secrets/tokens`
  dosyasında saklar (izin 600). Sonraki çalıştırmalar iki dosyayı da korur.
- Her iki yol da `.gitignore`'dadır; `CAMPUS_TICKETS_ENV_FILE` ve
  `CAMPUS_TICKETS_SECRETS_DIR` ile başka yere alınabilir.
- Yığın zaten çalışmıyorsa portları (`8000`, `7878`, `18443`) önceden kontrol
  eder; doluysa `CAMPUS_TICKETS_API_PORT`, `CAMPUS_TICKETS_OXIGRAPH_PORT`,
  `CAMPUS_TICKETS_BITCOIND_PORT` ile değiştirin.

Her şey yalnızca `127.0.0.1`'e bağlanır. Düğüm regtest'tir; RPC bilgileri
`docker/.env` içindedir.

Elle başlatmak için (kimlik bilgileri `.env`'den ya da varsayılan `regtest`):

```bash
docker compose -f docker/docker-compose.yml up -d bitcoind
```

## Sürüm ve imajlar

Sürüm tek kaynaktan gelir: `pyproject.toml` ve `package.json` dosyalarındaki
sürümlerin hepsi aynı olmalıdır (`python docker/release.py version` kontrol eder).

İmajlar `<registry>/api` ve `<registry>/bitcoind` olarak iki etiketle yayınlanır:
`X.Y.Z` ve `X.Y`. `latest` kullanılmaz. Her imaj OCI etiketleri taşır
(`org.opencontainers.image.version`, `.revision`, `.source`); API ayrıca
`CAMPUS_TICKETS_VERSION` ortam değişkenini bilir.

```bash
python docker/release.py version              # 1.0.1
python docker/release.py check-tag v1.0.1     # etiket sürümle uyuşuyor mu
python docker/release.py tags 1.0.1 ghcr.io/ahmetdoesreal/specialtopics
python docker/release.py notes v1.0.1         # önceki etiketten bu yana notlar (etiket var olmalı)
```

## Sürüm hattı (`.github/workflows/release.yml`)

`vX.Y.Z` biçiminde bir etiket gönderildiğinde çalışır:

1. **verify**: etiket, projedeki sürümle uyuşmalı.
2. **ci** ve **gate-e2e**: `ci.yml` ve `gate-e2e.yml` aynen yeniden çalışır
   (`workflow_call`). Biri kırmızıysa yayın olmaz.
3. **images**: iki imaj derlenip GHCR'a gönderilir; özetler (digest) kaydedilir.
4. **release**: GitHub sürümü, conventional commit'lerden üretilen notlar ve
   imaj özetleriyle oluşturulur.

Kullanılan action'lar tam SHA ile sabitlenmiştir.
