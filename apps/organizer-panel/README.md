# apps/organizer-panel

Organizatör paneli (React 19 + Vite 6). Ortak bileşenler `@campus-tickets/ui`'den gelir.

```bash
npm run dev --workspace @campus-tickets/organizer-panel     # http://127.0.0.1:5173
npm run build --workspace @campus-tickets/organizer-panel
```

Testler `tests/panel/` altındadır.

## Bilet atama (PANEL-10)

"Bilet atama" kartı mint edilmiş bir etkinliğin atanmamış biletini alıcıya verir:

1. Etkinlik ve bilet seçilir (varsayılan: ilk atanmamış bilet).
2. Alıcının cüzdanındaki "Bilet anahtarı" QR'ı kamerayla okutulur ya da anahtar
   yapıştırılır. Kabul edilen biçim 02/03 ile başlayan 66 karakterlik sıkıştırılmış
   anahtardır; boşluk ve büyük harf temizlenir.
3. Ödeme sistem dışında (nakit, havale) alınır; görevli bunu onay kutusuyla teyit eder.
4. `POST /tickets/{id}/assign` çağrılır; kulüp tek başına imzalar.

v1'de panel sözleşme biçimli mock API ile çalışır (`listTickets`, `assignTicket`).
