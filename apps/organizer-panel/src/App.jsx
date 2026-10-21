import { Card } from "@campus-tickets/ui";
import { useState } from "react";
import { createMockApi } from "./api/mockApi.js";
import { EventForm } from "./events/EventForm.jsx";

// v1: the panel talks to the contract-shaped mock; PANEL-02 switches to the real API.
const defaultApi = createMockApi({ latencyMs: 300 });

export function App({ api = defaultApi }) {
  const [created, setCreated] = useState([]);
  return (
    <div className="panel">
      <header className="panel__header">
        <h1>Organizatör Paneli</h1>
      </header>
      <main className="panel__main">
        <Card title="Yeni etkinlik">
          <EventForm api={api} onCreated={(event) => setCreated((list) => [event, ...list])} />
        </Card>
        {created.length > 0 && (
          <Card title="Bu oturumda oluşturulanlar" headingLevel={2}>
            <ul className="panel__created">
              {created.map((event) => (
                <li key={event.id}>
                  {event.name} <code>{event.id}</code>
                </li>
              ))}
            </ul>
          </Card>
        )}
      </main>
    </div>
  );
}
