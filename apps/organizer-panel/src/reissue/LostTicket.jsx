import { Button, Notice, SelectField, TextField } from "@campus-tickets/ui";
import { useEffect, useState } from "react";
import { appendLog } from "../assign/assignLog.js";
import { KEY_ERRORS, parseHolderKey, shortKey } from "../assign/holderKey.js";
import { txidOf } from "../chain/explorer.js";
import { TxLink } from "../chain/TxLink.jsx";
import { failureNotice } from "../events/serverErrors.js";
import { findTickets, reissueBlock, reissueError, ticketLabel } from "./lostTicket.js";

const STATUS_TEXT = { unassigned: "Atanmamış", assigned: "Satıldı", used: "Kullanıldı", void: "Geçersiz" };

/**
 * PANEL-14, a holder lost the key that holds their ticket:
 *   1. find the ticket (number, or the old key from the assignment history);
 *   2. confirm the holder's identity, then void it and mint a replacement
 *      (POST /tickets/{id}/reissue): the gate refuses the old ticket from now on;
 *   3. assign the replacement to the holder's new key (or later, in "Bilet atama").
 */
export function LostTicket({ api, events, explorer, storage, now = () => new Date() }) {
  const minted = events.filter((e) => e.status === "minted");
  const [eventId, setEventId] = useState("");
  const event = minted.find((e) => e.id === eventId) ?? minted[0] ?? null;
  const [tickets, setTickets] = useState({ status: "idle", items: [], error: null });
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(null);
  const [verified, setVerified] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState(null);
  const [reissued, setReissued] = useState(null);
  const [keyText, setKeyText] = useState("");
  const [keyError, setKeyError] = useState(null);
  const [assigned, setAssigned] = useState(null);

  async function loadTickets(id) {
    setTickets((s) => ({ ...s, status: "loading" }));
    try {
      setTickets({ status: "ready", items: await api.listTickets({ event_id: id }), error: null });
    } catch (error) {
      setTickets({ status: "error", items: [], error });
    }
  }

  useEffect(() => {
    if (event?.id) loadTickets(event.id);
  }, [event?.id]); // loadTickets only closes over the stable api


  function restart() {
    setSelected(null);
    setVerified(false);
    setReissued(null);
    setAssigned(null);
    setKeyText("");
    setKeyError(null);
  }

  if (!event) return <p className="panel__hint">Biletleri basılmış bir etkinlik yok.</p>;

  const matches = findTickets(tickets.items, query);
  const block = selected ? reissueBlock(selected) : null;

  async function reissue() {
    setBusy(true);
    setNotice(null);
    try {
      const result = await api.reissueTicket(selected.id);
      setReissued(result);
      setNotice({
        tone: "success",
        title: "Eski bilet geçersiz kılındı.",
        message: "Yedek bilet basıldı; kapı eski bileti artık reddeder.",
      });
      await loadTickets(event.id);
    } catch (error) {
      setNotice(reissueError(error));
    } finally {
      setBusy(false);
    }
  }

  async function assignReplacement(e) {
    e.preventDefault();
    const parsed = parseHolderKey(keyText);
    if (!parsed.ok) {
      setKeyError(KEY_ERRORS[parsed.error]);
      return;
    }
    if (parsed.key === reissued.voided.holder_pubkey) {
      setKeyError("Bu kaybolan anahtar. Bilet sahibinin yeni cüzdan anahtarını okutun.");
      return;
    }
    setKeyError(null);
    setBusy(true);
    setNotice(null);
    try {
      const done = await api.assignTicket(reissued.replacement.id, parsed.key);
      appendLog(
        [
          {
            event_id: done.event_id,
            ticket_id: done.id,
            holder_pubkey: done.holder_pubkey,
            txid: txidOf(done.outpoint),
            mode: "reissue",
            at: now().toISOString(),
          },
        ],
        storage,
      );
      setAssigned(done);
      setNotice({ tone: "success", title: "Yedek bilet atandı.", message: "Bilet sahibinin yeni cüzdanında görünecek." });
      await loadTickets(event.id);
    } catch (error) {
      setNotice(failureNotice(error, "Yedek bilet atanamadı."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="panel__lost">
      <p className="panel__hint">
        Anahtarını kaybeden bilet sahibi için: eski bilet geçersiz kılınır, yerine yeni bir bilet basılır ve
        sahibinin yeni cüzdan anahtarına atanır.
      </p>
      <SelectField
        id="lost-event"
        label="Etkinlik"
        value={event.id}
        onChange={(e) => {
          setEventId(e.target.value);
          setQuery("");
          restart();
          setNotice(null);
        }}
        options={minted.map((e) => ({ value: e.id, label: e.name }))}
      />
      {notice && (
        <Notice tone={notice.tone} title={notice.title}>
          {notice.message}
        </Notice>
      )}
      {tickets.status === "error" && (
        <Notice tone="danger" title="Biletler alınamadı.">
          {failureNotice(tickets.error, "").message}{" "}
          <Button variant="secondary" onClick={() => loadTickets(event.id)}>
            Tekrar dene
          </Button>
        </Notice>
      )}

      {!reissued && (
        <>
          <TextField
            id="lost-query"
            label="Bilet numarası ya da eski anahtar"
            hint="Örn. #12; ya da atama geçmişindeki anahtar."
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              restart();
            }}
          />
          {query.trim() && tickets.status === "ready" && matches.length === 0 && (
            <p className="panel__hint">Bu numarada ya da anahtarda bir bilet yok.</p>
          )}
          {matches.length > 0 && (
            <ul className="panel__lost-matches" aria-label="Bulunan biletler">
              {matches.map((t) => (
                <li key={t.id} data-ticket={t.id}>
                  <Button
                    variant={selected?.id === t.id ? "primary" : "secondary"}
                    aria-pressed={selected?.id === t.id}
                    onClick={() => {
                      setSelected(t);
                      setVerified(false);
                      setNotice(null);
                    }}
                  >
                    {ticketLabel(t, tickets.items)} · {STATUS_TEXT[t.status] ?? t.status}
                    {t.holder_pubkey && ` · ${shortKey(t.holder_pubkey)}`}
                  </Button>
                </li>
              ))}
            </ul>
          )}
          {selected && block && (
            <Notice tone="warning" title={`${ticketLabel(selected, tickets.items)} yeniden düzenlenemez.`}>
              {block}
            </Notice>
          )}
          {selected && !block && (
            <div className="panel__lost-confirm" role="group" aria-label="Geçersiz kılmayı onayla">
              <p>
                {ticketLabel(selected, tickets.items)} ({shortKey(selected.holder_pubkey)}) geçersiz kılınacak ve yerine
                atanmamış bir yedek bilet basılacak. Bu geri alınamaz: kapı eski bileti, kopyaları dahil, reddeder.
              </p>
              <label className="panel__confirm">
                <input type="checkbox" checked={verified} onChange={(e) => setVerified(e.target.checked)} />
                Bilet sahibinin kimliğini ve bu bileti aldığını doğruladım.
              </label>
              <Button variant="danger" disabled={!verified || busy} onClick={reissue}>
                {busy ? "İşleniyor…" : "Eski bileti geçersiz kıl ve yedek bas"}
              </Button>
            </div>
          )}
        </>
      )}

      {reissued && !assigned && (
        <form className="panel__lost-assign" onSubmit={assignReplacement} noValidate>
          <p>
            Yedek bilet <TxLink txid={reissued.replacement_txid} base={explorer} /> basıldı. Şimdi bilet sahibinin yeni
            cüzdan anahtarını okutun ya da yapıştırın.
          </p>
          <TextField
            id="lost-new-key"
            label="Yeni cüzdan anahtarı"
            value={keyText}
            error={keyError}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => setKeyText(e.target.value)}
          />
          <Button type="submit" disabled={busy}>
            {busy ? "Atanıyor…" : "Yedek bileti ata"}
          </Button>
          <Button
            type="button"
            variant="secondary"
            onClick={() => {
              setQuery("");
              restart();
              setNotice({
                tone: "info",
                title: "Yedek bilet atanmadı.",
                message: "Atanmamış biletler arasında; daha sonra “Bilet atama”dan atayabilirsiniz.",
              });
            }}
          >
            Sonra ata
          </Button>
        </form>
      )}

      {assigned && (
        <div className="panel__lost-done">
          <p>
            Yedek bilet {shortKey(assigned.holder_pubkey)} anahtarına atandı:{" "}
            <TxLink txid={txidOf(assigned.outpoint)} base={explorer} />
          </p>
          <Button
            variant="secondary"
            onClick={() => {
              setQuery("");
              restart();
              setNotice(null);
            }}
          >
            Başka bir kayıp bilet
          </Button>
        </div>
      )}
    </div>
  );
}
