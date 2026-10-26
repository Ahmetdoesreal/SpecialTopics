import { useState } from "react";
import { Button, Card } from "@campus-tickets/ui";

/** A card that shows a chart, with a toggle to the same data as a table. */
export function ChartCard({ title, subtitle, controls, chart, table }) {
  const [asTable, setAsTable] = useState(false);
  return (
    <Card title={title} className="reports__card">
      <div className="reports__card-bar">
        {subtitle && <p className="reports__hint">{subtitle}</p>}
        <div className="reports__controls">
          {controls}
          <Button variant="secondary" aria-pressed={asTable} onClick={() => setAsTable((v) => !v)}>
            {asTable ? "Grafik" : "Tablo"}
          </Button>
        </div>
      </div>
      {asTable ? table : chart}
    </Card>
  );
}
