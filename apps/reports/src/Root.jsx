import { useCallback, useEffect, useMemo, useState } from "react";
import { Button, Card, Notice, TextField } from "@campus-tickets/ui";
import { App } from "./App.jsx";
import { ApiError, createReportsApi } from "./api/reportsApi.js";
import { loadToken, normalizeToken, saveToken } from "./api/token.js";
import { errorText, EventDetail } from "./EventDetail.jsx";
import { SAMPLE_REPORT } from "./data/sample.js";

function TokenForm({ rejected, onSave }) {
  const [text, setText] = useState("");
  const [error, setError] = useState(null);
  function submit(event) {
    event.preventDefault();
    const token = normalizeToken(text);
    if (!token) return setError("Anahtarı boşluksuz, tek satır olarak yapıştırın.");
    setError(null);
    onSave(token);
  }
  return (
    <Card title="Organizatör anahtarı" className="reports__card">
      {rejected && (
        <Notice tone="danger" title="Anahtar reddedildi.">
          API bu anahtarı organizatör olarak tanımadı ({rejected}).
        </Notice>
      )}
      <form onSubmit={submit} noValidate aria-label="Anahtar girişi">
        <TextField
          id="reports-token"
          label="Organizatör anahtarı"
          type="password"
          autoComplete="off"
          spellCheck={false}
          hint="Raporlar yalnızca organizatör anahtarıyla görünür; bu sekme kapanınca silinir."
          value={text}
          error={error}
          onChange={(e) => setText(e.target.value)}
        />
        <Button type="submit">Raporları aç</Button>
      </form>
    </Card>
  );
}

/**
 * The reports screen on live data (MODEL-09): GET /reports/summary for the
 * overview, GET /reports/events/{id}[/transfers] for an event's detail.
 * `source="sample"` shows the built-in sample report instead.
 */
export function Root({ source = "/api", api: givenApi, fetch, storage }) {
  const [token, setToken] = useState(() => loadToken(storage));
  const [rejected, setRejected] = useState(null);
  const [state, setState] = useState({ status: "loading" });
  const [eventId, setEventId] = useState(null);
  const [reload, setReload] = useState(0);
  const tokenRef = useMemo(() => ({ current: token }), [token]);
  const api = useMemo(
    () => givenApi ?? createReportsApi({ baseUrl: source, fetch, getToken: () => tokenRef.current }),
    [givenApi, source, fetch, tokenRef],
  );
  const sample = source === "sample";

  const unauthorized = useCallback((error) => {
    setRejected(error.status);
    setEventId(null);
  }, []);

  useEffect(() => {
    if (sample || !token) return undefined;
    let live = true;
    setState({ status: "loading" });
    api
      .getSummary()
      .then((report) => live && setState({ status: "ready", report }))
      .catch((error) => {
        if (!live) return;
        if (error instanceof ApiError && (error.status === 401 || error.status === 403)) unauthorized(error);
        setState({ status: "error", error });
      });
    return () => {
      live = false;
    };
  }, [api, sample, token, reload, unauthorized]);

  if (sample) return <App report={SAMPLE_REPORT} />;

  function save(next) {
    saveToken(next, storage);
    setRejected(null);
    setToken(next);
  }

  let body;
  if (!token || rejected) body = <TokenForm rejected={rejected} onSave={save} />;
  else if (eventId)
    body = <EventDetail api={api} eventId={eventId} onBack={() => setEventId(null)} onUnauthorized={unauthorized} />;
  else if (state.status === "loading")
    body = (
      <p className="reports__hint" role="status">
        Rapor yükleniyor…
      </p>
    );
  else if (state.status === "error")
    body = (
      <Notice tone="danger" title="Rapor alınamadı.">
        {errorText(state.error)}{" "}
        <Button variant="secondary" onClick={() => setReload((n) => n + 1)}>
          Tekrar dene
        </Button>
      </Notice>
    );
  else return <App report={state.report} live onOpenEvent={setEventId} />;

  return (
    <div className="reports">
      <header className="reports__header">
        <h1>Raporlar</h1>
      </header>
      <main className="reports__main">{body}</main>
    </div>
  );
}
