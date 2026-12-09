# packages/ui

Dört uygulamanın (organizatör paneli, kapı tarayıcı, cüzdan, raporlar) ortak
React bileşenleri ve karanlık tema. Uygulamalar React 19 + Vite kullanır.

```jsx
import "@campus-tickets/ui/theme.css";
import "@campus-tickets/ui/components.css";
import { Button, Card } from "@campus-tickets/ui";

<Card title="Spring Fest 2027">
  <Button onClick={mint}>Mint</Button>
</Card>
```

Testler `tests/model/` altındadır (MODEL modülü).

## Bileşenler

| Bileşen | Ne için |
| --- | --- |
| `Button` | `primary`, `secondary`, `danger`, `link` (bağlantı gibi görünen düğme); `busy` → `aria-busy` + devre dışı, `size="lg"`, `fullWidth` |
| `Card` | Başlığıyla adlandırılmış bölge (`aria-labelledby`) |
| `TextField`, `SelectField`, `TextAreaField` | Etiket, ipucu ve hata `aria-describedby`/`aria-invalid` ile bağlı |
| `CheckboxField` | Etiketin tamamı 44 px dokunma alanı, 24 px kutu, ipucu/hata kutuya bağlı |
| `Notice` | `info`/`success` → `role="status"`, `warning`/`danger` → `role="alert"` |
| `Table` | Telefonda satırları etiketli kartlara çevirir (`stack`, `data-label`), açık ARIA tablo rolleri; `numeric`, `caption`/`captionHidden` |
| `VisuallyHidden` | Yalnızca ekran okuyucu için metin |
| `QrCode`, `QrScanner` | QR gösterme ve kamera ile okuma |

## Görünüm (MODEL-16)

Ürün bir blok gezgini ile kâğıt bilet koçanının arasında durur: kesin, kanıt
gösteren, sakin. Kurallar ([unslop](https://github.com/heydamir/unslop)
kontrol listesi ve Bitcoin Design Guide'dan):

- Grafit nötrler (`bg #111112`, `surface #18181a`), ince çizgi kenarlıklar.
  Tek vurgu rengi Bitcoin turuncusu `chain #f7931a` ve yalnızca zincirle ilgili
  şeylerde kullanılır (işaretli blok, onay hücreleri, işlem bağlantısı).
- Birincil düğme koyu zeminde kırık beyaz, üstünde koyu yazı. Yazı ağırlığı
  400/500; büyük harfli, aralıklı etiket yok; başlık, etiket ve düğmelerde
  sonda nokta yok.
- IBM Plex Sans ve IBM Plex Mono (`@fontsource`, uygulamayla birlikte gelir);
  bütün rakamlar `tabular-nums`. Simgeler `lucide-react`.
- Tek hareket eğrisi `cubic-bezier(0.22, 1, 0.36, 1)`; yalnızca renk ve
  `transform` geçişi.
- Bütün metin çiftleri WCAG AAA (7:1), kenarlık ve odak 3:1
  (`tests/model/ui-theme.test.js`).

## Zincir bileşenleri (MODEL-16)

| Parça | Ne için |
| --- | --- |
| `ConfirmationMeter` | Altı hücre, her blok için bir tane; yanında durum yazıyla: `Zincir okunmadı`, `Blok bekliyor`, `3/6 onay`, `9 onay · kesin` |
| `TxId` | txid ya da `txid:vout`, ilk ve son 8 karakter; tam değer ekran okuyucuda ve kopyalama düğmesinde (44 px); `href` ile gezgine bağlantı |
| `BlockStrip` | Son bloklar soldan sağa yeniden eskiye, önde mempool; `marks={{116: "Mint"}}` bloğu vurgular. Telefonda yana kayar, klavyeyle odaklanır |
| `NodeStatus` | Uygulamanın okuduğu düğüm: ad, ağ, yükseklik, eş sayısı; yanıt yoksa nedeni |
| `createNodeRest` | bitcoind `-rest` istemcisi: `chainInfo`, `recentBlocks`, `transaction`, `output(outpoint)`. Hata her zaman `NodeError` |
| `p2wshScriptHex` | Tanık betiğinin P2WSH çıktı betiği (`0020` + sha256); kapı bileti kendi düğümündeki çıktıyla böyle karşılaştırır |
| `usePolled` | Bir okumayı aralıklarla tekrarlar; okuma başarısız olursa son iyi değeri ve hatayı birlikte verir |
| `shortHash`, `confirmationState`, `formatAge`, `formatNumber`, `formatSats`, `networkLabel` | Zincir verisinin Türkçe yazımı |

bitcoind REST CORS başlığı göndermez; uygulamalar düğümlerine Vite vekili
(`/node`) üzerinden ulaşır. Testler: `tests/model/ui-chain.test.jsx` (sahte
düğümle REST istemcisi, jsdom içinde bileşenler ve axe).

## Büyük buton ve düğüm bilgisi (MODEL-17)

- `size="lg"` buton daha uzun (52 px) ama yazısı yalnızca 17 px; 20 px'lik etiket kart
  başlığını ve altındaki ikincil butonu bastırıyordu.
- Buton gibi biçimlenmiş bağlantıların (`a.ct-button`, örn. CSV indirme) altı çizili değil.
- `nodeRest.chainInfo()` artık `headers` (düğümün bildiği başlık sayısı) ve `tipTime`
  (uç bloğun zamanı, Unix saniye) da döndürür; kapının düğüm sağlığı bunları kullanır.

## Erişilebilirlik ve dört uygulamada ortak kullanım (MODEL-13)

- Panel, kapı tarayıcı, cüzdan ve raporlar düğme, tablo, metin alanı, onay
  kutusu ve seçim kutusunu yalnızca bu paketten alır; uygulamalarda elle
  yazılmış `<button>`, `<table>`, `<textarea>`, `<select>` ya da checkbox yoktur
  (`tests/model/ui-shared-use.test.js` bunu denetler). Bir erişilebilirlik
  düzeltmesi böylece dört uygulamaya birden gider.
- Her denetim en az 44 px yüksekliğinde, onay kutuları 24 px. İpucu ve hata
  metinleri 15 px (karanlık salonda okunur). Klavye odağı 3 px açık gri halka.
- `prefers-reduced-motion: reduce`: geçiş ve animasyonlar kapanır (uygulamanın
  eklediği dahil). `forced-colors: active` (Windows yüksek karşıtlık):
  bildirimler çerçeveli kalır, odak halkası sistem vurgu rengini alır.
- `tests/model/ui-a11y.test.jsx`: her bileşen, hatalı ve hatasız hâliyle,
  jsdom içinde axe'tan geçer.

## Görsel regresyon testleri

`gallery/` her bileşeni her durumda tek sayfada gösterir:

```bash
npm run gallery -w @campus-tickets/ui      # http://127.0.0.1:5179
npm run visual -w @campus-tickets/ui       # yerel Google Chrome ile karşılaştır
npm run visual -w @campus-tickets/ui -- --update-snapshots   # bilinçli bir değişiklikten sonra
```

`tests/model/visual/gallery.spec.mjs` şunları yapar:

- Her bölümün masaüstü (800 px) ve telefon (360 px) ekran görüntüsünü
  `tests/model/visual/__screenshots__/` altındaki temel görüntülerle
  karşılaştırır (`maxDiffPixelRatio` 0.002).
- Klavye odağı, yüksek karşıtlık ve azaltılmış hareket durumlarını da dener.
- axe'ı gerçek tarayıcıda **renk karşıtlığı dahil** çalıştırır. Bunu jsdom
  ölçemez.

Temel görüntüler platforma göre ayrıdır (`-linux.png`), çünkü yazı tipleri
başka işletim sisteminde farklı çizilir. Bir görüntü bilerek değiştiyse farkı
inceleyip `--update-snapshots` ile yenileyin ve PNG'leri değişiklikle birlikte
commit edin.

## Merkle kanıtı ve seçilebilir blok şeridi (MODEL-18)

`chain/merkle.js`, bir bloğun işlemlerinin başlığındaki Merkle köküne bağlı
olduğunu tarayıcıda, Web Crypto ile (çift SHA-256) denetler:

| İşlev | Ne yapar |
| --- | --- |
| `merkleRoot(txids)` | İşlem kimliklerinden kökü hesaplar; tek kalan hash kendisiyle eşlenir |
| `merkleBranch(txids, index)` | Bir işlemin köke giden yolu: her seviyedeki kardeş hash |
| `rootFromBranch(txid, index, branch)` | Yalnızca o yoldan ulaşılan kök (hafif bir istemcinin elindeki) |
| `proveInclusion({txid, txids, root})` | `included`, `absent` ya da `mismatch`; yolun derinliği ve işlem sayısıyla |

Kimlikler bitcoind'nin gösterdiği gibi (ters bayt sırası) alınır ve verilir.
Testler mainnet'in 100000. bloğuyla (4 işlem) ve genesis bloğuyla doğrular.
Yerel ağın gerçek bloklarında (tek ve çift sayıda işlemli) da denendi.

`createNodeRest().block(heightOrHash)` bir bloğu işlem ayrıntısı olmadan okur
(`/rest/block/notxdetails/<hash>.json`): `{height, hash, time, merkleroot, txids, previous}`.

`BlockStrip`'e `onSelect(block)` verilirse her blok bir buton olur.
`selected` yüksekliğindeki blok basılı görünür (`aria-pressed`, koyu çerçeve).
`onSelect` verilmezse şerit eskisi gibi düz bir listedir.

## Blok başlıkları ve iş kanıtı (MODEL-19)

`chain/header.js`, bir düğümün bildirdiği blok başlıklarını tarayıcıda yeniden
hashleyip denetler. Hafif bir istemcinin onay saymadan önce yaptığı kontrol budur:

| İşlev | Ne yapar |
| --- | --- |
| `headerBytes(header)` | Hash'in alındığı 80 bayt: sürüm, önceki hash, Merkle kökü, zaman, bits, nonce |
| `headerHash(header)` | Bu baytların çift SHA-256'sı, bitcoind'nin gösterdiği sırayla |
| `targetFromBits(bits)` | Sıkıştırılmış `bits`'in kodladığı hedef (`BigInt`); işaret biti ya da boş mantis 0 verir |
| `meetsTarget(hash, bits)` | Hash, sayı olarak, hedefi aşmıyor mu |
| `checkHeaders(headers)` | Alttan üste sıralı başlıklar için `valid`, `bad-hash`, `bad-work` ya da `broken-link`, bozulduğu yükseklikle |

Testler mainnet'in genesis ve 100000. blok başlıklarıyla ve yerel ağdan iki
gerçek regtest başlığıyla doğrular. Yerel ağın genesis'ten uca 117 başlığı da
`checkHeaders` ile denendi (`valid`).

`createNodeRest().block()` artık `version`, `bits` ve `nonce` alanlarını da
verir. Yeni `headers(from, count)`, `from` yüksekliğinden yukarı `count`
başlığı alttan üste okur.

## Taşınabilir bilet kanıtı (MODEL-20)

`chain/proofBundle.js`, cüzdanın cihazda yaptığı denetimlerin kullandığı her
şeyi bir JSON dosyasına yazar ve bu dosyayı düğüm olmadan yeniden denetler.
Dosyada şunlar bulunur: biletin işlemi, bloğun başlığı, işlemin Merkle yolu ve
bloğun üstündeki başlıklar.

| İşlev | Ne yapar |
| --- | --- |
| `buildBundle({outpoint, block, headers, network})` | Dosyayı yazar. İşlem blokta yoksa hata verir. İşlem kimlikleri dosyaya konmaz, yalnızca Merkle yolu konur |
| `parseBundle(text)` | JSON'u okur, biçimi (`campus-tickets/ticket-proof@1`) denetler |
| `verifyBundle(bundle)` | `valid` (yükseklik, onay sayısı, yol derinliği, en üstteki başlık), `bad-merkle`, `bad-block`, `bad-chain` ya da `malformed` döner |
| `bundleFileName(bundle)` | `bilet-kaniti-<txid'in ilk 8'i>-<vout>.json` |

`verifyBundle` üç şeyi denetler. İşlemin yolu bloğun Merkle köküne ulaşmalıdır.
Bloğun başlığı kendi hash'ini vermeli ve hedefin altında kalmalıdır. Üstteki
başlıklar iş kanıtını taşımalı ve birbirine bağlanmalıdır.

Dosya, işlemin N bloğun altında olduğunu (dosyanın yazıldığı an itibarıyla)
kanıtlar. Çıktının hâlâ harcanmamış olduğunu kanıtlamaz; bunu bir düğüm söyler.

## Mempool (MODEL-21)

`createNodeRest().mempool()` düğümün blok bekleyen işlemlerini okur
(`/rest/mempool/contents.json`). Her işlem için `{txid, vsize, feeSats, feeRate,
time, depends}` döner; `feeRate` sat/vB cinsindendir. Liste, bir madencinin
sıradaki bloğu doldurduğu sırayla gelir: yüksek ücret oranı önce, eşitlikte
eski işlem önce. Yerel ağda 1, 3 ve 7 sat/vB ücretle gönderilen üç işlem
7, 3, 1 sırasıyla listelendi.

## Merkle ağacının seviyeleri (MODEL-22)

`merkleLevels(txids)`, ağacın her seviyesini işlem kimliklerinden (seviye 0)
köke kadar, bitcoind'nin gösterdiği bayt sırasıyla verir. `merkleRoot` ile
aynı hesaplamadır, yalnızca ara seviyeleri de döner. Panel ağacı çizmek için
kullanır (PANEL-23).

## Tek QR'a sığan bilet kanıtı (MODEL-23)

`chain/proofQr.js`, kanıt dosyasını (MODEL-20) bir QR koduna sığacak kadar
küçültür. Biletini satan kişi kanıtı telefon ekranında gösterir, alıcı kendi
cüzdanıyla okutur; dosya göndermek gerekmez.

`encodeProofQr(bundle, {maxHeaders})` kanıtı baytlara yazar ve
`"CTP1:" + base45(baytlar)` döner. Base45 QR'ın Alphanumeric kipine uyar
(GATE-06 ile aynı alfabe). Bayt düzeni:

| Bayt | Alan |
| --- | --- |
| 1 | biçim sürümü (1) |
| 32 + 2 + 4 | txid, vout, blok yüksekliği |
| 80 | bloğun başlığı (hash'in alındığı baytlar) |
| 2 + 1 + 32·d + 2 | Merkle sırası, yol uzunluğu, yol, işlem sayısı |
| 1 + 80·n | üstteki başlıklar (en fazla `PROOF_QR_HEADERS` = 3) |

Hash'ler gönderilmez: her biri kendi 80 baytının hash'idir, okuyan cihaz
yeniden hesaplar. `decodeProofQr(text)` bir kanıt nesnesi döner (`created_at`
ve `network` boştur); `verifyBundle` onu dosyadaki gibi denetler. İki adımlı
yol ve 3 başlıkla kanıt 429 bayt, 649 karakterdir: L düzeyinde 14. sürüm (73
modül) bir QR. Bozuk, eksik ya da fazladan baytlı metinler hata verir; yolun
ya da bir başlığın değiştirilmesi `verifyBundle`'da `bad-merkle` ya da
`bad-chain` olarak görünür.
