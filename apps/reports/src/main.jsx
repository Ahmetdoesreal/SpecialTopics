import "@campus-tickets/ui/theme.css";
import "@campus-tickets/ui/components.css";
import "./app.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { reportSource } from "./api/token.js";
import { Root } from "./Root.jsx";

createRoot(document.getElementById("root")).render(
  <StrictMode>
    <Root source={reportSource()} />
  </StrictMode>,
);
