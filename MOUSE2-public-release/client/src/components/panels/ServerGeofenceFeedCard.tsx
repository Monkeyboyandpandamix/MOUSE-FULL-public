import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { Radio } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { apiFetch } from "@/lib/api";
import { usePermissions } from "@/hooks/usePermissions";
import { describeFeed, type TelemetryStreamStatus } from "@/lib/telemetryStreamStatus";

const POLL_MS = 2000;

/**
 * RI-GEO-FEED-b: start/stop the server-side telemetry stream that feeds the
 * server geofence (and live telemetry) for the selected drone.
 */
export function ServerGeofenceFeedCard({ drone }: { drone: { id: string | number; name?: string; connectionString?: string | null } | null }) {
  const { hasPermission } = usePermissions();
  const canControl = hasPermission("flight_control");
  const droneId = drone ? String(drone.id) : "";
  const [status, setStatus] = useState<TelemetryStreamStatus | null>(null);
  const [link, setLink] = useState("");
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const refresh = useCallback(async () => {
    if (!droneId) return;
    try {
      const res = await apiFetch<{ streams: TelemetryStreamStatus[] }>("/api/telemetry/streams");
      const mine = res.streams.find((s) => s.droneId === droneId) ?? null;
      setStatus(mine);
      if (mine) setLink((cur) => cur || mine.connectionString);
    } catch {
      // Viewer without telemetry permission or server unreachable: show as off.
      setStatus(null);
    }
    setNow(Date.now());
  }, [droneId]);

  useEffect(() => {
    setStatus(null);
    setLink("");
    void refresh();
    const t = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(t);
  }, [refresh]);

  if (!drone) return null;

  const start = async () => {
    setBusy(true);
    try {
      await apiFetch("/api/telemetry/streams", {
        method: "POST",
        body: JSON.stringify({ droneId, connectionString: link.trim() }),
      });
      toast.success("Server geofence feed started");
      await refresh();
    } catch (e: any) {
      toast.error(e?.message || "Could not start the feed");
    } finally {
      setBusy(false);
    }
  };

  const stop = async () => {
    setBusy(true);
    try {
      await apiFetch(`/api/telemetry/streams/${encodeURIComponent(droneId)}`, { method: "DELETE" });
      toast.success("Server geofence feed stopped");
      await refresh();
    } catch (e: any) {
      toast.error(e?.message || "Could not stop the feed");
    } finally {
      setBusy(false);
    }
  };

  const feed = describeFeed(status, now);
  const toneClass =
    feed.tone === "ok"
      ? "bg-emerald-500/15 text-emerald-500 border-emerald-500/40"
      : feed.tone === "warn"
        ? "bg-amber-500/15 text-amber-500 border-amber-500/40"
        : "bg-muted text-muted-foreground";

  return (
    <Card data-testid="server-geofence-feed">
      <CardHeader className="pb-2">
        <CardTitle className="text-sm flex items-center gap-2">
          <Radio className="h-4 w-4" />
          Server geofence feed
        </CardTitle>
        <CardDescription className="text-xs">
          The server only enforces these zones while it receives this drone's position. Give it a telemetry link of
          its own: a second output of mavlink-router or MAVProxy (for example <code>udpin:0.0.0.0:14551</code>), not the
          command link{drone.connectionString ? <> (<code>{drone.connectionString}</code>)</> : null}. The feed also
          tells the vehicle a ground station is present: stopping it in flight counts as a lost link, and the vehicle
          runs its lost-link return.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <Badge variant="outline" className={`text-xs whitespace-normal text-left ${toneClass}`} role="status">
          {feed.label}
        </Badge>
        <div className="space-y-1">
          <Label htmlFor="geofence-feed-link" className="text-xs">Telemetry link</Label>
          <Input
            id="geofence-feed-link"
            value={link}
            placeholder="udpin:0.0.0.0:14551"
            onChange={(e) => setLink(e.target.value)}
            disabled={!canControl || busy || !!status}
          />
        </div>
        {canControl ? (
          status ? (
            <Button size="sm" variant="outline" onClick={stop} disabled={busy} className="w-full">
              Stop feed
            </Button>
          ) : (
            <Button size="sm" onClick={start} disabled={busy || !link.trim()} className="w-full">
              Start feed
            </Button>
          )
        ) : (
          <p className="text-xs text-muted-foreground">Starting or stopping the feed needs the Flight Control permission.</p>
        )}
        {status && status.restarts > 0 ? (
          <p className="text-xs text-muted-foreground">Reconnected {status.restarts} time(s).</p>
        ) : null}
      </CardContent>
    </Card>
  );
}
