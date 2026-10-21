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
