import { Component, type ErrorInfo, type ReactNode } from "react";
import { AlertTriangle } from "lucide-react";
import { Button } from "@/components/ui/button";

/** Leaflet and ResizeObserver noise that is harmless and must not replace the UI. */
const IGNORABLE_ERRORS = [
  "_leaflet_pos",
  "_leaflet_id",
  "Map container",
  "ResizeObserver loop",
];

export function isIgnorableError(error: Error | string): boolean {
  const msg = typeof error === "string" ? error : error?.message || "";
  return IGNORABLE_ERRORS.some((pattern) => msg.includes(pattern));
}

interface PanelErrorBoundaryProps {
  children: ReactNode;
  /** Shown in the fallback, e.g. "Settings". */
  label?: string;
  /** A change (e.g. the active tab) clears the error and renders the children again. */
  resetKey?: unknown;
}

interface PanelErrorBoundaryState {
  error: Error | null;
}

/**
 * Keeps one panel's crash inside that panel. Without it, any throw reached the
 * app-level boundary and replaced the whole GCS (map, controls and the TopBar
 * emergency LAND included) with an error page.
 */
export class PanelErrorBoundary extends Component<PanelErrorBoundaryProps, PanelErrorBoundaryState> {
  state: PanelErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): PanelErrorBoundaryState {
    return { error: isIgnorableError(error) ? null : error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    if (isIgnorableError(error)) return;
    console.error(`[panel] ${this.props.label ?? "panel"} crashed:`, error, info.componentStack);
  }

  componentDidUpdate(prev: PanelErrorBoundaryProps) {
    if (this.state.error && !Object.is(prev.resetKey, this.props.resetKey)) {
      this.setState({ error: null });
    }
  }

  private retry = () => this.setState({ error: null });

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    const label = this.props.label ?? "This panel";
    return (
      <div role="alert" className="flex-1 flex items-center justify-center p-4" data-testid="panel-error">
        <div className="max-w-md w-full border border-destructive/50 rounded-lg p-4 bg-card text-center space-y-2">
          <AlertTriangle className="h-6 w-6 mx-auto text-destructive" aria-hidden="true" />
          <p className="text-sm font-semibold">{label} hit an error and was closed.</p>
          <p className="text-xs text-muted-foreground break-words">{error.message || "Unknown error"}</p>
          <p className="text-xs text-muted-foreground">The rest of the ground station keeps running.</p>
          <Button size="sm" variant="outline" onClick={this.retry}>
            Try again
          </Button>
        </div>
      </div>
    );
  }
}
