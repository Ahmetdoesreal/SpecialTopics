import { Card } from "@campus-tickets/ui";
import { useState } from "react";
import { CameraGate } from "./camera/CameraGate.jsx";

const MAX_SCANS = 5;

// GATE-01 shows raw decoded QR text; GATE-04 turns it into challenge/response handling.
export function App({ mediaDevices, secureContext, scannerProps, now = () => new Date() }) {
  const [scans, setScans] = useState([]);

  function handleDecode(text) {
    setScans((list) => [{ text, at: now() }, ...list].slice(0, MAX_SCANS));
  }

  return (
    <div className="gate">
      <header className="gate__header">
        <h1>Kapı Tarayıcı</h1>
      </header>
      <main className="gate__main">
        <CameraGate
          onDecode={handleDecode}
          mediaDevices={mediaDevices}
          secureContext={secureContext}
          scannerProps={scannerProps}
        />
        <Card title="Son okumalar">
          <p className="gate__sr-only" aria-live="polite">
            {scans.length > 0 ? `QR okundu: ${scans[0].text.slice(0, 40)}` : ""}
          </p>
          {scans.length === 0 ? (
            <p className="gate__hint">Henüz QR okunmadı.</p>
          ) : (
            <ol className="gate__scans">
              {scans.map((scan, index) => (
                <li key={`${scan.at.getTime()}-${index}`}>
                  <time dateTime={scan.at.toISOString()}>
                    {scan.at.toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit", second: "2-digit" })}
                  </time>{" "}
                  <code>{scan.text}</code>
                </li>
              ))}
            </ol>
          )}
        </Card>
      </main>
    </div>
  );
}
