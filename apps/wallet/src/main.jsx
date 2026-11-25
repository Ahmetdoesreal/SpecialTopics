import "@campus-tickets/ui/theme.css";
import "@campus-tickets/ui/components.css";
import "./app.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.jsx";
import { createDemoWalletApi } from "./data/demoTickets.js";
import { createTicketCache } from "./offline/ticketCache.js";
import { registerWorker } from "./offline/registerWorker.js";

// ?demo: contract-shaped sample tickets (past events included) instead of the API.
const demo = new URLSearchParams(window.location.search).has("demo");

createRoot(document.getElementById("root")).render(
  <StrictMode>
    <App api={demo ? createDemoWalletApi() : undefined} ticketCache={demo ? null : createTicketCache()} />
  </StrictMode>,
);

// WALLET-06: the built wallet opens offline (the dev server reloads too often for a worker).
if (import.meta.env.PROD) registerWorker();
