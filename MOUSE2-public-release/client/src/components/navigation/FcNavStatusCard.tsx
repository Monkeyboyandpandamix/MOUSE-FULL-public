import { useEffect, useState } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";
import { useFcConnectionString } from "@/components/shared/FcConnectionBadge";
import { fcNavigationSource, gpsFixUsable, type FcNavSource, type NavCapability, type SourcePlan } from "@shared/gpsDenied";

/**
 * What the FLIGHT CONTROLLER navigates on (from the server telemetry stream),
 * plus detection of the fitted non-GPS sensors and the EKF source-set setup.
 * The browser estimates elsewhere in this panel are display-only.
 */
interface NavRow {
  gpsFixType?: number;
  gpsSatellites?: number;
  ekfFlags?: number;
  navSourceSet?: number | null;
  navSourceAuthority?: string;
  nonGpsReady?: boolean | null;
  flowQuality?: number;
  rangefinderM?: number;
  /** PX4: sources EKF2 is fusing now (gps, of, ev, rng, baro, mag). */
  fusedSources?: string[];
}

const FUSED_LABEL: Record<string, string> = { gps: "GPS", of: "flow", ev: "vision", rng: "rangefinder", baro: "baro", mag: "compass", agp: "aux position" };

const SOURCE_LABEL: Record<FcNavSource, string> = {
  gps: "GPS",
  non_gps: "Non-GPS (optical flow / VIO)",
  none: "NO POSITION ESTIMATE",
  unknown: "Unknown (no EKF status)",
};

export function FcNavStatusCard() {
  const connectionString = useFcConnectionString();
  const [row, setRow] = useState<NavRow>({});
  const [capability, setCapability] = useState<NavCapability | null>(null);
  const [plan, setPlan] = useState<SourcePlan | null>(null);
  const [busy, setBusy] = useState(false);
  const [visionFitted, setVisionFitted] = useState(false);

  useEffect(() => {
    const onTelemetry = (e: CustomEvent<NavRow>) => {
      const d = e.detail || {};
      if (d.ekfFlags !== undefined || d.gpsFixType !== undefined) setRow(d);
    };
    window.addEventListener("telemetry-update" as any, onTelemetry);
    return () => window.removeEventListener("telemetry-update" as any, onTelemetry);
  }, []);

  const source = fcNavigationSource(row);
  const gps = gpsFixUsable(row);

  const call = async (url: string, init?: RequestInit) => {
    if (!connectionString) {
      toast.error("No flight controller connection selected");
      return null;
    }
    setBusy(true);
    try {
      const res = await fetch(url, init);
      const data = await res.json().catch(() => ({}));
      if (data.capability) setCapability(data.capability);
      if (data.plan) setPlan(data.plan);
      if (!res.ok || !data.success) {
        toast.error(data.error || "Request failed");
        return null;
      }
      return data;
    } catch (e: any) {
      toast.error(e?.message || "Request failed");
      return null;
    } finally {
      setBusy(false);
    }
  };

  const detect = () => call(`/api/gps-denied/capability?connectionString=${encodeURIComponent(connectionString)}`);
  const configure = async (dryRun: boolean, failsafeOnly = false) => {
    const data = await call("/api/gps-denied/configure", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ connectionString, dryRun, failsafeOnly, visionFitted }),
    });
    if (data && !dryRun) {
      toast.success(`Applied ${data.applied?.length ?? 0} parameters${data.rebootRequired ? " — reboot the flight controller" : ""}`);
    }
  };

  return (
    <Card data-testid="card-fc-navigation">
      <CardHeader className="py-2 px-3">
        <CardTitle className="text-xs font-semibold flex items-center justify-between">
          <span>Flight controller navigation</span>
          <Badge variant={source === "none" ? "destructive" : "outline"} className="text-[10px]" data-testid="badge-fc-nav-source">
            {SOURCE_LABEL[source]}
          </Badge>
        </CardTitle>
      </CardHeader>
      <CardContent className="px-3 pb-3 space-y-2 text-xs">
        <div className="grid grid-cols-2 gap-x-3 gap-y-1 font-mono">
          <span className="text-muted-foreground">GPS</span>
          <span>{gps == null ? "—" : gps ? `OK (fix ${row.gpsFixType}, ${row.gpsSatellites ?? "?"} sats)` : `LOST (fix ${row.gpsFixType ?? "?"})`}</span>
          {row.navSourceAuthority === "px4_ekf2" ? (
            <>
              <span className="text-muted-foreground">EKF2 fusing</span>
              <span data-testid="text-px4-fused">{row.fusedSources ? row.fusedSources.map((k) => FUSED_LABEL[k] ?? k).join(", ") || "nothing" : "—"}</span>
            </>
          ) : (
            <>
              <span className="text-muted-foreground">EKF source set</span>
              <span>{row.navSourceSet ?? "—"} {row.navSourceAuthority === "onboard_script" ? "(on-board switcher)" : row.navSourceAuthority === "gcs_monitor" ? "(server monitor)" : ""}</span>
            </>
          )}
          <span className="text-muted-foreground">Non-GPS ready</span>
          <span>{row.nonGpsReady == null ? "not configured" : row.nonGpsReady ? "yes" : "no"}</span>
          {row.flowQuality !== undefined && (<><span className="text-muted-foreground">Flow quality</span><span>{row.flowQuality}</span></>)}
          {row.rangefinderM !== undefined && (<><span className="text-muted-foreground">Rangefinder</span><span>{row.rangefinderM.toFixed(2)} m</span></>)}
        </div>
        <div className="flex flex-wrap gap-1">
          <Button size="sm" variant="outline" disabled={busy} onClick={detect} data-testid="button-detect-nav-sensors">Detect sensors</Button>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => configure(true)} data-testid="button-preview-nav-config">Preview setup</Button>
          <Button size="sm" disabled={busy || !plan?.ok} onClick={() => configure(false)} data-testid="button-apply-nav-config">Apply (disarmed)</Button>
          {plan && !plan.ok && (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => configure(false, true)} data-testid="button-apply-nav-failsafe">Apply failsafe only</Button>
          )}
        </div>
        {capability?.autopilot === "px4" && (
          <label className="flex items-center gap-1">
            <input type="checkbox" checked={visionFitted} onChange={(e) => setVisionFitted(e.target.checked)} data-testid="checkbox-px4-vision-fitted" />
            A companion VIO is fitted (PX4 cannot see it before vision fusion is on)
          </label>
        )}
        {capability && <p data-testid="text-nav-capability">{capability.summary}</p>}
        {plan && (
          <div className="space-y-1">
            {plan.ok ? (
              <>
                {plan.fusion ? (
                  <p data-testid="text-px4-fusion-plan">EKF2 fuses together: {plan.fusion.join("; ")}</p>
                ) : (
                  <>
                    <p>Set 1: {plan.sets[1]}</p>
                    <p>Set 2: {plan.sets[2]}</p>
                    <p>Set 3: {plan.sets[3]}</p>
                  </>
                )}
                <p className="text-muted-foreground">{plan.switching}</p>
                <p>{plan.changes.length} parameter change(s){plan.requiresReboot ? ", reboot required" : ""}: {plan.changes.map((c) => `${c.name}=${c.value}`).join(", ") || "none"}</p>
              </>
            ) : (
              <p className="text-destructive" data-testid="text-nav-refused">{plan.refusedReason}</p>
            )}
            {plan.warnings.map((w) => (
              <p key={w} className="text-amber-500">{w}</p>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
