import { useMemo, useRef, useState } from "react";
import { createGateApi } from "./api/gateApi.js";
import { loadToken, saveToken } from "./auth/gateToken.js";
import { CheckIn } from "./checkin/CheckIn.jsx";

/**
 * The gate talks to services/api with this device's gate token (GATE-05).
 * Passing `api` (tests) skips the token: whatever the given client does is used.
 */
export function App({
  api: givenApi,
  fetch,
  storage,
  mediaDevices,
  secureContext,
  scannerProps,
  now,
  offlineStore,
  feedbackFactory,
  holdMs,
  syncOptions,
}) {
  const [token, setToken] = useState(() => loadToken(storage));
  const [authProblem, setAuthProblem] = useState(null);
  const tokenRef = useRef(token);
  tokenRef.current = token;

  const api = useMemo(
    () =>
      givenApi ??
      createGateApi({
        fetch,
        getToken: () => tokenRef.current,
        onUnauthorized: (error) => setAuthProblem(error.status),
      }),
    [givenApi, fetch],
  );

  function changeToken(next) {
    saveToken(next, storage);
    tokenRef.current = next;
    setToken(next);
    setAuthProblem(null);
  }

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
          feedbackFactory={feedbackFactory}
          holdMs={holdMs}
          syncOptions={syncOptions}
          token={token}
          requireToken={!givenApi}
          onTokenChange={changeToken}
          authProblem={authProblem}
          cameraProps={{ mediaDevices, secureContext, scannerProps }}
        />
      </main>
    </div>
  );
}
