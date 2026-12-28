import { useState } from "react";
import { toast } from "sonner";
import { Undo2 } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { Badge } from "@/components/ui/badge";
import { apiFetch } from "@/lib/api";
import { usePermissions } from "@/hooks/usePermissions";

type Action = "retrace_then_rtl" | "retrace_then_land" | "rtl" | "land";
const ACTIONS: Array<{ id: Action; label: string }> = [
  { id: "retrace_then_rtl", label: "Retrace path, else RTL" },
  { id: "retrace_then_land", label: "Retrace path, else land" },
  { id: "rtl", label: "Return home directly" },
  { id: "land", label: "Land" },
];

type Status = {
  autopilot: string;
  vehicle: string;
  configured: boolean;
  mismatches: string[];
  plan: { summary: string; notes: string[]; retraceSupported: boolean; retraceMethod?: string | null };
  heartbeatNote: string;
  gcsHeartbeat?: { accepted: boolean | null; warning: string | null } | null;
  /** ArduPlane: the mission's return path; PX4: what RTL_TYPE 2 does with the mission on the vehicle. */
  retraceRoute?: {
    method: string;
    ready?: boolean;
    waypoints?: number;
    error?: string | null;
    positionItems?: number;
    note?: string;
  } | null;
  warnings?: string[];
};

/**
 * Lost-link return ("no signal follow-back"): what the flight controller does by
 * itself when it loses the ground station or the RC link. Configured on the
 * vehicle, because once the link is gone the ground station cannot command it.
 */
export function LostLinkCard({ drone }: { drone: { id: string | number; connectionString?: string | null } | null }) {
  const { hasPermission } = usePermissions();
  const canApply = hasPermission("system_settings");
  const [action, setAction] = useState<Action>("retrace_then_rtl");
  const [timeout, setTimeoutS] = useState("5");
  const [rcLoss, setRcLoss] = useState(true);
  const [pilotHasRc, setPilotHasRc] = useState(false);
  const [status, setStatus] = useState<Status | null>(null);
  const [busy, setBusy] = useState(false);
  const conn = String(drone?.connectionString || "").trim();
  if (!drone) return null;

  const options = () => ({ action, gcsTimeoutS: Number(timeout), rcLoss, pilotHasRc });
  const query = () =>
    new URLSearchParams({
      connectionString: conn,
      action,
      gcsTimeoutS: timeout,
      rcLoss: String(rcLoss),
      pilotHasRc: String(pilotHasRc),
    }).toString();

  const check = async () => {
    setBusy(true);
    try {
      setStatus(await apiFetch<Status>(`/api/mavlink/failsafe/lost-link?${query()}`));
    } catch (e: any) {
      toast.error(e?.message || "Could not read the vehicle's failsafe settings");
    } finally {
      setBusy(false);
    }
  };

  const apply = async () => {
    setBusy(true);
    try {
      const r = await apiFetch<{ summary: string; returnPath?: { waypoints: number } | null }>("/api/mavlink/failsafe/lost-link", {
        method: "POST",
        body: JSON.stringify({ connectionString: conn, ...options() }),
      });
      toast.success(
        `Lost-link return set: ${r.summary}` +
          (r.returnPath ? ` Return path of ${r.returnPath.waypoints} waypoint(s) added to the mission and read back.` : ""),
      );
      await check();
    } catch (e: any) {
      toast.error(e?.message || "Could not apply the failsafe settings");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card data-testid="lost-link-card">
      <CardHeader className="pb-2">
        <CardTitle className="text-sm flex items-center gap-2">
          <Undo2 className="h-4 w-4" aria-hidden="true" />
          Lost-link return
        </CardTitle>
        <CardDescription className="text-xs">
          What the vehicle does by itself when it loses this ground station (or the RC link). Set on the flight
          controller, so it works with no link at all.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div role="group" aria-label="Action on lost link" className="grid grid-cols-2 gap-1">
          {ACTIONS.map((a) => (
            <Button
              key={a.id}
              type="button"
              size="sm"
              variant={action === a.id ? "default" : "outline"}
              aria-pressed={action === a.id}
              onClick={() => setAction(a.id)}
              className="text-xs h-auto py-1.5 whitespace-normal"
              data-testid={`button-lost-link-${a.id}`}
            >
              {a.label}
            </Button>
          ))}
        </div>
        <div className="space-y-1">
          <Label htmlFor="lost-link-timeout" className="text-xs">Seconds without the ground station before acting (2-120)</Label>
          <Input id="lost-link-timeout" type="number" min={2} max={120} value={timeout} onChange={(e) => setTimeoutS(e.target.value)} />
        </div>
        <div className="flex items-center gap-2">
          <Checkbox id="lost-link-rc" checked={rcLoss} onCheckedChange={(v) => setRcLoss(v === true)} />
          <Label htmlFor="lost-link-rc" className="text-xs">Do the same when the RC link is lost</Label>
        </div>
        <div className="flex items-center gap-2">
          <Checkbox id="lost-link-pilot" checked={pilotHasRc} onCheckedChange={(v) => setPilotHasRc(v === true)} />
          <Label htmlFor="lost-link-pilot" className="text-xs">
            A pilot holds an RC transmitter (keep flying in pilot modes when only the ground station is lost)
          </Label>
        </div>
        <div className="flex gap-2">
          <Button size="sm" variant="outline" onClick={check} disabled={busy || !conn} className="flex-1">
            Check vehicle
          </Button>
          {canApply ? (
            <Button size="sm" onClick={apply} disabled={busy || !conn} className="flex-1" data-testid="button-lost-link-apply">
              Apply (disarmed)
            </Button>
          ) : null}
        </div>
        {!conn ? <p className="text-xs text-muted-foreground">This drone has no connection set.</p> : null}
        {!canApply ? <p className="text-xs text-muted-foreground">Changing it needs the System Settings permission.</p> : null}
        {status ? (
          <div className="space-y-1" role="status">
            <Badge variant={status.configured ? "default" : "secondary"} className="text-xs whitespace-normal text-left">
              {status.configured
                ? "Vehicle is set up this way"
                : status.mismatches.length
                  ? `Vehicle differs: ${status.mismatches.join(", ")}`
                  : "Vehicle ignores this server's heartbeats"}
            </Badge>
            <p className="text-xs">{status.plan.summary}</p>
            {status.plan.notes.map((n) => (
              <p key={n} className="text-xs text-muted-foreground">{n}</p>
            ))}
            {status.retraceRoute ? (
              <p className="text-xs" data-testid="lost-link-retrace-route">
                {status.retraceRoute.method === "plane-return-path"
                  ? status.retraceRoute.ready
                    ? `Return path on the vehicle: ${status.retraceRoute.waypoints} waypoint(s), then circle over home.`
                    : status.retraceRoute.error || "No return path on the vehicle."
                  : status.retraceRoute.error || status.retraceRoute.note}
              </p>
            ) : null}
            {(status.warnings ?? []).map((w) => (
              <p key={w} className="text-xs font-medium text-destructive" role="alert">
                {w}
              </p>
            ))}
            {status.gcsHeartbeat?.warning ? (
              <p className="text-xs font-medium text-destructive" role="alert">
                {status.gcsHeartbeat.warning}
              </p>
            ) : null}
            <p className="text-xs text-amber-600 dark:text-amber-400">{status.heartbeatNote}</p>
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
