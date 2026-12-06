import "@fontsource-variable/inter";
// First: the theme is in place before anything renders.
import "./lib/theme";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { watchStaleBuild } from "./lib/staleBuild";
import { desktop, moveCacheToDisk } from "./worker/modelStore";
import { T } from "./i18n";
import { setSpeakerName } from "./lib/speakers";
import "./index.css";

setSpeakerName(T.errors.speaker);

// Before anything starts a worker or fetches a lazy chunk.
if (!desktop && import.meta.env.PROD) watchStaleBuild();

// The desktop app's models moved from the browser cache to its own folder.
void moveCacheToDisk().catch(() => {});

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ErrorBoundary whole>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);

if (!desktop && import.meta.env.PROD && "serviceWorker" in navigator) {
  // Tells the service worker which build this page runs, so it keeps that build's files until no page needs them.
  const announce = () =>
    navigator.serviceWorker.ready.then((reg) => reg.active?.postMessage({ type: "page-build", id: __BUILD_ID__ })).catch(() => {});
  navigator.serviceWorker.addEventListener("controllerchange", () => void announce());
  window.addEventListener("load", () => {
    void announce();
    navigator.serviceWorker
      .register(`${import.meta.env.BASE_URL}sw.js`)
      .then((reg) => {
        // An installed app resumes from the background without navigating, which
        // is the only time the browser checks for a new worker on its own.
        document.addEventListener("visibilitychange", () => {
          if (document.visibilityState === "visible") reg.update().catch(() => {});
        });
      })
      .catch(() => {});
  });
}
