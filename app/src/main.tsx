import React from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { applyAppearance, readAppearance } from "./appearance";
import "./styles.css";
applyAppearance(readAppearance());
// The service worker only shows an offline page when the Todo server is not running.
if (import.meta.env.PROD && "serviceWorker" in navigator)
  void navigator.serviceWorker.register("/sw.js").catch(() => undefined);
createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
