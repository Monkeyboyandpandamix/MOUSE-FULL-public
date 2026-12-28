import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Wind } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { apiFetch } from "@/lib/api";
import { usePermissions } from "@/hooks/usePermissions";

interface SupervisorSession {
  connectionString: string;
  running: boolean;
  act: boolean;
  floorAltM: number;
  state: string;
  reason?: string;
  last?: {
    advice?: string;
    mode?: string;
    alt?: number;
    leanDeg?: number;
    leanLimitDeg?: number;
    leanRatio?: number;
    windFromDeg?: number | null;
    holdErrorM?: number;
    losingGround?: boolean;
    targetAlt?: number | null;
    actions?: number;
  } | null;
  events?: Array<{ at: number; event: string; mode?: string; alt?: number; reason?: string }>;
}

const STATE_TEXT: Record<string, string> = {
  starting: "Starting",
  monitoring: "Monitoring",
  descending: "Descending to the hold point (GUIDED)",
  holding: "Holding the hold point (GUIDED)",
  landing: "Landing (wind beyond the envelope)",
  landed: "Landed",
  yielded: "Stood down: someone else changed the mode",
  refused: "Refused",
  stopped: "Stopped",
};

/**
 * Wind-envelope supervisor (scripts/stabilization_supervisor.py via
 * /api/stabilization/supervisor/*). Works through the flight controller's own
 * modes; it never sends stick input. Status is polled once a second.
 */
export function WindEnvelopeSupervisorCard({ drone }: { drone: { id: string | number; connectionString?: string | null } | null }) {
  const { hasPermission } = usePermissions();
  const canControl = hasPermission("flight_control");
  const [link, setLink] = useState("");
  const [floor, setFloor] = useState("10");
  const [act, setAct] = useState(false);
  const [busy, setBusy] = useState(false);
  const [session, setSession] = useState<SupervisorSession | null>(null);

  useEffect(() => {
    let alive = true;
    const poll = async () => {
      try {
        const r = await apiFetch<{ sessions: SupervisorSession[] }>("/api/stabilization/supervisor/status");
        if (!alive) return;
        const mine = link ? r.sessions.find((s) => s.connectionString === link.trim()) : r.sessions.find((s) => s.running);
        setSession(mine || null);
      } catch {
        /* keep the last status */
      }
    };
    void poll();
    const t = window.setInterval(poll, 1000);
    return () => {
      alive = false;
      window.clearInterval(t);
    };
  }, [link]);

  const start = async () => {
    setBusy(true);
    try {
      await apiFetch("/api/stabilization/supervisor/start", {
        method: "POST",
        body: JSON.stringify({ connectionString: link.trim(), act, floorAltM: Number(floor), ...(drone ? { droneId: String(drone.id) } : {}) }),
      });
      toast.success(act ? "Supervisor started (may change modes)" : "Supervisor started (advisory)");
    } catch (e: any) {
      toast.error(e?.message || "Could not start the supervisor");
    } finally {
      setBusy(false);
    }
  };

  const stop = async () => {
    setBusy(true);
    try {
      await apiFetch("/api/stabilization/supervisor/stop", { method: "POST", body: JSON.stringify({ connectionString: session?.connectionString || link.trim() }) });
    } catch (e: any) {
      toast.error(e?.message || "Could not stop the supervisor");
    } finally {
      setBusy(false);
    }
  };

  const last = session?.last;
  const running = Boolean(session?.running);
  return (
    <Card data-testid="card-wind-supervisor">
      <CardHeader className="p-3 pb-1">
        <CardTitle className="text-xs flex items-center gap-1.5">
          <Wind className="h-3.5 w-3.5 text-sky-500" /> Wind-envelope supervisor
          {session && (
            <Badge variant={session.act ? "destructive" : "outline"} className="text-[9px] ml-auto" data-testid="status-supervisor-act">
              {session.act ? "MAY CHANGE MODES" : "ADVISORY"}
            </Badge>
          )}
        </CardTitle>
        <CardDescription className="text-[10px] leading-snug">
          The flight controller stabilizes the vehicle; this only steps in when it runs out of lean in strong wind and is
          being carried downwind in LOITER, POSHOLD or BRAKE. It then uses the controller's own modes: GUIDED back to the
          hold point a step lower (wind is usually weaker lower down), never below the floor, and LAND if that does not
          help. It never sends stick inputs or writes parameters, and stands down for good if anyone else changes the mode.
          ArduPilot copters only (any frame); PX4 is refused. Verified in ArduCopter 4.7 SITL only
          (tests/sitl/test_sitl_stabilization.py), not on a real aircraft. The floor is height above home: it does not know the terrain.
        </CardDescription>
      </CardHeader>
      <CardContent className="p-3 space-y-2">
        <div className="grid grid-cols-3 gap-2 items-end">
          <div className="col-span-2 space-y-1">
            <Label htmlFor="supervisor-link" className="text-[10px]">Supervisor link (its own MAVLink connection)</Label>
            <Input id="supervisor-link" className="h-7 text-xs" placeholder="e.g. udpin:0.0.0.0:14560" value={link}
              onChange={(e) => setLink(e.target.value)} disabled={running} data-testid="input-supervisor-link" />
          </div>
          <div className="space-y-1">
            <Label htmlFor="supervisor-floor" className="text-[10px]">Floor (m above home)</Label>
            <Input id="supervisor-floor" className="h-7 text-xs" type="number" min={2} max={120} value={floor}
              onChange={(e) => setFloor(e.target.value)} disabled={running} data-testid="input-supervisor-floor" />
          </div>
        </div>
        <div className="flex items-center justify-between">
          <Label htmlFor="supervisor-act" className="text-[10px]">Allow it to change modes (else advice only)</Label>
          <Switch id="supervisor-act" checked={act} onCheckedChange={setAct} disabled={running || !canControl} data-testid="toggle-supervisor-act" />
        </div>
        <p className="text-[10px] text-muted-foreground leading-snug">
          Mode changes are refused for anything but a simulator on this machine unless the server has
          MOUSE_ENABLE_EXPERIMENTAL_ACTUATION=1. Needs the flight_control permission and the command lease.
        </p>
        <div className="flex gap-2">
          <Button size="sm" className="h-7 text-xs" onClick={start} disabled={busy || running || !canControl || !link.trim()} data-testid="button-supervisor-start">Start</Button>
          <Button size="sm" variant="outline" className="h-7 text-xs" onClick={stop} disabled={busy || !running} data-testid="button-supervisor-stop">Stop</Button>
        </div>
        {session && (
          <div className="text-[10px] space-y-0.5" data-testid="text-supervisor-status">
            <div className="font-medium">{STATE_TEXT[session.state] || session.state}{session.reason ? ` — ${session.reason}` : ""}</div>
            {last && (
              <>
                <div>
                  Lean {last.leanDeg ?? "—"}° of {last.leanLimitDeg ?? "—"}° limit
                  {last.windFromDeg != null ? `, wind from ~${last.windFromDeg}°` : ""}; {last.holdErrorM ?? 0} m from the hold point;
                  mode {last.mode}, {last.alt} m{last.targetAlt != null ? ` (target ${last.targetAlt} m)` : ""}
                </div>
                {last.advice && <div className={last.losingGround ? "text-amber-500" : "text-muted-foreground"}>{last.advice}</div>}
              </>
            )}
            {session.events?.filter((e) => e.event === "mode").slice(-3).map((e) => (
              <div key={e.at} className="text-muted-foreground">{new Date(e.at).toLocaleTimeString()}: {e.mode} — {e.reason}</div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
