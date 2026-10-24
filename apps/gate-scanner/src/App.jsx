import { createGateApi } from "./api/gateApi.js";
import { CheckIn } from "./checkin/CheckIn.jsx";

const defaultApi = createGateApi();

export function App({ api = defaultApi, storage, mediaDevices, secureContext, scannerProps, now, offlineStore }) {
  return (
    <div className="gate">
      <header className="gate__header">
        <h1>Kapı Tarayıcı</h1>
      </header>
      <main className="gate__main">
        <CheckIn
          api={api}
          storage={storage}
          now={now}
          offlineStore={offlineStore}
          cameraProps={{ mediaDevices, secureContext, scannerProps }}
        />
      </main>
    </div>
  );
}
