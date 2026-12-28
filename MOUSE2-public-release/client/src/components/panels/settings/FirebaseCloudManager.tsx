import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { toast } from "sonner";
import { useState, useEffect } from "react";
import { Loader2, Save, Check, Wifi, AlertTriangle, CheckCircle, RefreshCw, Cloud, Database, Radio } from "lucide-react";
import { readStoredSession } from "@/lib/clientState";

export function FirebaseCloudManager() {
  const [cloudStatus, setCloudStatus] = useState<{
    enabled: boolean;
    projectId: string | null;
    databaseUrl: string | null;
    storageBucket: string | null;
    hasServiceAccount: boolean;
    source?: {
      projectId?: string;
      databaseURL?: string;
      storageBucket?: string;
      serviceAccount?: string;
    };
  } | null>(null);
  const [webConfig, setWebConfig] = useState<{
    enabled: boolean;
    apiKey: string | null;
    projectId: string | null;
    databaseURL: string | null;
  } | null>(null);
  const [cloudConfig, setCloudConfig] = useState({
    projectId: "",
    databaseURL: "",
    storageBucket: "",
    serviceAccountPath: "",
    serviceAccountJson: "",
    serviceAccountBase64: "",
  });
  const [loading, setLoading] = useState(true);
  const [testing, setTesting] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [savingConfig, setSavingConfig] = useState(false);
  const [testResult, setTestResult] = useState<{
    success: boolean;
    firestore?: boolean;
    realtimeDatabase?: boolean;
    storage?: boolean;
    error?: string;
  } | null>(null);
  const [syncResult, setSyncResult] = useState<{ success: boolean; synced?: string[]; syncedAt?: string; error?: string } | null>(null);

  const session = readStoredSession();
  const isAdmin = session?.user?.role === 'admin';

  useEffect(() => {
    void Promise.all([fetchCloudStatus(), fetchCloudConfig(), fetchWebConfig()]).finally(() => setLoading(false));
  }, []);

  const fetchCloudStatus = async () => {
    try {
      const res = await fetch('/api/cloud/status');
      const data = await res.json();
      setCloudStatus(data);
    } catch {}
  };

  const fetchWebConfig = async () => {
    try {
      const res = await fetch('/api/cloud/config/public');
      const data = await res.json();
      setWebConfig(data);
    } catch {}
  };

  const fetchCloudConfig = async () => {
    try {
      const res = await fetch('/api/cloud/config');
      const data = await res.json();
      if (res.ok && data?.success) {
        setCloudConfig((prev) => ({
          ...prev,
          projectId: data.projectId || "",
          databaseURL: data.databaseURL || "",
          storageBucket: data.storageBucket || "",
          serviceAccountPath: data.serviceAccountPath || "",
        }));
      }
    } catch {}
  };

  const saveCloudConfig = async () => {
    setSavingConfig(true);
    try {
      const res = await fetch('/api/cloud/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(cloudConfig),
      });
      const data = await res.json();
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || "Failed to save cloud configuration");
      }
      toast.success('Cloud configuration saved');
      setTestResult(data.probe ? {
        success: Boolean(data.probe?.success),
        firestore: Boolean(data.probe?.firestore?.ok),
        realtimeDatabase: Boolean(data.probe?.realtimeDatabase?.ok),
        storage: Boolean(data.probe?.storage?.ok),
        error: data.probe?.error || undefined,
      } : null);
      await Promise.all([fetchCloudStatus(), fetchCloudConfig()]);
    } catch (e: any) {
      toast.error(e?.message || "Failed to save cloud configuration");
    } finally {
      setSavingConfig(false);
    }
  };

  const testConnection = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const res = await fetch('/api/cloud/test', { method: 'POST' });
      const data = await res.json();
      setTestResult(data);
      if (data.success) toast.success('Firebase connection test passed!');
      else toast.error(data.error || 'Firebase connection test failed');
    } catch (e: any) {
      setTestResult({ success: false, error: e.message || 'Test failed' });
      toast.error('Firebase connection test failed');
    } finally {
      setTesting(false);
    }
  };

  const syncAll = async () => {
    setSyncing(true);
    setSyncResult(null);
    try {
      const res = await fetch('/api/cloud/sync-all', { method: 'POST' });
      const data = await res.json();
      setSyncResult(data);
      if (data.success) toast.success(`Synced: ${data.synced?.join(', ')}`);
      else toast.error(data.error || 'Sync failed');
    } catch (e: any) {
      setSyncResult({ success: false, error: e.message || 'Sync failed' });
      toast.error('Full sync failed');
    } finally {
      setSyncing(false);
    }
  };

  if (!isAdmin) return null;

  if (loading) {
    return (
      <Card className="border-2 border-orange-500/50">
        <CardContent className="py-6 text-center text-muted-foreground">
          <Loader2 className="h-5 w-5 animate-spin mx-auto mb-2" />
          Loading Firebase Cloud status...
        </CardContent>
      </Card>
    );
  }

  return (
    <Card className="border-2 border-orange-500/50">
      <CardHeader>
        <div className="flex items-center justify-between">
          <div>
            <CardTitle className="flex items-center gap-2">
              <Cloud className="h-5 w-5 text-orange-500" />
              Firebase Cloud
            </CardTitle>
            <CardDescription>Real-time cloud sync, remote drone control, and data persistence via Firebase</CardDescription>
          </div>
          <div className="flex flex-col items-end gap-1">
            <Badge className={webConfig?.enabled ? "bg-blue-700 text-white" : "bg-slate-700 text-white"} title="Browser writes directly to Firestore using the public Web SDK config">
              Web SDK: {webConfig?.enabled ? "Configured" : "Missing"}
            </Badge>
            <Badge className={cloudStatus?.enabled ? "bg-emerald-700 text-white" : "bg-amber-700 text-white"} title="Server-side Admin SDK (requires service account JSON) for telemetry/event ingest">
              Admin SDK: {cloudStatus?.enabled ? "Connected" : "Not Configured"}
            </Badge>
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {webConfig?.enabled && !cloudStatus?.enabled && (
          <div className="p-3 bg-blue-500/10 border border-blue-500/30 rounded-lg text-xs text-foreground">
            <strong className="text-blue-500">Web SDK active:</strong> The browser is configured to write directly to project <span className="font-mono">{webConfig.projectId}</span>. Server-side ingest (telemetry, mission logs) requires a service account below.
          </div>
        )}
        <div className="p-3 bg-muted/30 rounded-lg space-y-3">
          <p className="text-sm font-medium">Cloud Configuration (editable from dashboard)</p>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div className="space-y-1">
              <Label className="text-xs">Firebase Project ID</Label>
              <Input aria-label="Firebase Project ID"
                value={cloudConfig.projectId}
                onChange={(e) => setCloudConfig((prev) => ({ ...prev, projectId: e.target.value }))}
                placeholder="your-project-id"
              />
            </div>
            <div className="space-y-1">
              <Label className="text-xs">Realtime DB URL</Label>
              <Input aria-label="Realtime DB URL"
                value={cloudConfig.databaseURL}
                onChange={(e) => setCloudConfig((prev) => ({ ...prev, databaseURL: e.target.value }))}
                placeholder="https://...-default-rtdb.firebaseio.com"
              />
            </div>
            <div className="space-y-1">
              <Label className="text-xs">Storage Bucket</Label>
              <Input aria-label="Storage Bucket"
                value={cloudConfig.storageBucket}
                onChange={(e) => setCloudConfig((prev) => ({ ...prev, storageBucket: e.target.value }))}
                placeholder="your-project-id.firebasestorage.app"
              />
            </div>
            <div className="space-y-1">
              <Label className="text-xs">Service Account File Path</Label>
              <Input aria-label="Service Account File Path"
                value={cloudConfig.serviceAccountPath}
                onChange={(e) => setCloudConfig((prev) => ({ ...prev, serviceAccountPath: e.target.value }))}
                placeholder="/abs/path/to/firebase-admin.json"
              />
            </div>
          </div>
          <div className="space-y-1">
            <Label className="text-xs">Service Account JSON (optional)</Label>
            <textarea aria-label="Service Account JSON (optional)"
              className="w-full min-h-[92px] rounded-md border bg-background px-3 py-2 text-sm"
              value={cloudConfig.serviceAccountJson}
              onChange={(e) => setCloudConfig((prev) => ({ ...prev, serviceAccountJson: e.target.value }))}
              placeholder='{"type":"service_account",...}'
            />
          </div>
          <div className="space-y-1">
            <Label className="text-xs">Service Account Base64 (optional)</Label>
            <Input aria-label="Service Account Base64 (optional)"
              value={cloudConfig.serviceAccountBase64}
              onChange={(e) => setCloudConfig((prev) => ({ ...prev, serviceAccountBase64: e.target.value }))}
              placeholder="Base64 encoded service account JSON"
            />
          </div>
          <div className="flex gap-2">
            <Button onClick={saveCloudConfig} disabled={savingConfig}>
              {savingConfig ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <Save className="h-4 w-4 mr-1" />}
              Save Cloud Config
            </Button>
            <Button variant="outline" onClick={() => { void fetchCloudConfig(); }} disabled={savingConfig}>
              <RefreshCw className="h-4 w-4 mr-1" />
              Reload
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">
            Config source: Project({cloudStatus?.source?.projectId || "unset"}), DB({cloudStatus?.source?.databaseURL || "unset"}), Bucket({cloudStatus?.source?.storageBucket || "unset"}), Service Account({cloudStatus?.source?.serviceAccount || "unset"})
          </p>
        </div>

        {cloudStatus?.enabled ? (
          <>
            <div className="p-3 bg-muted/30 rounded-lg space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-sm text-muted-foreground">Project ID</span>
                <span className="font-mono text-sm">{cloudStatus.projectId}</span>
              </div>
              {cloudStatus.databaseUrl && (
                <div className="flex items-center justify-between">
                  <span className="text-sm text-muted-foreground">Realtime DB</span>
                  <span className="font-mono text-xs truncate max-w-[200px]">{cloudStatus.databaseUrl}</span>
                </div>
              )}
              {cloudStatus.storageBucket && (
                <div className="flex items-center justify-between">
                  <span className="text-sm text-muted-foreground">Storage Bucket</span>
                  <span className="font-mono text-xs truncate max-w-[200px]">{cloudStatus.storageBucket}</span>
                </div>
              )}
              <div className="flex items-center justify-between">
                <span className="text-sm text-muted-foreground">Service Account</span>
                {cloudStatus.hasServiceAccount ? (
                  <Badge variant="outline" className="text-emerald-500 border-emerald-500">
                    <Check className="h-3 w-3 mr-1" /> Configured
                  </Badge>
                ) : (
                  <Badge variant="outline" className="text-amber-500 border-amber-500">
                    <AlertTriangle className="h-3 w-3 mr-1" /> Missing
                  </Badge>
                )}
              </div>
            </div>

            <div className="flex gap-2">
              <Button variant="outline" onClick={testConnection} disabled={testing} data-testid="button-firebase-test">
                {testing ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <Wifi className="h-4 w-4 mr-1" />}
                Test Connection
              </Button>
              <Button onClick={syncAll} disabled={syncing} data-testid="button-firebase-sync-all">
                {syncing ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <Cloud className="h-4 w-4 mr-1" />}
                Sync All Data
              </Button>
            </div>

            {testResult && (
              <div className={`p-3 rounded-lg text-sm space-y-1 ${testResult.success ? 'bg-emerald-500/10 border border-emerald-500/30' : 'bg-red-500/10 border border-red-500/30'}`}>
                <p className="font-medium">{testResult.success ? 'Connection Test Passed' : 'Connection Test Failed'}</p>
                {testResult.success && (
                  <div className="grid grid-cols-3 gap-2 text-xs mt-2">
                    <div className="flex items-center gap-1">
                      {testResult.firestore ? <CheckCircle className="h-3 w-3 text-emerald-500" /> : <AlertTriangle className="h-3 w-3 text-amber-500" />}
                      Firestore
                    </div>
                    <div className="flex items-center gap-1">
                      {testResult.realtimeDatabase ? <CheckCircle className="h-3 w-3 text-emerald-500" /> : <AlertTriangle className="h-3 w-3 text-amber-500" />}
                      Realtime DB
                    </div>
                    <div className="flex items-center gap-1">
                      {testResult.storage ? <CheckCircle className="h-3 w-3 text-emerald-500" /> : <AlertTriangle className="h-3 w-3 text-amber-500" />}
                      Storage
                    </div>
                  </div>
                )}
                {testResult.error && <p className="text-xs text-destructive">{testResult.error}</p>}
              </div>
            )}

            {syncResult && (
              <div className={`p-3 rounded-lg text-sm ${syncResult.success ? 'bg-emerald-500/10 border border-emerald-500/30' : 'bg-red-500/10 border border-red-500/30'}`}>
                {syncResult.success ? (
                  <>
                    <p className="font-medium">Full Sync Complete</p>
                    <p className="text-xs text-muted-foreground">Synced: {syncResult.synced?.join(', ')}</p>
                    <p className="text-xs text-muted-foreground">At: {syncResult.syncedAt ? new Date(syncResult.syncedAt).toLocaleString() : ''}</p>
                  </>
                ) : (
                  <p className="text-destructive">{syncResult.error}</p>
                )}
              </div>
            )}

            <div className="space-y-2">
              <Label>Data synced to Firebase Cloud:</Label>
              <div className="grid grid-cols-2 gap-2 text-sm">
                <div className="flex items-center gap-2 text-muted-foreground">
                  <CheckCircle className="h-4 w-4 text-emerald-500" />
                  Missions & Waypoints
                </div>
                <div className="flex items-center gap-2 text-muted-foreground">
                  <CheckCircle className="h-4 w-4 text-emerald-500" />
                  Drone Registry & Location
                </div>
                <div className="flex items-center gap-2 text-muted-foreground">
                  <CheckCircle className="h-4 w-4 text-emerald-500" />
                  Flight Logs & Telemetry
                </div>
                <div className="flex items-center gap-2 text-muted-foreground">
                  <CheckCircle className="h-4 w-4 text-emerald-500" />
                  Vehicle Commands (Arm/Disarm)
                </div>
                <div className="flex items-center gap-2 text-muted-foreground">
                  <CheckCircle className="h-4 w-4 text-emerald-500" />
                  Swarm Actions & Formations
                </div>
                <div className="flex items-center gap-2 text-muted-foreground">
                  <CheckCircle className="h-4 w-4 text-emerald-500" />
                  Audio/Speaker Sessions
                </div>
                <div className="flex items-center gap-2 text-muted-foreground">
                  <CheckCircle className="h-4 w-4 text-emerald-500" />
                  Media Assets & Recordings
                </div>
                <div className="flex items-center gap-2 text-muted-foreground">
                  <CheckCircle className="h-4 w-4 text-emerald-500" />
                  Sensor Data & Motor Telemetry
                </div>
                <div className="flex items-center gap-2 text-muted-foreground">
                  <CheckCircle className="h-4 w-4 text-emerald-500" />
                  Settings & Configuration
                </div>
                <div className="flex items-center gap-2 text-muted-foreground">
                  <CheckCircle className="h-4 w-4 text-emerald-500" />
                  Team Messages & DMs
                </div>
              </div>
            </div>

            <div className="p-3 bg-blue-500/10 border border-blue-500/30 rounded-lg space-y-2">
              <p className="text-sm font-medium flex items-center gap-2">
                <Radio className="h-4 w-4 text-blue-500" />
                Remote Drone Control via Cloud
              </p>
              <p className="text-xs text-muted-foreground">
                When hosted on Firebase, this app can remotely control drones through the cloud.
                All vehicle commands (arm, disarm, mode changes), speaker/microphone sessions,
                swarm actions, and manual control frames are published to Firebase Realtime Database
                in real-time. An onboard Raspberry Pi running M.O.U.S.E in onboard mode subscribes
                to these commands and executes them locally via MAVLink.
              </p>
            </div>
          </>
        ) : (
          <div className="p-4 bg-amber-500/10 border border-amber-500/30 rounded-lg space-y-3">
            <p className="text-sm font-medium">Firebase Cloud is not configured</p>
            <p className="text-sm text-muted-foreground">
              You can connect Firebase entirely from this dashboard — no <code className="bg-muted px-1 rounded font-mono text-xs">.env</code> editing required.
            </p>
            <ol className="list-decimal list-inside space-y-1 text-xs text-muted-foreground ml-1">
              <li>
                In the <strong>Cloud Configuration</strong> form above, enter your <strong>Firebase Project ID</strong>{" "}
                (e.g. <code className="bg-muted px-1 rounded font-mono">your-project-id</code>),{" "}
                <strong>Realtime DB URL</strong>, and <strong>Storage Bucket</strong>.
              </li>
              <li>
                Paste the full <strong>Service Account JSON</strong> (from Firebase Console → Project Settings → Service Accounts → Generate new private key) into the Service Account JSON box.
              </li>
              <li>
                Click <strong>Save Cloud Config</strong> — the server will probe Firestore, RTDB, and Storage and report results below.
              </li>
            </ol>
            <p className="text-[11px] text-muted-foreground">
              Need a project? Create one at{" "}
              <a href="https://console.firebase.google.com" target="_blank" rel="noopener noreferrer" className="text-primary hover:underline">
                console.firebase.google.com
              </a>{" "}
              and enable Firestore, Realtime Database, and Cloud Storage.
            </p>

            <details className="rounded border border-border/40 bg-muted/20">
              <summary className="cursor-pointer text-xs px-2 py-1 text-muted-foreground hover:text-foreground">
                Advanced — environment variable equivalents
              </summary>
              <div className="px-3 pb-2 pt-1 text-xs space-y-1 text-muted-foreground">
                <p>
                  Equivalent server-side env vars. <strong>Note:</strong> if both an env var and a dashboard value are set, the env var wins — clear the env var (or restart without it) to use the dashboard value.
                </p>
                <ul className="list-disc list-inside space-y-0.5 ml-1">
                  <li><code className="bg-muted px-1 rounded font-mono">FIREBASE_PROJECT_ID</code></li>
                  <li><code className="bg-muted px-1 rounded font-mono">FIREBASE_DATABASE_URL</code></li>
                  <li><code className="bg-muted px-1 rounded font-mono">FIREBASE_STORAGE_BUCKET</code></li>
                  <li><code className="bg-muted px-1 rounded font-mono">FIREBASE_SERVICE_ACCOUNT_JSON</code> — full JSON contents</li>
                  <li><code className="bg-muted px-1 rounded font-mono">FIREBASE_SERVICE_ACCOUNT_BASE64</code> — alternative: base64-encoded JSON</li>
                  <li><code className="bg-muted px-1 rounded font-mono">FIREBASE_SERVICE_ACCOUNT_PATH</code> — alternative: absolute path to a key file</li>
                </ul>
              </div>
            </details>

            {cloudStatus?.hasServiceAccount && !cloudStatus?.projectId && (
              <div className="p-2 bg-red-500/10 rounded text-xs text-destructive">
                Service account detected but Firebase Project ID is not set. Add the project ID above and click Save Cloud Config.
              </div>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
