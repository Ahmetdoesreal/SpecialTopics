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
      <header className="panel__header">
        <h1>Organizatör Paneli</h1>
      </header>
      <main className="panel__main">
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
        <Card title="Yeni etkinlik">
          <EventForm api={api} onCreated={events.refresh} />
        </Card>
        <Card title="Etkinlikler">
          <EventList {...events} />
        </Card>
        <Card title="Etkinlik detayı">
          <EventDetail api={api} events={events.events} pollMs={detailPollMs} explorer={explorer} />
        </Card>
        <Card title="Yeniden satış kuralı">
          <ResaleRuleEditor api={api} events={events.events} onSaved={events.refresh} />
        </Card>
        <Card title="Onay bekleyen devirler">
          <FlaggedTransfers api={api} events={events.events} pollMs={transferPollMs}
            explorer={explorer}
            enabled={!usesToken || Boolean(token)}
          />
        </Card>
        <Card title="Bilet mint">
          <MintPanel
            api={api}
            events={events.events}
            pollMs={pollMs}
            explorer={explorer}
            onStarted={events.refresh}
            onMinted={events.refresh}
          />
        </Card>
        <Card title="Bilet atama">
          <AssignPanel
            api={api}
            events={events.events}
            cameraProps={cameraProps}
            explorer={explorer}
            storage={storage}
          />
        </Card>
        <Card title="Kayıp bilet">
          <LostTicket api={api} events={events.events} explorer={explorer} storage={storage} />
        </Card>
      </main>
    </div>
  );
}
