import { Component, type ErrorInfo, type ReactNode } from "react";
import { Button } from "./ui";

/**
 * Catches an error thrown while rendering, so one broken part does not blank the whole page.
 * `whole`: the page-wide one, filling the window; otherwise a panel in place of the part that failed,
 * which can be tried again. Projects save as they change, so reloading loses nothing that was saved.
 */
export class ErrorBoundary extends Component<{ children: ReactNode; whole?: boolean }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error("[harfiyen] render error", error, info.componentStack);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    const { whole } = this.props;
    return (
      <div
        role="alert"
        className={
          whole
            ? "flex min-h-screen flex-col items-center justify-center gap-3 bg-bg px-6 text-center text-fg"
            : "flex flex-col items-start gap-2.5 px-4 py-5 text-[12.5px] text-fg"
        }
      >
        <p className="m-0 font-medium text-fg-strong">
          {whole ? "Bir şeyler ters gitti." : "Bu bölüm bir hata yüzünden gösterilemedi."}
        </p>
        <p className="m-0 max-w-[46ch] text-fg-2">
          Projen kaydedildi. Sayfayı yeniden yükleyince Projeler'den kaldığın yerden açabilirsin.
        </p>
        <p className="m-0 max-w-[60ch] font-mono text-[11px] break-words text-fg-3">{error.message}</p>
        <div className="flex gap-2">
          <Button variant="primary" onClick={() => location.reload()}>
            Yeniden yükle
          </Button>
          {!whole && <Button onClick={() => this.setState({ error: null })}>Tekrar dene</Button>}
        </div>
      </div>
    );
  }
}
