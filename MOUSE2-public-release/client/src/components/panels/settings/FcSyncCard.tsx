import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { useState } from "react";
import { Loader2, Cable, Upload, Cloud } from "lucide-react";
import { useFcConnectionString, FcConnectionBadge } from "@/components/shared/FcConnectionBadge";
import { uploadFenceToFc, downloadFenceFromFc, downloadMissionFromFc, uploadMissionToFc } from "@/lib/fcSync";
import { saveDroneGeofence, uploadableFenceZones, writeMirroredZones, type DroneGeofenceZone } from "@/lib/droneGeofence";
import { useAppState } from "@/contexts/AppStateContext";

// FC-FENCE-SOURCE / GEOFENCE-SYNC: the selected drone's zones are kept on the
// server (GET/PUT /api/geofences/:droneId), where the server enforcer reads them.
// FENCE-KIND: only an enabled keep-in (inclusion) zone can become the vehicle
// fence; no-fly zones stay with the server enforcer.
export function FcSyncCard() {
  const fcConnectionString = useFcConnectionString();
  const { selectedDrone } = useAppState();
  const queryClient = useQueryClient();
  const droneId = selectedDrone?.id != null ? String(selectedDrone.id) : null;
  const [busy, setBusy] = useState<string | null>(null);
  const [fenceZoneId, setFenceZoneId] = useState<string>("");
  const [missionId, setMissionId] = useState<string>("");

  const { data: droneFence, isLoading: zonesLoading, isError: zonesFailed } = useQuery<{ zones?: DroneGeofenceZone[] }>({
    queryKey: ["/api/geofences", droneId ?? ""],
    enabled: !!droneId,
  });
  const allZones: DroneGeofenceZone[] = Array.isArray(droneFence?.zones) ? droneFence.zones : [];
  const zoneSummary = !droneId
    ? "No drone selected"
    : zonesLoading
      ? "Loading this drone's zones…"
      : zonesFailed
        ? "Could not load this drone's zones"
        : `${allZones.length} zone(s) on this drone; ${uploadableFenceZones(allZones).length} can be the FC fence`;
  const fenceCandidates = uploadableFenceZones(allZones);
  const chosenZone = fenceCandidates.find((z) => z.id === fenceZoneId) ?? fenceCandidates[0] ?? null;

  const { data: missionList = [] } = useQuery<Array<{ id: string; name?: string }>>({ queryKey: ["/api/missions"] });
  const chosenMission = missionList.find((m) => String(m.id) === missionId) ?? missionList[0] ?? null;

  const guard = (label: string) => {
    if (!fcConnectionString) {
      toast.error("No FC connection. Configure in Drone Selection.");
      return false;
    }
    setBusy(label);
    return true;
  };

  const handleDownloadFence = async () => {
    if (!guard("download-fence")) return;
    try {
      const res = await downloadFenceFromFc({ connectionString: fcConnectionString });
      if (res.success) {
        try {
          const others = allZones.filter((z) => !z.name?.startsWith?.("FC Fence (Imported)"));
          const actionMap: Record<number, DroneGeofenceZone["action"]> = { 0: "warn", 1: "rtl", 2: "land", 3: "hover" };
          const imported: DroneGeofenceZone = {
            id: `fc_${Date.now()}`,
            name: "FC Fence (Imported)",
            type: "polygon",
            enabled: true,
            kind: "inclusion",
            action: actionMap[Number(res.action)] || "warn",
            points: res.points,
            minAltitude: Number.isFinite(Number(res.minAltitude)) ? Number(res.minAltitude) : 0,
            maxAltitude: Number.isFinite(Number(res.maxAltitude)) ? Number(res.maxAltitude) : 120,
          };
          if (!droneId) throw new Error("no drone selected");
          const saved = await saveDroneGeofence(droneId, [imported, ...others]);
          writeMirroredZones(saved.zones);
          await queryClient.invalidateQueries({ queryKey: ["/api/geofences", droneId] });
        } catch (e) {
          toast.error(`The fence was read but not kept: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    } finally { setBusy(null); }
  };

  const handleUploadFence = async () => {
    if (!guard("upload-fence")) return;
    try {
      if (!chosenZone) {
        toast.error(
          allZones.some((z) => z?.enabled !== false)
            ? "No enabled keep-in zone to upload: no-fly zones cannot be the FC fence (the server geofence enforces them)."
            : "No enabled geofence zone to upload. Create one in Geofencing.",
        );
        return;
      }
      await uploadFenceToFc({ connectionString: fcConnectionString, zones: allZones, zoneId: chosenZone.id, droneId: droneId ?? undefined });
    } finally { setBusy(null); }
  };

  // The mission read back from the vehicle is kept as a new mission (it was
  // downloaded and then thrown away). Home: the vehicle's (ArduPilot reports
  // it) or, when it reports none (PX4), the first waypoint, as the description says.
  const handleDownloadMission = async () => {
    if (!guard("download-mission")) return;
    try {
      const res: any = await downloadMissionFromFc({ connectionString: fcConnectionString });
      if (!res?.success) return;
      const list = (Array.isArray(res.waypoints) ? res.waypoints : []).filter(
        (wp: any) => Number.isFinite(Number(wp?.lat)) && Number.isFinite(Number(wp?.lng)) && Number.isFinite(Number(wp?.altitude)),
      );
      if (!list.length) {
        toast.info("The flight controller holds no mission to keep");
        return;
      }
      const reportedHome =
        res.home && Number.isFinite(Number(res.home.lat)) && Number.isFinite(Number(res.home.lng)) && !(Number(res.home.lat) === 0 && Number(res.home.lng) === 0)
          ? res.home
          : null;
      const home = reportedHome ?? list[0];
      const name = `FC mission ${new Date().toLocaleString()}`;
      const created = await fetch("/api/missions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name,
          description: reportedHome
            ? "Downloaded from the flight controller"
            : "Downloaded from the flight controller. It reported no home position, so home is set to the first waypoint.",
          status: "planned",
          homeLatitude: Number(home.lat),
          homeLongitude: Number(home.lng),
          homeAltitude: reportedHome && Number.isFinite(Number(reportedHome.altitude)) ? Number(reportedHome.altitude) : 0,
        }),
      });
      const mission = await created.json().catch(() => null);
      if (!created.ok || !mission?.id) throw new Error(mission?.error || "Could not create a mission for the download");
      let saved = 0;
      for (let i = 0; i < list.length; i++) {
        const wp = list[i];
        const r = await fetch("/api/waypoints", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            missionId: mission.id,
            order: i + 1,
            latitude: Number(wp.lat),
            longitude: Number(wp.lng),
            altitude: Number(wp.altitude),
            action: String(wp.action || "flythrough"),
            actionParams: wp.actionParams || {},
          }),
        });
        if (!r.ok) {
          const err = await r.json().catch(() => ({}));
          throw new Error(`Mission "${name}" is incomplete: waypoint ${i + 1} of ${list.length} was refused (${err?.error || r.status}); ${saved} saved`);
        }
        saved++;
      }
      await queryClient.invalidateQueries({ queryKey: ["/api/missions"] });
      setMissionId(String(mission.id));
      toast.success(`Saved as mission "${name}" (${saved} waypoints)`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const handleUploadMission = async () => {
    if (!guard("upload-mission")) return;
    try {
      const active = chosenMission;
      if (!active) { toast.error("No mission to upload. Create one in Mission Planning."); return; }
      const stored = await fetch(`/api/missions/${active.id}/waypoints`).then(r => r.ok ? r.json() : []);
      // FC-MISSION-FIELDS: stored waypoints have latitude/longitude; the mission
      // bridge reads lat/lng (as MissionPlanningPanel sends), so this upload was
      // always refused for missing coordinates.
      const waypoints = (Array.isArray(stored) ? stored : [])
        .slice()
        .sort((a: any, b: any) => Number(a.order) - Number(b.order))
        .map((wp: any) => ({
          order: wp.order,
          lat: wp.latitude,
          lng: wp.longitude,
          altitude: wp.altitude,
          action: wp.action || "flythrough",
          actionParams: wp.actionParams || {},
        }));
      if (!waypoints.length) { toast.error(`Mission "${active.name || active.id}" has no waypoints`); return; }
      await uploadMissionToFc({ connectionString: fcConnectionString, waypoints });
    } finally { setBusy(null); }
  };

  return (
    <Card data-testid="card-fc-sync">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Cable className="h-4 w-4" />
          Flight Controller Sync
        </CardTitle>
        <CardDescription>
          Centralized fence and mission sync with the active flight controller.
          Connection string is taken from the selected drone in Drone Selection.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <FcConnectionBadge />

        <div>
          <Label className="text-xs" htmlFor="select-fc-fence-zone">Geofence</Label>
          <Select value={chosenZone?.id ?? ""} onValueChange={setFenceZoneId} disabled={fenceCandidates.length === 0}>
            <SelectTrigger id="select-fc-fence-zone" aria-label="Zone to upload as the FC fence" className="h-8 text-xs mt-1" data-testid="select-fc-fence-zone">
              <SelectValue placeholder={droneId ? "No keep-in zone on this drone" : "No keep-in zone (no drone selected)"} />
            </SelectTrigger>
            <SelectContent>
              {fenceCandidates.map((z) => (
                <SelectItem key={z.id} value={z.id}>{z.name}</SelectItem>
              ))}
            </SelectContent>
          </Select>
          <p className="text-[10px] text-muted-foreground mt-1" data-testid="text-fc-fence-zones">{zoneSummary}</p>
          <div className="grid grid-cols-2 gap-2 mt-1">
            <Button
              size="sm"
              variant="outline"
              disabled={!!busy}
              onClick={handleDownloadFence}
              data-testid="button-download-fc-fence"
            >
              {busy === "download-fence" ? <Loader2 className="h-3 w-3 mr-1 animate-spin" /> : <Cloud className="h-3 w-3 mr-1" />}
              Download Fence
            </Button>
            <Button
              size="sm"
              disabled={!!busy}
              onClick={handleUploadFence}
              data-testid="button-upload-fc-fence"
            >
              {busy === "upload-fence" ? <Loader2 className="h-3 w-3 mr-1 animate-spin" /> : <Upload className="h-3 w-3 mr-1" />}
              Upload Fence
            </Button>
          </div>
        </div>

        <div>
          <Label className="text-xs" htmlFor="select-fc-mission">Mission</Label>
          <Select value={chosenMission ? String(chosenMission.id) : ""} onValueChange={setMissionId} disabled={missionList.length === 0}>
            <SelectTrigger id="select-fc-mission" aria-label="Mission to upload" className="h-8 text-xs mt-1" data-testid="select-fc-mission">
              <SelectValue placeholder="No missions" />
            </SelectTrigger>
            <SelectContent>
              {missionList.map((m) => (
                <SelectItem key={String(m.id)} value={String(m.id)}>{m.name || String(m.id)}</SelectItem>
              ))}
            </SelectContent>
          </Select>
          <div className="grid grid-cols-2 gap-2 mt-1">
            <Button
              size="sm"
              variant="outline"
              disabled={!!busy}
              onClick={handleDownloadMission}
              data-testid="button-download-fc-mission"
            >
              {busy === "download-mission" ? <Loader2 className="h-3 w-3 mr-1 animate-spin" /> : <Cloud className="h-3 w-3 mr-1" />}
              Download Mission
            </Button>
            <Button
              size="sm"
              disabled={!!busy}
              onClick={handleUploadMission}
              data-testid="button-upload-fc-mission"
            >
              {busy === "upload-mission" ? <Loader2 className="h-3 w-3 mr-1 animate-spin" /> : <Upload className="h-3 w-3 mr-1" />}
              Upload Mission
            </Button>
          </div>
        </div>

        <p className="text-[10px] text-muted-foreground italic">
          The FC holds one keep-in polygon: the zone chosen above. No-fly zones and any other zones are enforced by the server geofence only.
        </p>
      </CardContent>
    </Card>
  );
}
