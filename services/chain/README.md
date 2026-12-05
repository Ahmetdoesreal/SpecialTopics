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

## Bileti yeni sahibine taşıyan PSBT (CHAIN-07)

`campus_tickets_chain.move.build_move_psbt(wallet, ticket, new_holder_pubkey, club_pubkey, lock_height)`
bir bileti bir sonraki sahibine taşıyan imzasız PSBT'yi kurar. İki durumda da kullanılır:

| Taşıma | Girdi (`TicketInput`) | Çıktı |
| --- | --- | --- |
| İlk atama | `TicketInput.mint_output(outpoint, club_pubkey, 1000)`: kulübün P2WPKH mint çıktısı | yeni sahibin `TicketScript` P2WSH'si, **vout 0** |
| Transfer | `TicketInput.holder_output(outpoint, holder_script, 1000)`: mevcut sahibin P2WSH'si | aynı |

- Bilet değerini korur (1000 sat). Ücreti kulüp cüzdanı öder: `walletcreatefundedpsbt`
  cüzdan girdileri ekler, para üstü **vout 1**'e gider. PSBT'nin girdileri cüzdanda
  kilitlenir; PSBT burada reddedilirse ya da `release_move` çağrılırsa serbest bırakılır.
- Önce bilet çıktısı `gettxout` ile doğrulanır (mempool dahil harcanmamış, beklenen
  değer ve script). Core harcanmış girdiyle de PSBT kurabildiği için bu kontrol şarttır.
- Kulübün atanmamış biletleri de cüzdan coin'idir. Fonlama sırasında geçici olarak
  kilitlenir; hiçbir ücret girdisi bir bilet çıktısı olamaz.
- Core IF/ELSE bilet script'inin boyutunu çıkaramaz. Transferde girdi ağırlığı en kötü
  durumla verilir (`ticket_input_weight`: iki imza + seçici + script).
- Dönen PSBT'de bilet girdisinin `witness_utxo` alanı (transferde ayrıca `witness_script`)
  ve vout 0'ın `witness_script` alanı doldurulur. `check_move_psbt` doğrular: bilet girdisi
  bir kez harcanır, vout 0 aynı değerle yeni sahibin script'ine gider, en fazla bir para üstü
  vardır ve para üstü bir bilet script'ine gitmez.
- Segwit olduğu için txid imzadan önce bellidir (`MovePsbt.txid`); bilet `txid:0`'a taşınır.
- İmzalama imzacılara bırakılır. Atamada kulüp cüzdanı tek başına imzalar
  (`walletprocesspsbt`). Transferin 2-of-2 tanığı `CHAIN-02`'dedir.
- `psbt.Psbt`: BIP174 v0 okuyucu/yazıcı; bilinmeyen alanları bayt bayt korur.

## Cüzdan fonlama ve ücret havuzu (CHAIN-10)

`campus_tickets_chain.funding` kulüp cüzdanını açar (yoksa oluşturur), fonlar ve
ücret UTXO havuzunu dolu tutar. Mainnet'i reddeder; yalnızca regtest ve signet.

Her bilet taşıma işlemi ücretini kulübün onaylı bir coin'iyle öder. Tek büyük
coin olsaydı taşımalar sıraya girerdi: her biri bir öncekinin onaysız para
üstünü harcardı. Havuz, `campus-tickets/fee-pool` etiketli `count` adet
`utxo_sat` büyüklüğünde coin tutar (varsayılan 20 × 10.000 sat); böylece aynı
blokta birçok taşıma fonlanabilir. Doldurma işlemi bilet büyüklüğündeki
(1.000 sat) coin'leri ve mevcut havuz coin'lerini kilitleyerek harcamaz.

| Ağ | Fonlama |
| --- | --- |
| regtest | `mine`: cüzdana 101 blok kazar |
| signet | `address`: faucet'e yapıştırılacak adres; `wait --min-sat N`: ödeme onaylanana kadar bekler |

```bash
F="uv run python -m campus_tickets_chain.funding --rpc http://127.0.0.1:38332 --user club --password $SIGNET_RPC_PASSWORD"
$F address                 # signet faucet'e bu adresi verin
$F wait --min-sat 250000   # ~10 dk'lık bloklar: onay bekler
$F refill --fee-rate 2     # havuzu 20 coin'e tamamlar
$F status
```

### Bölme ve düşük bakiye uyarısı (CHAIN-11)

`split`, havuzda eksik coin'leri cüzdanın en büyük yedek coin'lerinden üretir.
Girdileri Core seçmez; plan (`plan_split`) yalnızca onaylı, havuz dışı ve bilet
büyüklüğünden (1.000 sat) büyük coin'leri kullanır, bu yüzden hiçbir şey
kilitlenmez. Para yetmezse yetebildiği kadar coin üretir ve kaçının eksik
kaldığını söyler. Ücret boyut tahmini yukarı yuvarlanır (girdi 68, çıktı 31 vB),
böylece ödenen oran istenenin altına inmez; 2.000 sat'tan küçük para üstü
bilet sanılmasın diye ücrete bırakılır. İşlem `testmempoolaccept`'ten geçmeden
yayınlanmaz.

`status` ve `check` kalan taşıma sayısını gösterir: havuz coin'leri artı yedek
bakiyenin `utxo_sat`'a bölümü. `check` cron için çıkış kodu döner:

| Kod | Durum | Ne zaman |
| --- | --- | --- |
| 0 | yeterli | kalan taşıma eşiğin üstünde (varsayılan `count/2`, `--warn-moves`) |
| 2 | düşük | eşiğin altında, havuz yedek bakiyeyle doldurulamıyor ya da havuz boş |
| 3 | kritik | ücret ödeyecek para yok: devirler başarısız olur |

```bash
$F split --fee-rate 2      # yedek coin'leri havuz coin'lerine böler
$F check || echo "kulüp cüzdanı fonlanmalı"
```

Signet düğümü için `docker/chain/` bölümüne bakın.

## Bilet çıktılarının harcanmasını izleme (CHAIN-12)

`campus_tickets_chain.watch.SpendWatcher(rpc, outpoints, start_height=None)`
izlenen bilet çıktılarının harcanmasını düğümü yoklayarak bildirir:

| Olay | Ne zaman |
| --- | --- |
| `mempool` | harcayan işlem mempool'da (`gettxspendingprevout`); RBF ile değişirse yeniden |
| `confirmed` | harcama etkin zincirdeki bir blokta |
| `reorged` | onaylı harcamayı içeren blok zincirden çıktı; çıktı yeniden "onaysız" sayılır |

Bloklar `start_height`'tan (varsayılan: izleyicinin oluşturulduğu andaki uç)
sırayla taranır, iki yoklama arasında harcama kaçmaz. Son 144 blok reorg tespiti
için hatırlanır. `run(on_event, interval_s=10, stop=...)` bir iş parçacığında
sürekli yoklar; düğüm hataları `on_error`'a gider. Ek bağımlılık yoktur; ZMQ
(`hashblock`/`rawtx`) bildirimi gelince `poll()` çağrılarak gecikme azaltılabilir.

## İki harcama yolu için witness (CHAIN-02)

`campus_tickets_chain.sighash` ve `campus_tickets_chain.witness`, bilet çıktısını
harcayan imzaları kontrol eder ve witness yığınını kurar. İmzalamanın kendisi
imzacılarda kalır (club cüzdanı, sahip cüzdanı).

| Yol | Witness (alttan üste) | Koşul |
| --- | --- | --- |
| `cooperative` (sahip + club) | `<club_sig> <holder_sig> 01 <witness_script>` | her zaman |
| `holder_only` (hatıra) | `<holder_sig> <boş> <witness_script>` | `nLockTime ≥ lock_height` (blok yüksekliği), girişte `nSequence ≠ 0xffffffff` |

- `ticket_sighash(tx, index, script, value)`: imzalanan BIP143 özeti (script code = witness script).
- `check_signature(sig)`: Core'un kabul ettiği biçim: katı DER (BIP66), düşük S (BIP62),
  yalnızca `SIGHASH_ALL`. `der_signature(r, s)` S'yi düşük S'ye çevirerek kodlar.
- `cooperative_witness`, `holder_only_witness`, `ticket_witness(script, path, ...)`;
  `witness_path(stack, script)` bir yığının hangi dalı kullandığını söyler.
- `check_spend(tx, index, script, path)`: CLTV'nin zincirde kontrol edeceği koşulları
  önceden kontrol eder.
- PSBT: `add_partial_signature` (BIP174 `PSBT_IN_PARTIAL_SIG`), `finalize_ticket_input`
  (kısmi imzalardan son witness; girişte yalnızca witness UTXO ve son witness kalır),
  `extract_transaction`.

`tests/chain/test_witness_regtest.py`, Bitcoin Core'un iki yolu da kabul ettiğini,
yanlış imzacıyı (`script-verify-flag-failed`) ve kilit yüksekliğinden önceki
harcamayı (`non-final`) reddettiğini, `finalizepsbt` çıktısının bizim
`finalize_ticket_input` + `extract_transaction` sonucumuzla aynı olduğunu doğrular.
Sınır yükseklikleri CHAIN-03'te test edilir.

## Zaman kilidi sınırları (CHAIN-03)

`timelock.py`, tek imzalı (holder-only) yolun ne zaman açıldığını hesaplar:

- Script (BIP65): girdinin `nSequence` değeri `0xffffffff` olmamalı, `nLockTime`
  bir blok yüksekliği (< 500 000 000) ve `>= lock_height` olmalı.
- Kesinlik (finality): `nLockTime = L` olan işlem ancak `L`'den yüksek bir
  bloğa girer. `nLockTime = lock_height` ile en erken blok `lock_height + 1`'dir
  (`first_spend_height`).
- Sonuç: tip `lock_height`'a ulaştığında işlem mempool'a girer.
  `holder_only_locktime(script, tip)` tip'i döner (Core cüzdanının fee sniping
  önlemiyle aynı seçim); tip daha düşükse `TimelockError` kaç blok kaldığını söyler.

Bitcoin Core 29 regtest'te doğrulanan durumlar:

| Durum | Sonuç |
| --- | --- |
| kilit öncesi, `nLockTime = tip` | script hatası (CLTV) |
| kilit öncesi, `nLockTime = lock_height`, tip = lock − 1 | `non-final` |
| tip = lock_height | kabul; işlem `lock_height + 1` yüksekliğindeki bloğa girer |
| kilit öncesi, ortak (holder + club) yol | kabul |
| kilit sonrası, `nLockTime = lock − 1` | script hatası |
| kilit sonrası, `nSequence = 0xffffffff` | script hatası (CLTV devre dışı) |
| kilit sonrası, zaman damgası `nLockTime` | script hatası (tür uyuşmazlığı) |
| club ya da başka anahtarın imzası | script hatası |
| başka tutar, `nLockTime` ya da çıktı için imza | script hatası |
| yüksek S, boş, sighash baytı eksik/NONE, kesik, DER olmayan imza | `check_signature` reddeder; Core da reddeder |

Birim testleri sınır değerleri kapsar: 1, 16/17, 127/128, 255/256,
32767/32768, 8388607/8388608 ve 499 999 999 yüksekliklerinin minimal script
kodlaması, `lock_height_for`'un 500 000 000 sınırı, finality kuralının uçları.

```bash
BITCOIND=/yol/bitcoind uv run pytest tests/chain/test_timelock_unit.py \
  tests/chain/test_timelock_regtest.py tests/chain/test_wrong_signatures_regtest.py
```

## 300 çıktı, ücret tahmini, bölme ve dust (CHAIN-05)

`mint_fees.mint_event(wallet, club_pubkey, count)` mint'ten önce ücreti ve
boyutu hesaplar, bakiyeyi ve dust sınırını denetler, sonra `mint_tickets` ile
gönderir.

- **Ücret oranı**: `estimatesmartfee` (6 blok, conservative). Sessiz bir signet
  ya da regtest düğümünde veri yoktur; o zaman 1 sat/vB kullanılır. Oran hiçbir
  zaman düğümün `mempoolminfee`/`minrelaytxfee` değerinin altına inmez; 100 sat/vB
  üstü bir tahmin hata sayılır. `fee_rate=` ile oran elle verilebilir.
- **Boyut**: P2WPKH girdi başına 68 vB, çıktı başına 31 vB. 300 bilet + para
  üstü, tek girdiyle **9412 vB**; 1 sat/vB'de toplam maliyet 300 000 + 9 412 sat.
  Regtest testi tahminin gerçek boyuttan en çok girdi sayısı kadar büyük olduğunu
  doğrular (imzalar 71–72 bayt).
- **Bölme**: standart bir işlem en çok 400 000 WU olabilir; 300 çıktı (50 girdiyle
  bile) sığar, bu yüzden mint normalde tek işlemdir ve API tek `mint_txid` kaydeder.
  `max_outputs_per_tx` daha küçük verilirse biletler dengeli gruplara bölünür
  (300 / 120 → 100 + 100 + 100); `EventMint.outpoints` bilet sırasını korur.
- **Dust**: bilet çıktısı P2WPKH dust sınırının (294 sat) altındaysa düğüme hiçbir
  istek gitmez. 294 sat'lık bilet regtest'te kabul edilir. Dust olacak para üstünü
  cüzdan kendisi ücrete ekler.
- **Bakiye**: `getbalances.trusted` tahmini toplamı karşılamıyorsa `MintError`
  eksik tutarı söyler; girdi kilitlenmez.

Tahmini signet düğümüne karşı yazdırmak için:

```bash
uv run python -m campus_tickets_chain.mint_fees --count 300 \
  --rpc-url http://127.0.0.1:38332 --cookie ~/.bitcoin/signet/.cookie --wallet club
uv run python -m campus_tickets_chain.mint_fees --count 300 --fee-rate 1   # düğümsüz
```

## Kayıp bilet için yedek çıktı (CHAIN-14)

`campus_tickets_chain.reissue`: sahibi anahtarını kaybettiğinde club, eski çıktının yerine
**tek bir taze mint çıktısı** (1000 sat P2WPKH, club anahtarı; `CHAIN-04` ile aynı) üretir.
Yeni çıktı sıradan bir atanmamış bilettir ve sahibin yeni anahtarına normal atamayla taşınır.

```python
from campus_tickets_chain import reissue_ticket, ReissueError

result = reissue_ticket(wallet, club_pubkey, "<txid>:<vout>", script_pubkey_hex=recorded_p2wsh)
result.as_dict()  # {"replacement_txid", "replacement_vout", "voided_outpoint"}
```

Eski çıktı 2-of-2 kilitli olduğundan zincirde harcanamaz; "void" bir **depo kaydıdır**
(`void`/`replacedBy`, `API-05` üzerinden `services/data` yazar). Mint'ten önce `check_voidable`
eski çıktıyı `gettxout` (mempool dahil) ile denetler; `ReissueError.code`:

| Kod | Ne zaman |
| --- | --- |
| `output_spent` | çıktı harcanmış ya da bilinmiyor (bilet el değiştirmiş olabilir) |
| `not_a_ticket` | değer 1000 sat değil |
| `script_mismatch` | verilen `script_pubkey_hex` (depodaki P2WSH) tutmuyor |

Kontrol başarısızsa hiçbir şey mint edilmez. `broadcast=False` kuru çalıştırmadır, coin kilitlemez.

## Kulüp ortak imzası, ücret girdisi, finalize ve yayın (CHAIN-08)

`cosign.cosign_move(wallet, psbt, ticket, new_script, signer, current=..., max_fee_sat=50000, broadcast=True)`
CHAIN-07'nin kurduğu taşıma PSBT'sini sahibin imzasıyla alır ve zincire gönderir:

1. PSBT hâlâ kurulan taşıma mı: aynı bilet girdisi ve witness UTXO, vout 0 yeni sahibin
   script'ine aynı değerle, en fazla bir para üstü ve o da bilet script'ine gitmiyor.
   Aksi `not_this_move`.
2. Transferde sahibin kısmi imzası BIP143 özetine karşı doğrulanır; yoksa
   `holder_signature_missing`, tutmuyorsa `bad_holder_signature`. Kulüp bundan önce
   hiçbir şey imzalamaz.
3. Kulüp imzası eklenir, bilet girdisi işbirlikli witness ile finalize edilir.
4. Kulüp cüzdanı ücret girdilerini imzalar ve finalize eder (`walletprocesspsbt`,
   `finalizepsbt`); txid'in değişmediği kontrol edilir.
5. Ücret `max_fee_sat`'ı aşamaz (`fee_too_high`); `testmempoolaccept` reddederse
   (`rejected`) girdilerin kilidi açılır. `broadcast=True` ise `sendrawtransaction`.
   Yalnızca signet ve regtest.

İlk atamada sahip imzası yoktur: bilet girdisi kulübün P2WPKH mint çıktısıdır ve cüzdan
onu ücret girdileriyle birlikte imzalar (`signer=None`).

**Ücret girdisi ekleme**: `add_fee_inputs(wallet, psbt, ticket, new_script)` yalnızca bilet
girdisi ve çıktısı olan (ücretsiz) bir taşıma PSBT'sine kulüp cüzdanından ücret girdileri
ve para üstü ekler. SIGHASH_ALL tüm girdileri kapsadığı için bu kimse imzalamadan önce
yapılmalıdır; imzalı bir PSBT `already_signed` ile reddedilir.

**Kulüp anahtarı** (`club_signer.ClubSigner`): Bitcoin Core özel IF/ELSE script'ini,
PSBT'de anahtarın BIP32 yolu olsa bile imzalamaz (regtest'te denendi). Kulüp imzası bu
yüzden burada libsecp256k1 ile (`coincurve==21.0.0`: sabit zamanlı, RFC 6979, düşük S)
atılır. `ClubSigner.from_wallet(wallet, CLUB_PUBKEY, network=...)` anahtarı kulüp
cüzdanının özel tanımlayıcılarından (`listdescriptors true`) anahtarın `hdkeypath`'i
boyunca BIP32 ile türetir; anahtar yalnızca cüzdanda saklanır. `from_secret` testler
içindir. Her iki yolda da türetilen açık anahtar `CLUB_PUBKEY`'e eşit olmalıdır.
`ecdsa` paketi imzalamada zamanlama yan kanalına açık olduğu (CVE-2024-23342) için
sunucu tarafı imza için kullanılmaz.

## BIP174 uyumu ve bitcoinjs imzaları (CHAIN-09)

`Psbt.from_bytes` artık BIP174'ün bildiği alanlara dair kurallarını Bitcoin Core
gibi uygular: anahtar verisi almayan türler tek baytlık anahtar olmalı; kısmi
imza ve BIP32 anahtarları 33/65 baytlık açık anahtar olmalı; değerler
çözülebilmeli (witness UTXO, son witness yığını, 4 baytlık sighash türü,
parmak izi + 32 bitlik yol); non-witness UTXO harcanan işlemin kendisi olmalı;
imzasız işlem eski serileştirmede, scriptSig ve witness'sız olmalı; PSBT sürümü
yalnızca 0 olabilir ve PSBTv2 (BIP370) alanları reddedilir. Bilinmeyen alanlar
eskisi gibi bayt bayt korunur.

Testler:

| Dosya | Ne |
| --- | --- |
| `tests/chain/fixtures/bip174_vectors.json` | BIP174'ün 20 geçersiz ve 10 geçerli vektörü (BSD-2-Clause), kaynaktan otomatik çıkarıldı, her biri BIP'teki hex ile karşılaştırıldı |
| `tests/chain/test_bip174_unit.py` | Geçersizler reddedilir, geçerliler bayt bayt aynı yazılır; ek bozuk alanlar ve her noktada kesilmiş PSBT |
| `tests/chain/fixtures/bitcoinjs_transfer.json` | Python'un kurduğu devir PSBT'si ve cüzdanın bitcoinjs koduyla (`apps/wallet/src/transfers/transferPsbt.js`) imzalanmış hâli |
| `tests/chain/test_bitcoinjs_unit.py` | bitcoinjs çıktısı bayt bayt okunur, yalnızca imza eklenmiştir, imza BIP143 özetine uyar, kulüp imzasıyla tamamlanır; bozulmuş imza ve başka işleme taşınmış imza reddedilir; `node` varsa canlı imza fixture'ı aynen üretir (RFC 6979) |
| `tests/chain/test_bitcoinjs_regtest.py` | Cüzdan koduyla imzalanan devir regtest'te ortak imzalanıp onaylanır; imza başka alıcıya giden PSBT'ye taşınırsa `bad_holder_signature` |
| `tests/chain/bitcoinjsCompat.test.js` | bitcoinjs aynı vektörlerde aynı kararı verir; Python PSBT'sini okur, cüzdan denetiminden geçirir ve Python'un hesapladığı özeti imzalar |

Fixture'ı yeniden üretmek için (anahtarlar yalnızca test içindir):

```bash
uv run python tests/chain/bitcoinjs_fixture.py
```

Not: bitcoinjs girdisiz işlemleri segwit düzeninde yazdığı için BIP174'ün iki
"0 girdili" geçerli vektörünü okur ama bayt bayt aynı geri yazmaz; Python kodeki
yazar. Bilet devirlerinde her zaman girdi olduğundan bu fark bizi etkilemez.

## Değişiklikleri depo senkronuna olay olarak iletme (CHAIN-13)

`ChainEventFeed` (`campus_tickets_chain.events`) CHAIN-12 izleyicisini çalıştırır ve
gördüğü her harcamaya artan bir sıra numarası (`seq`) verir. Depo senkronu
(`UtxoSync.consume`, DATA-05) uyguladığı son numarayı saklar ve yalnızca sonrasını
ister; iki taraf da durup kaldığı yerden devam edebilir.

```python
feed = ChainEventFeed(rpc, EventJournal("var/chain-events.jsonl"))
threading.Thread(target=feed.run, kwargs={"interval_s": 10}, daemon=True).start()
while True:
    feed.wait(sync.cursor(), timeout=30)   # yeni olay gelince uyanır
    sync.consume(feed, tip_height=rpc.call("getblockcount"))
```

- **Günlük**: her yoklamanın olayları, izleyicinin anlık durumuyla birlikte JSON-lines
  dosyasına tek `write` + `fsync` ile eklenir; parti bir `state` satırıyla kapanır.
  Yazma yarıda kesilirse kapanmamış parti açılışta atılır (hiç dağıtılmamıştır) ve
  geri yüklenen izleyici aynı harcamaları yeniden bulur. Boş yoklama dosyaya yazmaz.
- **Devam**: var olan günlükle açılan besleme izleyiciyi son durumdan kurar, sıradaki
  bloktan tarar, numaralar kaldığı yerden sürer. Kapalıyken olan bir reorg ilk
  yoklamada `reorged` olarak gelir.
- **Ne izlenecek**: tüketici izlenecek çıktıları `follow` ile bildirir. Bir önceki
  `follow`'dan bu yana taranmış bloklar yeni çıktılar için yeniden aranır; böylece
  senkron yetişmeden harcanan bir hareket çıktısı da kaçmaz (`SpendWatcher.rescan`).
- **Sıkıştırma**: `journal.compact(seq)` tüm tüketicilerin uyguladığı olayları atar;
  daha eski bir imleçle okuma `CursorTooOld` verir (depo baştan senkronlanmalı).

Olay satırı `{"seq", "kind", "outpoint", "spending_txid", "block_height", "block_hash"}`;
`kind` `mempool`, `confirmed` ya da `reorged`. Testler: `tests/chain/test_events_unit.py`,
`tests/chain/test_events_regtest.py`, `tests/data/test_chain_feed*.py`.

## Onay takibi, RBF ücret artırma ve mint bildirimleri (CHAIN-06)

**Onay takibi** (`confirmations.ConfirmationTracker`): kulüp cüzdanının kendi
gönderdiği işlemleri (mint, atama, ücret artırma) `gettransaction` ile izler ve her
durum değişikliğini bir kez bildirir: `seen` (mempool'da), `confirmed` (blokta),
`final` (`required` onaya ulaştı, izleme biter), `reorged` (onaylı işlem bloğunu
kaybetti), `stuck` (ilk görüldüğünden `stuck_after` blok sonra hâlâ onaysız),
`replaced` (aynı paraları harcayan başka bir işlem yerini aldı; `replaced_by`),
`conflicted` (çakışan işlem onaylandı) ve `dropped` (mempool'dan düştü).
`snapshot()`/`restore()` durumu JSON olarak saklar; yeniden başlayan takipçi aynı
olayı iki kez bildirmez.

**RBF ücret artırma** (`rbf.bump_fee(wallet, txid, fee_rate=None)`): takılı işlemin
yerine aynı girdileri harcayan, **aynı çıktıları aynı sırada** taşıyan ve farkı
yalnızca para üstünden ödeyen bir işlem kurar, kulüp cüzdanıyla imzalar,
`testmempoolaccept` ile denetler ve yayınlar. Bitcoin Core'un `bumpfee`/`psbtbumpfee`
çağrıları para üstünü rastgele bir konuma taşıdığı için kullanılmaz: bilet
çıktılarının vout'u kayardı. Yayından önce para üstü dışındaki her çıktının
orijinaliyle aynı vout'ta bayt bayt aynı olduğu denetlenir (`outputs_changed`).
Yeni ücret oranı açıkça verilen ya da `conf_target` için tahmin edilen orandır;
hiçbir zaman eski oran + `incrementalrelayfee`'nin (BIP125 kural 4) altında
değildir ve `max_fee_rate`'i (100 sat/vB) aşamaz.

- Mint'in txid'i değiştiği için bilet kimlikleri (`txid:vout`) de değişir:
  `FeeBump.moved` eski kimliği yenisine eşler. Kimlikler ancak `final`'dan sonra
  kaydedilmelidir.
- Yalnızca kulübün tek başına imzalayabildiği işlemler (mint, atama) artırılabilir.
  Transfer sahibin imzasını da ister: `needs_other_signatures` (CPFP gerekir).
- Diğer ret kodları: `confirmed`, `conflicted`, `not_in_mempool`, `fee_too_high`,
  `no_change` (para üstü yok ya da artışı karşılamıyor), `rejected`.

**Mint bildirimleri** (`mint_notices.MintMonitor`): mint sonuçlarını izler
(`add(result, event_id=…)`, bölünmüş mint için `add_all`) ve her takip olayını
Türkçe cümleli bir `MintNotice`'e çevirir: `mint_sent`, `mint_seen`,
`mint_confirmed`, `mint_final` (kesin bilet kimlikleriyle), `mint_stuck`,
`mint_bumped` (`details.moved` ile), `mint_bump_failed`, `mint_replaced`,
`mint_dropped`, `mint_conflicted`, `mint_reorged`. Bildirimler her "sink"e gider:
`JsonlSink(path)` her bildirimi bir JSON satırı olarak ekler, `log_sink` loglar
(sorunlu durumlar WARNING); hata veren bir sink diğerlerini durdurmaz.
`auto_bump=True` ile takılan mint otomatik olarak artırılır ve yerine geçen işlem
izlenir.

```python
monitor = MintMonitor(wallet, sinks=[JsonlSink("mint-notices.jsonl"), log_sink], auto_bump=True)
monitor.add_all(mint_event(wallet, club_pubkey, 300).results, event_id="bahar-senligi-2027")
while monitor.following():
    monitor.poll()
    time.sleep(30)
```

Testler: `tests/chain/test_confirmations_unit.py` (sahte cüzdan) ve
`tests/chain/test_confirmations_regtest.py` (takılı mint `prioritisetransaction` ile
madencinin bloklarından uzak tutulur; elle ve izleyiciyle artırma, yeni txid'deki
bilet çıktıları, reorg, kulübün imzalayamadığı girdi).

## Yerel merkeziyetsiz ağ (CHAIN-15)

Tek makinede, birbirine P2P ile bağlı dört bağımsız `bitcoind -regtest` düğümü. Her
düğümün kendi veri dizini, cüzdanı, portları ve rastgele RPC parolası vardır; ortak
olan tek şey eşler arası bağlantılardır.

| Düğüm | RPC / REST | Görevi |
| --- | --- | --- |
| `club` | `127.0.0.1:18501` | Kulübün düğümü; API'nin `club` cüzdanı burada mint ve devir yapar |
| `gate-north` | `127.0.0.1:18502` | Kuzey kapısının düğümü; kapı bileti API'ye sormadan burada doğrular |
| `gate-south` | `127.0.0.1:18503` | Güney kapısının düğümü |
| `campus` | `127.0.0.1:18504` | Kamuya açık düğüm ve madenci; öğrenci cüzdanları buradan okur |

```bash
uv run python -m campus_tickets_chain.localnet up       # başlat, kulübü fonla, 10 sn'de bir blok
uv run python -m campus_tickets_chain.localnet status   # her düğümün yüksekliği, eşleri, mempool'u
uv run python -m campus_tickets_chain.localnet down     # durdur
```

`up` ilk çalıştırmada 101 blok üretir, kulüp cüzdanını beş çıktıyla fonlar ve
`.localnet/` altına iki dosya yazar (ikisi de izin 600):

- `localnet.json`: her düğümün portları, kimlik bilgileri ve REST adresi;
- `api.env`: services/api için `BITCOIND_RPC_URL`, `BITCOIND_RPC_USER`,
  `BITCOIND_RPC_PASSWORD`, `CLUB_WALLET`, `CLUB_PUBKEY`.

Kulübün gönderdiği bir işlem diğer düğümlerin mempool'una aktarılır, onu onaylayan
blok `campus` düğümünde üretilip geri yayılır. Her düğüm `-rest -txindex` ile çalışır,
bu yüzden bir tarayıcı uygulaması (geliştirme vekili üzerinden) blokları, işlemleri ve
harcanmamış çıktıları doğrudan kendi düğümünden okuyabilir:

```bash
curl http://127.0.0.1:18502/rest/chaininfo.json
curl http://127.0.0.1:18502/rest/getutxos/checkmempool/<txid>-<vout>.json
```

`--block-interval 0` blok üretimini kapatır, `--fresh` dizini silip sıfırdan başlar.
Testler: `tests/chain/test_localnet_unit.py` ve `tests/chain/test_localnet_regtest.py`
(dört düğüm birbirini görür; kulübün işlemi aktarılır, başka düğümde mine edilir ve
kapı düğümünün REST'inden okunur).

### Düğüm adları (CHAIN-16)

Her yerel düğüm `-uacomment=<rol>` ile başlar; user agent'ı
`/Satoshi:29.0.0(gate-north)/` olur. Böylece bir düğümün eş listesi, ayrı bir
tablo olmadan hangi eşin hangi rol olduğunu söyler (API-16).
