import { Card } from "@campus-tickets/ui";
import { createMockApi } from "./api/mockApi.js";
import { AssignPanel } from "./assign/AssignPanel.jsx";
import { EventForm } from "./events/EventForm.jsx";
import { EventList } from "./events/EventList.jsx";
import { useEvents } from "./events/useEvents.js";
import { MintPanel } from "./mint/MintPanel.jsx";

// v1: the panel talks to the contract-shaped mock; PANEL-02 switches to the real API.
const defaultApi = createMockApi({ latencyMs: 300 });

export function App({ api = defaultApi, pollMs, cameraProps }) {
  const events = useEvents(api, { pollMs });
  return (
    <div className="panel">
      <header className="panel__header">
        <h1>Organizatör Paneli</h1>
      </header>
      <main className="panel__main">
        <Card title="Yeni etkinlik">
          <EventForm api={api} onCreated={events.refresh} />
        </Card>
        <Card title="Etkinlikler">
          <EventList {...events} />
        </Card>
        <Card title="Bilet mint">
          <MintPanel
            api={api}
            events={events.events}
            pollMs={pollMs}
            onStarted={events.refresh}
            onMinted={events.refresh}
          />
        </Card>
        <Card title="Bilet atama">
          <AssignPanel api={api} events={events.events} cameraProps={cameraProps} />
        </Card>
      </main>
    </div>
  );
}
