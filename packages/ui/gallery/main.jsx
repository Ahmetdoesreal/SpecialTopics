import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../src/theme.css";
import "../src/components.css";
import "./gallery.css";
import { Gallery } from "./Gallery.jsx";

createRoot(document.getElementById("root")).render(
  <StrictMode>
    <Gallery />
  </StrictMode>,
);
