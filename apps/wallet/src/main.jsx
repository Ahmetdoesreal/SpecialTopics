import "@campus-tickets/ui/theme.css";
import "@campus-tickets/ui/components.css";
import "./app.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.jsx";
import { createDemoWalletApi } from "./data/demoTickets.js";

// ?demo: contract-shaped sample tickets (past events included) instead of the API.
const demo = new URLSearchParams(window.location.search).has("demo");

createRoot(document.getElementById("root")).render(
  <StrictMode>
    <App api={demo ? createDemoWalletApi() : undefined} />
  </StrictMode>,
);
