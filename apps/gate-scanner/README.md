# apps/gate-scanner

Kapı görevlisinin telefonunda çalışan tarayıcı (React 19 + Vite 6).
Kamera yalnızca güvenli bağlamda açılır: geliştirmede `127.0.0.1`, kapıda HTTPS.

```bash
npm run dev --workspace @campus-tickets/gate-scanner     # http://127.0.0.1:5174
npm run build --workspace @campus-tickets/gate-scanner
```

Testler `tests/gate/` altındadır.

## Sürekli tarama, düşük ışık ve fener (GATE-02)

- **Sürekli tarama** (varsayılan): kamera her sonuçtan sonra okumaya devam eder; sıradaki
  misafir için görevlinin ekrana dokunması gerekmez. Aynı QR metni 10 sn içinde yalnızca
  bir kez işlenir; kamera önünde tutulan bir cüzdan ekranı tekrar tekrar doğrulanmaz.
  "Tek tek tarama" modunda kamera her sonuçtan sonra durur, "Devam" ile sürer. Seçim
  cihazda saklanır (`campus-tickets-gate-scan`).
- **Düşük ışık** (`camera/lowLight.js`): okunamayan kare loş ya da düşük kontrastlıysa
  gri tonlamaya çevrilip kontrastı gerilerek (%2–%98 aralığı 0–255'e) yeniden çözülür.
  Art arda 4 karanlık kare "Ortam karanlık" uyarısını gösterir.
- **Fener** (`camera/torch.js`): kameranın `torch` yeteneği varsa (Android Chrome)
  "Feneri aç" düğmesi görünür; yoksa (iOS Safari, masaüstü) gizlenir. Kamera sürekli
  odak/pozlama sunuyorsa açılışta istenir.
