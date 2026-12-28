// 3D mapping / photogrammetry (Camera & Sensor Feeds > 3D Mapping). Moved out
// of pages/home.tsx unchanged apart from two fixes, so it can be tested on its own:
// a failed reconstruction now shows its error (it was an unhandled promise
// rejection), and status is polled while this panel is shown.
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";

export interface Mapping3DStatus {
  active: boolean;
  framesCaptured: number;
  coveragePercent: number;
  confidence: number;
  distanceEstimate: number;
  lastFrameAt: string | null;
  lastModelPath: string | null;
  lastModelGeneratedAt: string | null;
}

/** Frames needed before the server will try a reconstruction. */
export const MIN_FRAMES_FOR_RECONSTRUCTION = 10;
const POLL_MS = 2500;
const LATEST_MODEL_URL = "/api/mapping/3d/model/latest";

/**
 * Downloads the latest model through fetch, which carries the session token.
 * Opening the URL in a new window sent no token, so it showed
 * "Authentication required" instead of the model.
 */
async function downloadLatestModel(): Promise<void> {
  const res = await fetch(LATEST_MODEL_URL);
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data?.error || `Model download failed (HTTP ${res.status})`);
  }
  const url = URL.createObjectURL(await res.blob());
  const link = document.createElement("a");
  link.href = url;
  link.download = `mouse_3d_model_${Date.now()}.json`;
  link.rel = "noopener";
  link.click();
  // Revoked after the click has been handled, not during it.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function PriorMappingCaptures() {
  type MediaItem = { id: string; filename: string; storagePath?: string | null; capturedAt?: string; type?: string };
  const [items, setItems] = useState<MediaItem[]>([]);
  useEffect(() => {
    let cancelled = false;
    fetch("/api/media", { credentials: "include" })
      .then((r) => r.json())
      .then((data) => {
        if (cancelled) return;
        const list = Array.isArray(data) ? data : [];
        const photos = list
          .filter((a: any) => String(a?.type || "").toLowerCase() === "photo" || String(a?.mimeType || "").startsWith("image/"))
          .slice(0, 24);
        setItems(photos);
      })
      .catch(() => setItems([]));
    return () => {
      cancelled = true;
    };
  }, []);
  return (
    <div className="p-3 sm:p-4 bg-card rounded-lg border border-border">
      <h3 className="text-base sm:text-lg font-bold mb-2 flex items-center gap-2">
        <span className="w-2 h-2 bg-amber-500 rounded-full" />
        Prior Captures ({items.length})
      </h3>
      {items.length === 0 ? (
        <p className="text-xs text-muted-foreground">No captures yet — fly nadir passes to populate this gallery.</p>
      ) : (
        <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-6 gap-2">
          {items.map((it) => (
            <div
              key={it.id}
              className="aspect-square rounded border border-border overflow-hidden bg-black/40 group relative"
              data-testid={`mapping-capture-${it.id}`}
            >
              {it.storagePath ? (
                <img
                  src={it.storagePath.startsWith("http") || it.storagePath.startsWith("/") ? it.storagePath : `/${it.storagePath}`}
                  alt={it.filename}
                  className="w-full h-full object-cover"
                  onError={(e) => {
                    (e.currentTarget as HTMLImageElement).style.display = "none";
                  }}
                />
              ) : (
                <div className="w-full h-full flex items-center justify-center text-[10px] text-muted-foreground">
                  {it.filename}
                </div>
              )}
              <div className="absolute inset-x-0 bottom-0 bg-black/60 text-white text-[9px] px-1 py-0.5 truncate opacity-0 group-hover:opacity-100">
                {it.filename}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function MappingPanel() {
  const [mappingStatus, setMappingStatus] = useState<Mapping3DStatus>({
    active: true,
    framesCaptured: 0,
    coveragePercent: 0,
    confidence: 0,
    distanceEstimate: 0,
    lastFrameAt: null,
    lastModelPath: null,
    lastModelGeneratedAt: null,
  });
  const [mappingBusy, setMappingBusy] = useState(false);

  const refreshMappingStatus = async () => {
    const res = await fetch("/api/mapping/3d/status");
    if (!res.ok) return;
    const data = await res.json();
    if (data?.status) {
      setMappingStatus(data.status);
    }
  };

  const handleReconstruct3D = async () => {
    try {
      setMappingBusy(true);
      const res = await fetch("/api/mapping/3d/reconstruct", { method: "POST" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        throw new Error(data.error || "3D reconstruction failed");
      }
      await refreshMappingStatus();
      toast.success("3D model generated");
    } catch (err: any) {
      toast.error(err?.message || "3D reconstruction failed");
    } finally {
      setMappingBusy(false);
    }
  };

  const handleDownloadModel = async () => {
    try {
      await downloadLatestModel();
    } catch (err: any) {
      toast.error(err?.message || "Model download failed");
    }
  };

  const handleReset3D = async () => {
    try {
      setMappingBusy(true);
      await fetch("/api/mapping/3d/reset", { method: "POST" });
      await refreshMappingStatus();
    } catch (err: any) {
      toast.error(err?.message || "Reset failed");
    } finally {
      setMappingBusy(false);
    }
  };

  useEffect(() => {
    const poll = () => void refreshMappingStatus().catch(() => {});
    poll();
    const timer = window.setInterval(poll, POLL_MS);
    return () => window.clearInterval(timer);
  }, []);

  return (
    <div className="p-3 sm:p-4 bg-card rounded-lg border border-border">
      <h3 className="text-base sm:text-lg font-bold mb-2 sm:mb-3 flex items-center gap-2">
        <span className="w-2 h-2 bg-primary rounded-full animate-pulse" />
        3D Mapping (experimental)
      </h3>
      {/* Say what the numbers are: frames are detection results from the camera
          panel's laptop-camera fallback detector (no pixels are sent), and the
          coverage is an estimate, partly from the frame count. */}
      <p className="text-[10px] sm:text-xs text-muted-foreground mb-2 sm:mb-3" data-testid="mapping-source-note">
        Built from browser-camera detection frames (object positions only, no photos). Not survey-grade photogrammetry.
      </p>
      <div className="grid grid-cols-3 gap-2 sm:gap-4">
        <div className="p-2 sm:p-4 bg-muted/30 rounded-lg text-center">
          <p className="text-lg sm:text-2xl font-bold text-primary" data-testid="mapping-frames">{mappingStatus.framesCaptured}</p>
          <p className="text-[10px] sm:text-xs text-muted-foreground">Detection frames</p>
        </div>
        <div className="p-2 sm:p-4 bg-muted/30 rounded-lg text-center">
          <p className="text-lg sm:text-2xl font-bold text-amber-500" data-testid="mapping-coverage">{mappingStatus.coveragePercent}%</p>
          <p className="text-[10px] sm:text-xs text-muted-foreground">Coverage (estimate)</p>
        </div>
        <div className="p-2 sm:p-4 bg-muted/30 rounded-lg text-center">
          <p className="text-lg sm:text-2xl font-bold text-emerald-500" data-testid="mapping-confidence">{mappingStatus.confidence}%</p>
          <p className="text-[10px] sm:text-xs text-muted-foreground">Confidence</p>
        </div>
      </div>
      <div className="mt-3 h-2 rounded bg-muted overflow-hidden">
        <div
          className="h-full bg-primary transition-all"
          style={{ width: `${Math.max(0, Math.min(100, mappingStatus.coveragePercent))}%` }}
        />
      </div>
      <div className="mt-3 flex flex-wrap gap-2">
        <Button
          variant="outline"
          size="sm"
          onClick={handleReset3D}
          disabled={mappingBusy}
          data-testid="button-reset-3d-mapping"
        >
          Reset Capture
        </Button>
        <Button
          size="sm"
          onClick={handleReconstruct3D}
          disabled={mappingBusy || mappingStatus.framesCaptured < MIN_FRAMES_FOR_RECONSTRUCTION}
          data-testid="button-generate-3d-map"
        >
          Generate 3D Map
        </Button>
        {mappingStatus.lastModelPath && (
          <Button
            variant="secondary"
            size="sm"
            onClick={handleDownloadModel}
            data-testid="button-open-3d-artifact"
          >
            Download Model (JSON)
          </Button>
        )}
      </div>
      <div className="mt-3 sm:mt-4 space-y-2">
        <div className="p-2 sm:p-3 bg-amber-500/10 border border-amber-500/30 rounded text-[10px] sm:text-xs text-amber-500">
          <strong>Note:</strong> For best 3D reconstruction, lock gimbal to nadir position.
        </div>
        <div className="p-2 sm:p-3 bg-muted/30 border border-border rounded text-[10px] sm:text-xs text-muted-foreground">
          <span className="font-semibold">Experimental:</span> frames arrive only while the camera panel runs its
          fallback detector on a laptop camera. The model is a coarse point set (JSON), not an orthomosaic or mesh.
        </div>
      </div>
    </div>
  );
}
