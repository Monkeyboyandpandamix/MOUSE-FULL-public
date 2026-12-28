import { useEffect, useState } from "react";
import { AlertTriangle } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { dispatchBackendCommand } from "@/lib/commandService";
import { apiFetch } from "@/lib/api";
import { usePermissions } from "@/hooks/usePermissions";

/** Shape of the server's motor alert (shared/motorHealth.ts MotorAlert). */
export interface MotorAlertView {
  level: "warning" | "critical";
  motor: number | null;
  reason: string;
  recommendation: string;
  action: "land_now" | "land_soon" | "inspect";
}

/** The server's auto-LAND state (server/services/motorAutoLand.ts, `motor_autoland`). */
export interface MotorAutoLandView {
  droneId: string;
  eventId: number;
  phase: "countdown" | "cancelled" | "commanded" | "result" | "skipped" | "cleared" | "disabled";
  /** Local clock deadline (from the server's remainingMs when the countdown arrived). */
  localDeadline?: number;
  mode?: string | null;
  by?: string;
  reason?: string;
  confirmed?: boolean;
  error?: string | null;
}

/**
 * Motor-loss / saturation alert from the server's telemetry stream
 * (`motor_alert`, re-dispatched by TopBar as `motor-alert`). On a critical
 * "land now" alert the server itself counts down 5 s and then commands LAND
 * if the autopilot (AUTO/GUIDED, PX4 Mission/Offboard/Hold) is flying; never
 * when the pilot is (owner decision 2026-12-08). This banner shows that
 * countdown (`motor_autoland` -> `motor-autoland`) with a Cancel button, and
 * still offers LAND as one click (same command path as the Control Deck's Land).
 */
export function MotorAlertBanner() {
  const [alert, setAlert] = useState<MotorAlertView | null>(null);
  const [droneId, setDroneId] = useState<string | null>(null);
  const [autoland, setAutoland] = useState<MotorAutoLandView | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [sending, setSending] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const { hasPermission } = usePermissions();

  useEffect(() => {
    const onAlert = (e: Event) => {
      const d = (e as CustomEvent<any>).detail;
      const a = d?.alert && typeof d.alert.reason === "string" ? d.alert : null;
      setAlert(a);
      setDroneId(typeof d?.droneId === "string" ? d.droneId : null);
      if (!a) setAutoland(null);
    };
    const onAutoland = (e: Event) => {
      const d = (e as CustomEvent<any>).detail;
      if (!d || typeof d.droneId !== "string" || typeof d.phase !== "string") return;
      if (d.phase === "cleared") {
        setAutoland(null);
        return;
      }
      setAutoland((prev) => ({
        droneId: d.droneId,
        eventId: Number(d.eventId) || 0,
        phase: d.phase,
        localDeadline:
          d.phase === "countdown" && typeof d.remainingMs === "number" ? Date.now() + d.remainingMs : prev?.eventId === d.eventId ? prev?.localDeadline : undefined,
        mode: d.mode ?? (prev?.eventId === d.eventId ? prev?.mode : null),
        by: typeof d.by === "string" ? d.by : undefined,
        reason: typeof d.reason === "string" ? d.reason : undefined,
        confirmed: typeof d.confirmed === "boolean" ? d.confirmed : undefined,
        error: typeof d.error === "string" ? d.error : null,
      }));
      setNow(Date.now());
    };
    window.addEventListener("motor-alert", onAlert);
    window.addEventListener("motor-autoland", onAutoland);
    return () => {
      window.removeEventListener("motor-alert", onAlert);
      window.removeEventListener("motor-autoland", onAutoland);
    };
  }, []);

  const counting = autoland?.phase === "countdown";
  useEffect(() => {
    if (!counting) return;
    const t = setInterval(() => setNow(Date.now()), 200);
    return () => clearInterval(t);
  }, [counting]);

  if (!alert) return null;
  const critical = alert.level === "critical";
  const canFly = hasPermission("flight_control");
  const land = async () => {
    setSending(true);
    try {
      await dispatchBackendCommand({ commandType: "land", payload: {}, requireConnection: true });
      toast.success("LAND sent");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Land failed");
    } finally {
      setSending(false);
    }
  };
  const cancel = async () => {
    if (!autoland) return;
    setCancelling(true);
    try {
      await apiFetch(`/api/motor-autoland/${encodeURIComponent(autoland.droneId)}/cancel`, { method: "POST", body: "{}" });
      toast.info("Auto-land cancelled: you are flying. Land as soon as you can.");
    } catch (err) {
      toast.error(`Cancel failed: ${err instanceof Error ? err.message : "backend offline"}. Change mode on the transmitter to take over.`);
    } finally {
      setCancelling(false);
    }
  };
  const secondsLeft = counting && autoland?.localDeadline ? Math.max(0, Math.ceil((autoland.localDeadline - now) / 1000)) : null;

  return (
    <div
      role="alert"
      data-testid="motor-alert"
      className={`mx-4 mb-2 rounded-md border p-2 text-xs ${critical ? "border-red-500/60 bg-red-500/15 text-red-200" : "border-amber-500/60 bg-amber-500/15 text-amber-200"}`}
    >
      <div className="flex items-center gap-1 font-semibold">
        <AlertTriangle className="h-3 w-3" aria-hidden="true" />
        {alert.motor ? `Motor ${alert.motor}` : "Motors"}: {critical ? "failure suspected" : "warning"}
        {droneId ? <span className="font-normal opacity-70">({droneId})</span> : null}
      </div>
      <p className="mt-1">{alert.reason}</p>
      <p className="mt-1 font-medium">{alert.recommendation}</p>
      {autoland && (
        <div className="mt-2 rounded border border-red-500/60 p-1.5" data-testid="motor-autoland" aria-live="assertive">
          {counting ? (
            <>
              <p className="font-semibold" data-testid="motor-autoland-countdown">
                Auto-land in {secondsLeft ?? 0} s{autoland.mode ? ` (autopilot flying: ${autoland.mode})` : ""}
              </p>
              {canFly && (
                <Button size="sm" variant="secondary" className="mt-1 h-7 w-full" disabled={cancelling} onClick={() => void cancel()}
                  data-testid="motor-autoland-cancel">
                  Cancel auto-land
                </Button>
              )}
            </>
          ) : (
            <p data-testid="motor-autoland-outcome">{autolandOutcome(autoland)}</p>
          )}
        </div>
      )}
      {(alert.action === "land_now" || alert.action === "land_soon") && canFly && (
        <Button
          size="sm"
          variant={alert.action === "land_now" ? "destructive" : "secondary"}
          className="mt-2 h-7 w-full"
          disabled={sending}
          onClick={() => void land()}
          data-testid="motor-alert-land"
        >
          {alert.action === "land_now" ? "Land now" : "Land"}
        </Button>
      )}
    </div>
  );
}

export function autolandOutcome(a: MotorAutoLandView): string {
  switch (a.phase) {
    case "cancelled":
      return `Auto-land cancelled${a.by ? ` by ${a.by}` : ""}. The pilot is flying: land as soon as possible.`;
    case "commanded":
      return "Auto-land: LAND commanded.";
    case "result":
      return a.confirmed ? "Auto-land: LAND accepted by the vehicle." : `Auto-land: LAND not confirmed${a.error ? ` (${a.error})` : ""}. Land now by hand.`;
    case "skipped":
      return `No auto-land (${a.reason || "pilot in control"}). Land now by hand.`;
    case "disabled":
      return "Auto-land is turned off on this server (MOUSE_MOTOR_AUTOLAND=0). Land now by hand.";
    default:
      return "";
  }
}
