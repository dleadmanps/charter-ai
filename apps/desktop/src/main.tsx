import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { DonateDialog } from "./DonateDialog";
// Bundled heading font for the app name (REQ-046-45i).
import "@fontsource/outfit/800.css";
import "./styles.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
    <DonateDialog />
  </StrictMode>,
);
