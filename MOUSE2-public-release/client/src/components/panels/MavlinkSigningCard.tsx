import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { KeyRound, RefreshCw } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { apiFetch } from "@/lib/api";
import { usePermissions } from "@/hooks/usePermissions";

type Entry = {
  link: string;
  aliases: string[];
  droneId: string | null;
  hasKey: boolean;
  fingerprint: string | null;
  setAt: string | null;
  state: "ok" | "rotating" | "unconfirmed";
  pendingFingerprint: string | null;
  lastError: string | null;
};
type Listing = {
  success: boolean;
  error: string | null;
  global: { configured: boolean; fingerprint: string | null };
  storeKeySource: "env" | "file" | null;
  keys: Entry[];
  busy: string[];
};
type Drone = { id: string | number; name?: string; callsign?: string; connectionString?: string | null };

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : "never");

/** Same canonical spellings the server uses for the obvious cases (host case, localhost). */
function sameLink(a: string, b: string): boolean {
  const norm = (s: string) => s.trim().toLowerCase().replace("localhost", "127.0.0.1");
  return norm(a) === norm(b);
}

/**
 * Per-vehicle MAVLink2 signing keys (RI-S9b). Shows only whether a drone's link
 * has a key, its fingerprint and when it was set; keys never reach the browser.
 * Provision, rotate and remove act on the vehicle (disarmed only). Needs System
 * Settings and the drone's command lease.
 */
export function MavlinkSigningCard() {
  const { hasPermission } = usePermissions();
  const allowed = hasPermission("system_settings");
  const [data, setData] = useState<Listing | null>(null);
  const [drones, setDrones] = useState<Drone[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await apiFetch<Listing>("/api/mavlink/signing"));
    } catch (e: any) {
      toast.error(e?.message || "Could not load signing keys");
    }
  }, []);

  useEffect(() => {
    if (!allowed) return;
    void load();
    apiFetch<Drone[]>("/api/drones").then(setDrones).catch(() => setDrones([]));
  }, [allowed, load]);

  const act = async (action: "provision" | "rotate" | "verify" | "remove", drone: Drone) => {
    const connectionString = String(drone.connectionString || "");
    setConfirming(null);
    setBusy(connectionString);
    try {
      const r = await apiFetch<{ restartedBridges?: { stoppedFollow?: string[]; stoppedSupervisor?: string[] } | null }>(`/api/mavlink/signing/${action}`, {
        method: "POST",
        body: JSON.stringify({ connectionString, ...(action === "provision" ? { droneId: String(drone.id) } : {}) }),
      });
      toast.success(
        action === "provision" ? "Key provisioned and confirmed" : action === "rotate" ? "Key rotated and confirmed" : action === "verify" ? "Checked" : "Signing turned off and key removed",
      );
      // Programs that steer the vehicle are not restarted by themselves after a key change.
      const stopped = [
        ...(r?.restartedBridges?.stoppedFollow?.length ? ["follow"] : []),
        ...(r?.restartedBridges?.stoppedSupervisor?.length ? ["the stabilizer supervisor"] : []),
      ];
      if (stopped.length) {
        toast.warning(`The new key stopped ${stopped.join(" and ")} on this drone (it was using the old key). Start it again when ready.`);
      }
    } catch (e: any) {
      toast.error(e?.message || `Could not ${action} the key`);
    } finally {
      setBusy(null);
      await load();
    }
  };

  const linked = drones.filter((d) => d.connectionString);
  const entryFor = (d: Drone) =>
    data?.keys.find((k) => k.droneId === String(d.id)) ??
    data?.keys.find((k) => sameLink(k.link, String(d.connectionString)) || k.aliases.some((a) => sameLink(a, String(d.connectionString)))) ?? null;

  return (
    <Card data-testid="mavlink-signing-card">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <KeyRound className="h-5 w-5" aria-hidden="true" />
          MAVLink signing keys
        </CardTitle>
        <CardDescription>
          Each drone link can have its own signing key, made and kept on this server. The vehicle then ignores commands
          that are not signed with it. Change keys on the ground (disarmed), over a link you trust.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {!allowed ? (
          <p className="text-sm text-muted-foreground">Managing signing keys needs the System Settings permission.</p>
        ) : (
          <>
            <div className="flex items-center justify-between">
              <p className="text-xs text-muted-foreground">
                {data?.global.configured
                  ? `Global key (MOUSE_MAVLINK_SIGNING_KEY) set, fingerprint ${data.global.fingerprint}: used for links without their own key.`
                  : "No global key: links without their own key are unsigned."}
                {data?.storeKeySource === "file" && data.keys.length
                  ? " Keys are sealed with a key file in the data folder; set MOUSE_SIGNING_STORE_SECRET for stronger protection."
                  : ""}
              </p>
              <Button size="sm" variant="ghost" onClick={() => void load()} aria-label="Refresh signing keys">
                <RefreshCw className="h-4 w-4" aria-hidden="true" />
              </Button>
            </div>
            {data?.error ? <p role="alert" className="text-sm text-destructive">{data.error}</p> : null}
            {!data ? (
              <p className="text-sm text-muted-foreground">Loading...</p>
            ) : linked.length === 0 ? (
              <p className="text-sm text-muted-foreground">No drone has a connection set.</p>
            ) : (
              <ul className="space-y-2" aria-live="polite">
                {linked.map((d) => {
                  const e = entryFor(d);
                  const label = d.name || d.callsign || String(d.id);
                  const working = busy === d.connectionString;
                  const unsettled = e?.state === "unconfirmed" || e?.state === "rotating";
                  return (
                    <li key={String(d.id)} className="rounded-md border p-2 space-y-1" data-testid={`signing-drone-${d.id}`}>
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-sm font-medium">
                          {label} <code className="text-xs text-muted-foreground">{d.connectionString}</code>
                        </span>
                        <Badge variant={unsettled ? "destructive" : e?.hasKey ? "default" : "secondary"}>
                          {unsettled ? "Unconfirmed change" : e?.hasKey ? "Own key" : "No own key"}
                        </Badge>
                      </div>
                      {e?.hasKey ? (
                        <p className="text-xs text-muted-foreground">
                          Fingerprint <code>{e.fingerprint}</code>, set {when(e.setAt)}
                          {e.pendingFingerprint ? ` · new key ${e.pendingFingerprint} not confirmed` : ""}
                        </p>
                      ) : null}
                      {e?.lastError ? <p className="text-xs text-muted-foreground">Last attempt: {e.lastError}</p> : null}
                      <div className="flex flex-wrap gap-2">
                        {working ? <span className="text-xs">Working...</span> : null}
                        {!e ? (
                          <Button size="sm" variant="outline" disabled={!!busy} onClick={() => act("provision", d)} aria-label={`Provision a signing key for ${label}`}>
                            Provision key
                          </Button>
                        ) : unsettled ? (
                          <Button size="sm" variant="outline" disabled={!!busy} onClick={() => act("verify", d)} aria-label={`Verify which key ${label} holds`}>
                            Verify
                          </Button>
                        ) : (
                          <>
                            <Button size="sm" variant="outline" disabled={!!busy} onClick={() => act("rotate", d)} aria-label={`Rotate the signing key of ${label}`}>
                              Rotate
                            </Button>
                            <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => act("verify", d)} aria-label={`Check the signing key of ${label}`}>
                              Check
                            </Button>
                            {confirming === String(d.id) ? (
                              <>
                                <Button size="sm" variant="destructive" onClick={() => act("remove", d)}>
                                  Turn signing off on {label}
                                </Button>
                                <Button size="sm" variant="outline" onClick={() => setConfirming(null)}>Keep</Button>
                              </>
                            ) : (
                              <Button size="sm" variant="outline" disabled={!!busy} onClick={() => setConfirming(String(d.id))} aria-label={`Remove the signing key of ${label}`}>
                                Remove
                              </Button>
                            )}
                          </>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
