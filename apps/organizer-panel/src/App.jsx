import { Card } from "@campus-tickets/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createHttpApi } from "./api/httpApi.js";
import { createMockApi } from "./api/mockApi.js";
import { AssignPanel } from "./assign/AssignPanel.jsx";
import { defaultApiUrl, loadToken, saveToken } from "./auth/organizerToken.js";
import { TokenCard } from "./auth/TokenCard.jsx";
import { LostTicket } from "./reissue/LostTicket.jsx";
import { EventDetail } from "./events/EventDetail.jsx";
import { EventForm } from "./events/EventForm.jsx";
import { EventList } from "./events/EventList.jsx";
import { useEvents } from "./events/useEvents.js";
import { MintPanel } from "./mint/MintPanel.jsx";
import { FlaggedTransfers } from "./resale/FlaggedTransfers.jsx";
import { ResaleRuleEditor } from "./resale/ResaleRuleEditor.jsx";

/** The page's cards, in order: id (link target) and the short name in the section bar. */
export const SECTIONS = [
  ["yeni-etkinlik", "Yeni etkinlik"],
  ["etkinlikler", "Etkinlikler"],
  ["etkinlik-detayi", "Detay"],
  ["yeniden-satis", "Yeniden satış"],
  ["onay-bekleyen", "Onay bekleyen"],
  ["mint", "Mint"],
  ["atama", "Atama"],
  ["kayip-bilet", "Kayıp bilet"],
];

/** Skip link and a sticky bar of links to each card (PANEL-03: one long page on a phone). */
function SectionNav() {
  return (
    <>
      <a className="panel__skip" href="#panel-main">
        İçeriğe geç
      </a>
      <nav className="panel__nav" aria-label="Bölümler">
        <ul>
          {SECTIONS.map(([id, label]) => (
            <li key={id}>
              <a href={`#${id}`}>{label}</a>
            </li>
          ))}
        </ul>
      </nav>
    </>
  );
}

/**
 * The panel talks to services/api at `apiUrl` (PANEL-02) with the organizer
 * token from the token card; `apiUrl="mock"` uses the in-memory API instead.
 * Passing `api` skips both (tests). `fetch` and `storage` are for tests too.
 * `explorer`: txid link prefix (default VITE_SIGNET_EXPLORER or mempool.space signet;
 * null for no links).
 */
export function App({
  api: givenApi,
  apiUrl = defaultApiUrl(),
  fetch,
  storage,
  pollMs,
  cameraProps,
  explorer,
  detailPollMs,
  transferPollMs,
}) {
  const [token, setToken] = useState(() => loadToken(storage));
  const [rejected, setRejected] = useState(false);
  const tokenRef = useRef(token);
  useEffect(() => {
    tokenRef.current = token;
  }, [token]);

  const usesToken = !givenApi && apiUrl !== "mock";
  const api = useMemo(() => {
    if (givenApi) return givenApi;
    if (apiUrl === "mock") return createMockApi({ latencyMs: 300 });
    return createHttpApi({
      baseUrl: apiUrl,
      fetch,
      getToken: () => tokenRef.current,
      onUnauthorized: () => setRejected(true),
    });
  }, [givenApi, apiUrl, fetch]);

  const updateToken = useCallback(
    (next) => {
      tokenRef.current = next;
      saveToken(next, storage);
      setToken(next);
      setRejected(false);
    },
    [storage],
  );

  const events = useEvents(api, { pollMs });
  return (
    <div className="panel">
      <SectionNav />
      <header className="panel__header">
        <h1>Organizatör Paneli</h1>
      </header>
      <main className="panel__main" id="panel-main" tabIndex={-1}>
        {usesToken && (
          <Card title="Organizatör anahtarı">
            <TokenCard
              token={token}
              rejected={rejected}
              onSave={updateToken}
              onClear={() => updateToken(null)}
            />
          </Card>
        )}
        <Card title="Yeni etkinlik" id="yeni-etkinlik">
          <EventForm api={api} onCreated={events.refresh} />
        </Card>
        <Card title="Etkinlikler" id="etkinlikler">
          <EventList {...events} />
        </Card>
        <Card title="Etkinlik detayı" id="etkinlik-detayi">
          <EventDetail api={api} events={events.events} pollMs={detailPollMs} explorer={explorer} />
        </Card>
        <Card title="Yeniden satış kuralı" id="yeniden-satis">
          <ResaleRuleEditor api={api} events={events.events} onSaved={events.refresh} />
        </Card>
        <Card title="Onay bekleyen devirler" id="onay-bekleyen">
          <FlaggedTransfers api={api} events={events.events} pollMs={transferPollMs}
            explorer={explorer}
            enabled={!usesToken || Boolean(token)}
          />
        </Card>
        <Card title="Bilet mint" id="mint">
          <MintPanel
            api={api}
            events={events.events}
            pollMs={pollMs}
            explorer={explorer}
            onStarted={events.refresh}
            onMinted={events.refresh}
          />
        </Card>
        <Card title="Bilet atama" id="atama">
          <AssignPanel
            api={api}
            events={events.events}
            cameraProps={cameraProps}
            explorer={explorer}
            storage={storage}
          />
        </Card>
        <Card title="Kayıp bilet" id="kayip-bilet">
          <LostTicket api={api} events={events.events} explorer={explorer} storage={storage} />
        </Card>
      </main>
    </div>
  );
}
