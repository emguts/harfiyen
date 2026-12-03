import { lazy, type ComponentType, type LazyExoticComponent } from "react";
import { reportStaleBuild } from "../lib/staleBuild";
import { Button } from "./ui";

/** Shown in a pane while its code loads: the pane's place, quietly. */
export const PanelFallback = () => (
  <p className="m-0 px-1 py-4 text-[12px] text-fg-3" role="status">
    Yükleniyor…
  </p>
);

/** In place of a panel whose code could not be fetched (a deploy since this tab opened, or offline). */
function Unavailable() {
  return (
    <div className="grid gap-2 px-1 py-4 text-[12px] text-fg-2" role="alert">
      <p className="m-0">Bu bölüm yüklenemedi. Uygulamanın yeni bir sürümü yayımlanmış olabilir.</p>
      <Button className="justify-self-start" onClick={() => location.reload()}>
        Sayfayı yenile
      </Button>
    </div>
  );
}

/**
 * React.lazy for a named export. A failed fetch shows a note with a reload button where the panel would be
 * (and the update toast), not an error that takes the page down.
 */
// Any props: the panel's own are checked where it is used.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyComponent = ComponentType<any>;

export function lazyNamed<M extends Record<K, AnyComponent>, K extends keyof M>(
  load: () => Promise<M>,
  name: K,
): LazyExoticComponent<M[K]> {
  return lazy(() =>
    load().then(
      (m) => ({ default: m[name] }),
      () => {
        reportStaleBuild();
        return { default: Unavailable as unknown as M[K] };
      },
    ),
  );
}
