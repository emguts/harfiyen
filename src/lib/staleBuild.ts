// A tab left open across a deploy runs the old build's code. Its lazy chunks and worker scripts are named by
// that build's hashes, and the host only serves the newest deploy, so once they are neither in the service
// worker's cache nor on the server, loading them fails. This tells the page (UpdateToast) to offer a reload
// instead of leaving a panel blank or a progress bar running for ever.

const STALE_EVENT = "harfiyen:stale-build";
let stale = false;

/** Marks this tab's build as gone from the host; UpdateToast offers the reload. */
export function reportStaleBuild() {
  if (stale) return;
  stale = true;
  window.dispatchEvent(new Event(STALE_EVENT));
}

export const isStaleBuild = () => stale;

/** Calls back once this tab's build is known to be gone. */
export function onStaleBuild(cb: () => void): () => void {
  if (stale) {
    cb();
    return () => {};
  }
  window.addEventListener(STALE_EVENT, cb, { once: true });
  return () => window.removeEventListener(STALE_EVENT, cb);
}

/** Whether `url` (a script of this build) is missing: an error status, or the host's HTML page in its place. */
async function missing(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, { method: "HEAD", cache: "no-store" });
    return !res.ok || (res.headers.get("content-type") ?? "").includes("text/html");
  } catch {
    // Offline: nothing to say about the deploy.
    return false;
  }
}

/**
 * Watches the two ways this build's files are fetched after the page has started: Vite's preloads of lazy
 * chunks (`vite:preloadError`) and worker scripts. A worker whose script failed to load only fires `error` on
 * itself, which the hooks that own each worker handle (or not) for their job; here the script's URL is
 * checked so a missing one is reported once for the whole page.
 */
export function watchStaleBuild() {
  window.addEventListener("vite:preloadError", () => reportStaleBuild());

  const Native = window.Worker;
  if (!Native) return;
  class WatchedWorker extends Native {
    constructor(url: string | URL, options?: WorkerOptions) {
      super(url, options);
      const href = new URL(String(url), location.href).href;
      this.addEventListener("error", () => {
        if (!stale) void missing(href).then((gone) => gone && reportStaleBuild());
      });
    }
  }
  window.Worker = WatchedWorker;
}
