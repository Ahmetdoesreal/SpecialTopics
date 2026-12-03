import { Button, Table } from "@campus-tickets/ui";
import { useState } from "react";
import { TxLink } from "../chain/TxLink.jsx";
import { ConfirmDialog } from "../layout/ConfirmDialog.jsx";
import { shortKey } from "./holderKey.js";
import { logCsv } from "./assignLog.js";

const TIME = new Intl.DateTimeFormat("tr-TR", {
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "Europe/Istanbul",
});

const MODE_TEXT = { single: "Tek", bulk: "CSV", reissue: "Yedek" };
const PAGE = 20;

/** This panel's assignments for one event, newest first, with a CSV export. */
export function AssignmentHistory({ entries, explorer, onClear }) {
  const [shown, setShown] = useState(PAGE);
  const [confirmClear, setConfirmClear] = useState(false);
  if (entries.length === 0) {
    return <p className="panel__hint">Bu panelden bu etkinlik için henüz bilet atanmadı.</p>;
  }
  const href = `data:text/csv;charset=utf-8,${encodeURIComponent(logCsv(entries))}`;
  return (
    <div className="panel__history">
      <Table className="panel__table" aria-label="Atama geçmişi">
        <thead>
          <tr>
            <th scope="col">Zaman</th>
            <th scope="col">Bilet</th>
            <th scope="col">Alıcı</th>
            <th scope="col">Yol</th>
            <th scope="col">İşlem</th>
          </tr>
        </thead>
        <tbody>
          {entries.slice(0, shown).map((e) => (
            <tr key={`${e.ticket_id}-${e.at}`} data-mode={e.mode}>
              <td>{TIME.format(new Date(e.at))}</td>
              <td>#{Number(e.ticket_id.split(":")[1]) + 1}</td>
              <td>
                <code title={e.holder_pubkey}>{shortKey(e.holder_pubkey)}</code>
              </td>
              <td>{MODE_TEXT[e.mode] ?? e.mode}</td>
              <td>{e.txid ? <TxLink txid={e.txid} {...(explorer !== undefined ? { base: explorer } : {})} /> : "—"}</td>
            </tr>
          ))}
        </tbody>
      </Table>
      <div className="panel__actions">
        {entries.length > shown && (
          <Button variant="secondary" onClick={() => setShown((n) => n + PAGE)}>
            Daha fazla göster ({entries.length - shown})
          </Button>
        )}
        <a className="ct-button ct-button--secondary" href={href} download="atama-gecmisi.csv">
          CSV olarak indir
        </a>
        <Button variant="secondary" onClick={() => setConfirmClear(true)}>
          Geçmişi temizle…
        </Button>
      </div>
      <p className="panel__hint">
        {"Geçmiş bu tarayıcıda tutulur ve yalnızca bu panelden yapılan atamaları gösterir; biletin kendisi zincirde ve API'dedir."}
      </p>
      <ConfirmDialog
        open={confirmClear}
        tone="danger"
        title="Atama geçmişi silinsin mi?"
        confirmLabel="Geçmişi sil"
        onCancel={() => setConfirmClear(false)}
        onConfirm={() => {
          onClear();
          setConfirmClear(false);
        }}
      >
        <p>
          Bu tarayıcıdaki {entries.length} atama kaydı silinecek. Biletler ve zincirdeki atamalar değişmez, ama bu
          liste geri gelmez. Gerekirse önce CSV olarak indirin.
        </p>
      </ConfirmDialog>
    </div>
  );
}
