import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { Globe, RefreshCw, Copy } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { apiFetch } from "@/lib/api";
import { usePermissions } from "@/hooks/usePermissions";

type LinkStatus = {
  connected: boolean;
  listening: boolean;
  listenError: string | null;
  remoteAddress: string | null;
  connectedAt: string | null;
  lastVehicleHeartbeatAt: string | null;
  localClients: number;
  lastDisconnectAt: string | null;
  lastDisconnectReason: string | null;
};

type Policy = { requireSigning: boolean; requireGcsFailsafe: boolean; shortCodes: boolean; updatedAt: string | null; updatedBy: string | null };
type PolicyKey = "requireSigning" | "requireGcsFailsafe" | "shortCodes";

type DevicePolicy = {
  restricted: boolean;
  reasons: string[];
  signing: { required: boolean; ok: boolean; reason: string };
  gcsFailsafe: { required: boolean; state: "checking" | "ok" | "blocked"; reason: string; checkedAt: string | null };
  credential: { issuedAt: string; ageDays: number; rotationRequired: boolean; expiresAt: string | null };
};

const PROTECTIONS: Array<{ key: PolicyKey; label: string; help: string }> = [
  {
    key: "requireSigning",
    label: "Require MAVLink signing",
    help: "A remote drone without its own signing key gets only setup (signing, parameters) and recovery commands (RTL, land, hold, disarm).",
  },
  {
    key: "requireGcsFailsafe",
    label: "Require the vehicle's GCS failsafe",
    help: "The server reads FS_GCS_ENABLE (ArduPilot) or NAV_DLL_ACT (PX4) through the relay; while it is off or unknown, only setup and recovery run.",
  },
  {
    key: "shortCodes",
    label: "Short-lived codes and credentials",
    help: "Enrollment codes last 5 minutes; device credentials rotate automatically after 30 days and stop working 7 days later unless rotated.",
  },
];

type Device = {
  id: string;
  droneId: string;
  droneName: string | null;
  name: string;
  localPort: number;
  connectionString: string;
  createdAt: string;
  lastConnectedAt: string | null;
  revokedAt: string | null;
  rotationPending: boolean;
  link: LinkStatus | null;
  policy?: DevicePolicy | null;
};

type Enrollment = { id: string; droneId: string; deviceName: string; expiresAt: string; createdBy: string };
type Listing = { devices: Device[]; enrollments: Enrollment[]; wsPath: string; tlsPort: number | null; policy?: Policy };
type Drone = { id: string | number; name?: string; callsign?: string };

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : "never");

function statusOf(d: Device): { label: string; variant: "default" | "secondary" | "destructive" | "outline" } {
  if (d.revokedAt) return { label: "Revoked", variant: "outline" };
  if (d.link?.listenError) return { label: "Port error", variant: "destructive" };
  if (d.policy?.restricted) return { label: d.link?.connected ? "Connected, restricted" : "Restricted", variant: "destructive" };
  if (d.link?.connected) return { label: "Connected", variant: "default" };
  return { label: "Not connected", variant: "secondary" };
}

/**
 * Remote link (REMOTE-LINK-1): enroll a drone's companion computer, which then
 * dials out to this server (works behind NAT / cellular), see its connection,
 * and revoke it. Needs System Settings. See docs/REMOTE_LINK.md.
 */
export function RemoteLinkCard() {
  const { hasPermission } = usePermissions();
  const allowed = hasPermission("system_settings");
  const [data, setData] = useState<Listing | null>(null);
  const [drones, setDrones] = useState<Drone[]>([]);
  const [droneId, setDroneId] = useState("");
  const [deviceName, setDeviceName] = useState("");
  const [ttlInput, setTtl] = useState<string | null>(null);
  const [savingPolicy, setSavingPolicy] = useState<PolicyKey | null>(null);
  const policy = data?.policy ?? null;
  const ttlMax = policy?.shortCodes ? 5 : 60;
  // Until the admin types one: the server's default (5 min with short codes, else 15).
  const ttl = ttlInput ?? (policy?.shortCodes ? "5" : "15");
  const [issued, setIssued] = useState<{ code: string; droneLabel: string; expiresAt: string } | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setData(await apiFetch<Listing>("/api/remote-link/devices"));
    } catch (e: any) {
      toast.error(e?.message || "Could not load remote-link devices");
    }
  }, []);

  useEffect(() => {
    if (!allowed) return;
    void load();
    apiFetch<Drone[]>("/api/drones").then(setDrones).catch(() => setDrones([]));
    const t = setInterval(() => void load(), 5000);
    return () => clearInterval(t);
  }, [allowed, load]);

  const droneLabel = (id: string) => {
    const d = drones.find((x) => String(x.id) === String(id));
    return d ? d.name || d.callsign || String(d.id) : id;
  };

  const createCode = async () => {
    setBusy(true);
    try {
      const r = await apiFetch<{ secretCode: string; enrollment: Enrollment }>("/api/remote-link/enrollments", {
        method: "POST",
        body: JSON.stringify({ droneId, deviceName: deviceName.trim() || undefined, ttlMinutes: Number(ttl) }),
      });
      setIssued({ code: r.secretCode, droneLabel: droneLabel(droneId), expiresAt: r.enrollment.expiresAt });
      await load();
    } catch (e: any) {
      toast.error(e?.message || "Could not create the enrollment code");
    } finally {
      setBusy(false);
    }
  };

  const cancel = async (id: string) => {
    try {
      await apiFetch(`/api/remote-link/enrollments/${id}`, { method: "DELETE" });
      await load();
    } catch (e: any) {
      toast.error(e?.message || "Could not cancel the enrollment");
    }
  };

  const revoke = async (id: string) => {
    setConfirming(null);
    try {
      await apiFetch(`/api/remote-link/devices/${id}/revoke`, { method: "POST", body: JSON.stringify({ reason: "revoked in Settings" }) });
      toast.success("Device revoked and disconnected");
      await load();
    } catch (e: any) {
      toast.error(e?.message || "Could not revoke the device");
    }
  };

  const setProtection = async (key: PolicyKey, on: boolean) => {
    setSavingPolicy(key);
    try {
      await apiFetch("/api/remote-link/policy", { method: "PUT", body: JSON.stringify({ [key]: on }) });
      toast.success(`${PROTECTIONS.find((p) => p.key === key)!.label}: ${on ? "on" : "off"}`);
      await load();
    } catch (e: any) {
      toast.error(e?.message || "Could not change the remote-link policy");
    } finally {
      setSavingPolicy(null);
    }
  };

  const onCount = policy ? PROTECTIONS.filter((p) => policy[p.key]).length : 0;

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success("Copied");
    } catch {
      toast.error("Copy failed; select the code and copy it by hand");
    }
  };

  return (
    <Card data-testid="remote-link-card">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Globe className="h-5 w-5" aria-hidden="true" />
          Remote link (drone dials in)
        </CardTitle>
        <CardDescription>
          For drones behind NAT or on cellular: the drone's companion computer opens an encrypted connection to this
          server, and the drone's connection is set to that link. Revoking a device disconnects it at once.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {!allowed ? (
          <p className="text-sm text-muted-foreground">Managing remote-link devices needs the System Settings permission.</p>
        ) : (
          <>
            {policy ? (
              <section aria-labelledby="remote-link-policy-heading" className="space-y-2" data-testid="remote-link-policy">
                <h3 id="remote-link-policy-heading" className="text-sm font-medium">Protections</h3>
                <p className="text-xs text-muted-foreground" id="remote-link-policy-note">
                  At least one must stay on; all three are recommended. A drone that fails a protection that is on is not
                  flown over the remote link: it gets setup and recovery commands only.
                </p>
                <ul className="space-y-2">
                  {PROTECTIONS.map((p) => {
                    const on = policy[p.key];
                    const lastOn = on && onCount === 1;
                    const id = `remote-link-policy-${p.key}`;
                    return (
                      <li key={p.key} className="flex items-start justify-between gap-3">
                        <div className="space-y-0.5">
                          <Label htmlFor={id} className="text-sm">{p.label}</Label>
                          <p className="text-xs text-muted-foreground" id={`${id}-help`}>
                            {p.help}
                            {lastOn ? " This is the only protection on, so it cannot be turned off." : ""}
                          </p>
                        </div>
                        <Switch
                          id={id}
                          checked={on}
                          disabled={lastOn || savingPolicy !== null}
                          aria-describedby={`${id}-help remote-link-policy-note`}
                          onCheckedChange={(v) => void setProtection(p.key, v)}
                          data-testid={`switch-${id}`}
                        />
                      </li>
                    );
                  })}
                </ul>
              </section>
            ) : null}

            <section aria-labelledby="remote-link-enroll-heading" className="space-y-2">
              <h3 id="remote-link-enroll-heading" className="text-sm font-medium">Enroll a companion computer</h3>
              <div className="grid gap-2 sm:grid-cols-3">
                <div className="space-y-1">
                  <Label htmlFor="remote-link-drone" className="text-xs">Drone</Label>
                  <select
                    id="remote-link-drone"
                    value={droneId}
                    onChange={(e) => setDroneId(e.target.value)}
                    className="flex h-9 w-full rounded-md border border-input bg-background px-2 text-sm"
                  >
                    <option value="">Choose a drone</option>
                    {drones.map((d) => (
                      <option key={String(d.id)} value={String(d.id)}>
                        {d.name || d.callsign || String(d.id)}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="remote-link-device-name" className="text-xs">Device name (optional)</Label>
                  <Input id="remote-link-device-name" value={deviceName} maxLength={64} onChange={(e) => setDeviceName(e.target.value)} />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="remote-link-ttl" className="text-xs">Code valid for (minutes, 1-{ttlMax})</Label>
                  <Input id="remote-link-ttl" type="number" min={1} max={ttlMax} value={ttl} onChange={(e) => setTtl(e.target.value)} />
                </div>
              </div>
              <Button size="sm" onClick={createCode} disabled={busy || !droneId} data-testid="button-remote-link-create">
                Create one-time code
              </Button>
              {issued ? (
                <div role="status" className="rounded-md border p-3 space-y-1">
                  <p className="text-sm">
                    One-time code for <strong>{issued.droneLabel}</strong>, valid until {when(issued.expiresAt)}. It is shown only
                    now; run <code className="text-xs">remote_link.py enroll</code> on the companion and enter it.
                  </p>
                  <div className="flex items-center gap-2">
                    <code className="text-base font-mono tracking-wider" data-testid="remote-link-code">{issued.code}</code>
                    <Button size="sm" variant="outline" onClick={() => copy(issued.code)} aria-label="Copy enrollment code">
                      <Copy className="h-4 w-4" aria-hidden="true" />
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setIssued(null)}>Hide</Button>
                  </div>
                </div>
              ) : null}
            </section>

            {data?.enrollments.length ? (
              <section aria-labelledby="remote-link-pending-heading" className="space-y-1">
                <h3 id="remote-link-pending-heading" className="text-sm font-medium">Unused codes</h3>
                <ul className="space-y-1">
                  {data.enrollments.map((e) => (
                    <li key={e.id} className="flex items-center justify-between text-sm">
                      <span>
                        {droneLabel(e.droneId)} ({e.deviceName}), expires {when(e.expiresAt)}
                      </span>
                      <Button size="sm" variant="outline" onClick={() => cancel(e.id)} aria-label={`Cancel code for ${droneLabel(e.droneId)}`}>
                        Cancel
                      </Button>
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}

            <section aria-labelledby="remote-link-devices-heading" className="space-y-2">
              <div className="flex items-center justify-between">
                <h3 id="remote-link-devices-heading" className="text-sm font-medium">Devices</h3>
                <Button size="sm" variant="ghost" onClick={() => void load()} aria-label="Refresh remote-link devices">
                  <RefreshCw className="h-4 w-4" aria-hidden="true" />
                </Button>
              </div>
              {!data ? (
                <p className="text-sm text-muted-foreground">Loading...</p>
              ) : data.devices.length === 0 ? (
                <p className="text-sm text-muted-foreground">No devices enrolled.</p>
              ) : (
                <ul className="space-y-2" aria-live="polite">
                  {data.devices.map((d) => {
                    const s = statusOf(d);
                    return (
                      <li key={d.id} className="rounded-md border p-2 space-y-1" data-testid={`remote-link-device-${d.id}`}>
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-sm font-medium">
                            {d.name} <span className="text-muted-foreground">for {d.droneName ?? d.droneId}</span>
                          </span>
                          <Badge variant={s.variant}>{s.label}</Badge>
                        </div>
                        <p className="text-xs text-muted-foreground">
                          Drone connection <code>{d.connectionString}</code>
                          {d.link?.connected
                            ? ` · from ${d.link.remoteAddress} since ${when(d.link.connectedAt)} · ${d.link.localClients} bridge(s) attached · vehicle heartbeat ${when(d.link.lastVehicleHeartbeatAt)}`
                            : ` · last connected ${when(d.lastConnectedAt)}`}
                          {d.link?.lastDisconnectReason && !d.link.connected ? ` (${d.link.lastDisconnectReason})` : ""}
                          {d.link?.listenError ? ` · ${d.link.listenError}` : ""}
                          {d.revokedAt ? ` · revoked ${when(d.revokedAt)}` : ""}
                        </p>
                        {!d.revokedAt && d.policy?.restricted ? (
                          <div role="alert" className="rounded-md border border-destructive/50 p-2 text-xs space-y-1" data-testid={`remote-link-restricted-${d.id}`}>
                            <p className="font-medium">Not flown over the remote link: setup and recovery commands only, because</p>
                            <ul className="list-disc pl-4">
                              {d.policy.reasons.map((r) => (
                                <li key={r}>{r}</li>
                              ))}
                            </ul>
                          </div>
                        ) : null}
                        {!d.revokedAt && d.policy?.credential.rotationRequired ? (
                          <p className="text-xs text-amber-700 dark:text-amber-400">
                            Credential is {d.policy.credential.ageDays} days old: the companion is asked to rotate it; it stops
                            working {when(d.policy.credential.expiresAt)} unless rotated (then re-enroll).
                          </p>
                        ) : null}
                        {!d.revokedAt ? (
                          confirming === d.id ? (
                            <div className="flex gap-2">
                              <Button size="sm" variant="destructive" onClick={() => revoke(d.id)}>
                                Revoke {d.name} now
                              </Button>
                              <Button size="sm" variant="outline" onClick={() => setConfirming(null)}>Keep</Button>
                            </div>
                          ) : (
                            <Button size="sm" variant="outline" onClick={() => setConfirming(d.id)} aria-label={`Revoke ${d.name}`}>
                              Revoke
                            </Button>
                          )
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          </>
        )}
      </CardContent>
    </Card>
  );
}
