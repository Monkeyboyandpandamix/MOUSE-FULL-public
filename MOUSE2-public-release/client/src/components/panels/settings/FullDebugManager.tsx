import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { toast } from "sonner";
import { useState, useEffect } from "react";
import { Loader2, Trash2, AlertTriangle, CheckCircle, RefreshCw, Cloud, Database, Radio, Terminal } from "lucide-react";
import { ScrollArea } from "@/components/ui/scroll-area";
import { readStoredSession } from "@/lib/clientState";

type BackendDebugEvent = {
  id: string;
  timestamp: string;
  level: "info" | "warn" | "error" | "success";
  source: string;
  message: string;
  details?: any;
};

export function FullDebugManager() {
  const [status, setStatus] = useState<any>(null);
  const [events, setEvents] = useState<BackendDebugEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [probing, setProbing] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [sourceFilter, setSourceFilter] = useState("all");
  const [autoRefresh, setAutoRefresh] = useState(true);

  const session = readStoredSession();
  const isAdmin = session?.user?.role === 'admin';

  const fetchStatus = async (forceProbe = false) => {
    const probeQuery = forceProbe ? "?probe=1" : "";
    const res = await fetch(`/api/debug/system${probeQuery}`);
    const data = await res.json();
    if (!res.ok || !data?.success) {
      throw new Error(data?.error || "Failed to fetch debug system status");
    }
    setStatus(data);
  };

  const fetchEvents = async () => {
    const params = new URLSearchParams({ limit: "250" });
    if (sourceFilter !== "all") params.set("source", sourceFilter);
    const res = await fetch(`/api/debug/events?${params.toString()}`);
    const data = await res.json();
    if (!res.ok || !data?.success) {
      throw new Error(data?.error || "Failed to fetch debug events");
    }
    setEvents(Array.isArray(data.events) ? data.events : []);
  };

  const refreshAll = async (forceProbe = false) => {
    setRefreshing(true);
    try {
      await Promise.all([fetchStatus(forceProbe), fetchEvents()]);
    } catch (error: any) {
      toast.error(error?.message || "Failed to refresh debug console");
    } finally {
      setRefreshing(false);
      setLoading(false);
    }
  };

  useEffect(() => {
    void refreshAll(true);
  }, []);

  useEffect(() => {
    void fetchEvents().catch((err) => console.warn("[SettingsPanel] fetchEvents failed:", err));
  }, [sourceFilter]);

  useEffect(() => {
    if (!autoRefresh) return;
    const handle = window.setInterval(() => {
      void refreshAll(false);
    }, 8000);
    return () => window.clearInterval(handle);
  }, [autoRefresh, sourceFilter]);

  const runProbe = async () => {
    setProbing(true);
    try {
      const res = await fetch('/api/debug/system/probe', { method: 'POST' });
      const data = await res.json();
      if (!res.ok || !data?.success) throw new Error(data?.error || "Debug probe failed");
      toast.success('Debug probe completed');
      await refreshAll(false);
    } catch (error: any) {
      toast.error(error?.message || 'Debug probe failed');
    } finally {
      setProbing(false);
    }
  };

  const clearDebugEvents = async () => {
    try {
      const res = await fetch('/api/debug/events/clear', { method: 'POST' });
      const data = await res.json();
      if (!res.ok || !data?.success) throw new Error(data?.error || "Failed to clear debug events");
      toast.success(`Cleared ${data.cleared || 0} debug events`);
      await refreshAll(false);
    } catch (error: any) {
      toast.error(error?.message || "Failed to clear debug events");
    }
  };

  if (!isAdmin) return null;

  if (loading) {
    return (
      <Card className="border-2 border-primary/50">
        <CardContent className="py-6 text-center text-muted-foreground">
          <Loader2 className="h-5 w-5 animate-spin mx-auto mb-2" />
          Loading debug console...
        </CardContent>
      </Card>
    );
  }

  const probe = status?.cloud?.probe;
  const probeHealthy = Boolean(probe?.success);
  const commandLast = status?.commandDispatch?.lastEvent as BackendDebugEvent | null;
  const levelCounts = status?.debug?.levelCounts || {};
  const runtime = status?.runtime || {};
  const services = runtime?.services || {};

  return (
    <Card className="border-2 border-primary/50">
      <CardHeader>
        <div className="flex items-center justify-between gap-2">
          <div>
            <CardTitle className="flex items-center gap-2">
              <Terminal className="h-5 w-5" />
              Full Debug Console
            </CardTitle>
            <CardDescription>Live command dispatch + database responsiveness diagnostics</CardDescription>
          </div>
          <Badge className={probeHealthy ? "bg-emerald-700 text-white" : "bg-red-700 text-white"}>
            {probeHealthy ? "Healthy" : "Needs Attention"}
          </Badge>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" onClick={() => refreshAll(false)} disabled={refreshing}>
            {refreshing ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <RefreshCw className="h-4 w-4 mr-1" />}
            Refresh
          </Button>
          <Button size="sm" onClick={runProbe} disabled={probing}>
            {probing ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <Database className="h-4 w-4 mr-1" />}
            Run DB Probe
          </Button>
          <Button variant="outline" size="sm" onClick={clearDebugEvents}>
            <Trash2 className="h-4 w-4 mr-1" />
            Clear Events
          </Button>
          <div className="flex items-center gap-2 ml-auto">
            <Label className="text-xs text-muted-foreground">Auto Refresh</Label>
            <Switch aria-label="Auto Refresh" checked={autoRefresh} onCheckedChange={setAutoRefresh} />
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          <div className="p-3 rounded-lg bg-muted/30 space-y-1">
            <p className="text-xs text-muted-foreground">Firestore</p>
            <p className="text-sm font-medium flex items-center gap-1">
              {probe?.firestore?.ok ? <CheckCircle className="h-4 w-4 text-emerald-500" /> : <AlertTriangle className="h-4 w-4 text-red-500" />}
              {probe?.firestore?.ok ? "Connected" : "Error"}
            </p>
            <p className="text-xs text-muted-foreground">Latency: {probe?.firestore?.latencyMs ?? "-"} ms</p>
            {probe?.firestore?.error && <p className="text-xs text-destructive">{probe.firestore.error}</p>}
          </div>
          <div className="p-3 rounded-lg bg-muted/30 space-y-1">
            <p className="text-xs text-muted-foreground">Realtime Database</p>
            <p className="text-sm font-medium flex items-center gap-1">
              {probe?.realtimeDatabase?.ok ? <CheckCircle className="h-4 w-4 text-emerald-500" /> : <AlertTriangle className="h-4 w-4 text-red-500" />}
              {probe?.realtimeDatabase?.ok ? "Connected" : "Error"}
            </p>
            <p className="text-xs text-muted-foreground">Latency: {probe?.realtimeDatabase?.latencyMs ?? "-"} ms</p>
            {probe?.realtimeDatabase?.error && <p className="text-xs text-destructive">{probe.realtimeDatabase.error}</p>}
          </div>
          <div className="p-3 rounded-lg bg-muted/30 space-y-1">
            <p className="text-xs text-muted-foreground">Cloud Storage</p>
            <p className="text-sm font-medium flex items-center gap-1">
              {probe?.storage?.ok ? <CheckCircle className="h-4 w-4 text-emerald-500" /> : <AlertTriangle className="h-4 w-4 text-red-500" />}
              {probe?.storage?.ok ? "Connected" : "Error"}
            </p>
            <p className="text-xs text-muted-foreground">Latency: {probe?.storage?.latencyMs ?? "-"} ms</p>
            {probe?.storage?.error && <p className="text-xs text-destructive">{probe.storage.error}</p>}
          </div>
        </div>
        {probe?.error && (
          <div className="p-3 rounded-lg bg-red-500/10 border border-red-500/30 text-xs text-destructive">
            {probe.error}
          </div>
        )}

        <div className="p-3 rounded-lg bg-muted/30 space-y-2">
          <p className="text-sm font-medium">Command Dispatch</p>
          <p className="text-xs text-muted-foreground">
            Total command events: {status?.commandDispatch?.totalEvents ?? 0}
          </p>
          <p className="text-xs text-muted-foreground">
            Last event: {commandLast ? `${new Date(commandLast.timestamp).toLocaleString()} - ${commandLast.message}` : "No command events yet"}
          </p>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <div className="p-3 rounded-lg bg-muted/30 space-y-1">
            <p className="text-sm font-medium">App Runtime</p>
            <p className="text-xs text-muted-foreground">Uptime: {runtime?.uptimeSec ?? 0}s</p>
            <p className="text-xs text-muted-foreground">WebSocket Clients: {runtime?.wsClients ?? 0}</p>
            <p className="text-xs text-muted-foreground">Active Sessions: {runtime?.activeUserSessions ?? 0}</p>
            <p className="text-xs text-muted-foreground">
              Heap: {runtime?.memory?.heapUsed ? Math.round(runtime.memory.heapUsed / 1024 / 1024) : 0}MB / {runtime?.memory?.heapTotal ? Math.round(runtime.memory.heapTotal / 1024 / 1024) : 0}MB
            </p>
          </div>
          <div className="p-3 rounded-lg bg-muted/30 space-y-1">
            <p className="text-sm font-medium">API Health</p>
            <p className="text-xs text-muted-foreground">
              Last API error: {runtime?.api?.lastError ? `${runtime.api.lastError.method} ${runtime.api.lastError.path} (${runtime.api.lastError.status})` : "None"}
            </p>
            <p className="text-xs text-muted-foreground">
              Last slow API: {runtime?.api?.lastSlowRequest ? `${runtime.api.lastSlowRequest.method} ${runtime.api.lastSlowRequest.path} (${runtime.api.lastSlowRequest.durationMs}ms)` : "None"}
            </p>
          </div>
        </div>

        <div className="p-3 rounded-lg bg-muted/30 space-y-1">
          <p className="text-sm font-medium">Subsystem Status</p>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-2 text-xs text-muted-foreground">
            <span>Serial Passthrough: {services?.serialPassthrough?.running ? "Running" : "Stopped"}</span>
            <span>RTK/NTRIP: {services?.rtkNtrip?.running ? "Running" : "Stopped"}</span>
            <span>GPS Inject: {services?.gpsInject?.running ? "Running" : "Stopped"}</span>
            <span>Firmware: {services?.firmware?.status || "unknown"}</span>
            <span>Compass Cal: {services?.calibration?.compass?.status || "unknown"}</span>
            <span>Radio Cal: {services?.calibration?.radio?.status || "unknown"}</span>
          </div>
        </div>

        <div className="p-3 rounded-lg bg-muted/30 flex flex-wrap gap-3 text-xs">
          <span>Total: {status?.debug?.totalEvents ?? 0}</span>
          <span>Success: {levelCounts.success || 0}</span>
          <span>Info: {levelCounts.info || 0}</span>
          <span>Warn: {levelCounts.warn || 0}</span>
          <span>Error: {levelCounts.error || 0}</span>
          <span>Last probe: {status?.cloud?.lastProbeAt ? new Date(status.cloud.lastProbeAt).toLocaleString() : "N/A"}</span>
        </div>

        <div className="flex items-center gap-2">
          <Label className="text-sm">Filter Source</Label>
          <Select value={sourceFilter} onValueChange={setSourceFilter}>
            <SelectTrigger aria-label="Filter Source" className="w-[240px]">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All Sources</SelectItem>
              <SelectItem value="mavlink">MAVLink</SelectItem>
              <SelectItem value="cloud">Cloud</SelectItem>
              <SelectItem value="api.runtime">API Runtime</SelectItem>
              <SelectItem value="debug.system">System Probe</SelectItem>
            </SelectContent>
          </Select>
        </div>

        <ScrollArea className="h-64 w-full rounded border bg-black/90 p-3 font-mono text-xs">
          <div className="space-y-1">
            {events.map((event) => (
              <div
                key={event.id}
                className={`flex gap-2 ${
                  event.level === "error"
                    ? "text-red-400"
                    : event.level === "warn"
                      ? "text-amber-300"
                      : event.level === "success"
                        ? "text-emerald-400"
                        : "text-cyan-300"
                }`}
              >
                <span className="text-gray-500 shrink-0">{new Date(event.timestamp).toLocaleTimeString()}</span>
                <span className="text-gray-400 shrink-0">[{event.level.toUpperCase()}]</span>
                <span className="text-gray-500 shrink-0">{event.source}</span>
                <span>{event.message}</span>
              </div>
            ))}
            {events.length === 0 && (
              <div className="text-gray-500 text-center py-8">
                No debug events available for this filter.
              </div>
            )}
          </div>
        </ScrollArea>
      </CardContent>
    </Card>
  );
}
