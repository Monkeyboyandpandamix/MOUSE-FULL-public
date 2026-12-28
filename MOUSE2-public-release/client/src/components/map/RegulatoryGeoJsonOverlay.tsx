import { useEffect, useLayoutEffect, useMemo, useState, useRef, useCallback } from "react";
import { GeoJSON } from "react-leaflet";
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";
import { ChevronDown, ChevronUp, GripVertical } from "lucide-react";
import { arrowKeyMove } from "@/lib/a11y";
import { bboxForRange, bboxParam, featurePopupHtml, needsRefetch, sourceNote, type Bbox, type LatLng, type LayerSource } from "@/lib/faaOverlay";

const DEFAULT_RADIUS_MILES = 30;
const PANEL_MARGIN = 8;
// Fallbacks for before the panel has mounted inside its map.
const PANEL_SAFE_LEFT = 88;
const PANEL_SAFE_TOP = 72;
// Default spot inside the map: right of Leaflet's zoom buttons (top-left,
// ~44 px wide with margin) so the panel covers no control (WCAG 2.4.11).
const PANEL_DEFAULT_INSET_X = 56;
const PANEL_DEFAULT_INSET_Y = PANEL_MARGIN;
// v1 stored a viewport position that covered the top bar, the page-help button
// and the zoom buttons; v2 positions are kept inside the map.
const PANEL_POS_KEY = "mouse_faa_panel_pos_v2";

type Bounds = { left: number; top: number; right: number; bottom: number };

/** The map this panel floats over, so it cannot be moved onto the top bar or sidebar. */
function mapBounds(panel: HTMLElement | null): Bounds {
  const r = panel?.closest(".leaflet-container")?.getBoundingClientRect();
  if (r && r.width > 0 && r.height > 0) return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
  return { left: PANEL_SAFE_LEFT, top: PANEL_SAFE_TOP, right: window.innerWidth, bottom: window.innerHeight };
}

type FeatureCollection = {
  type: "FeatureCollection";
  features: any[];
};

interface LayerConfig {
  id: string;
  label: string;
  /** Server layer: /api/airspace/faa?layer=<id>, or "tfr" for /api/airspace/tfr. */
  layer: string;
  color: string;
  defaultOn: boolean;
  /** The server's per-request limit for this layer (degrees per side). */
  maxSpanDeg: number;
}

// Live from the FAA through the server (server/services/faaAirspace.ts).
const LAYERS: LayerConfig[] = [
  { id: "tfr", label: "Temporary Flight Restrictions (TFR)", layer: "tfr", color: "#dc2626", defaultOn: true, maxSpanDeg: 6 },
  { id: "national-security", label: "National Security Restrictions", layer: "national", color: "#ef4444", defaultOn: true, maxSpanDeg: 4 },
  { id: "part-time-security", label: "Part-Time Security Restrictions", layer: "part_time", color: "#f59e0b", defaultOn: true, maxSpanDeg: 4 },
  { id: "pending-security", label: "Pending Security Restrictions", layer: "pending", color: "#3b82f6", defaultOn: true, maxSpanDeg: 4 },
  { id: "faa-facility", label: "UAS Facility Map (LAANC ceilings)", layer: "facility", color: "#22c55e", defaultOn: false, maxSpanDeg: 1 },
  { id: "recreational", label: "Recreational Flyer Fixed Sites", layer: "recreational", color: "#a855f7", defaultOn: false, maxSpanDeg: 4 },
];

type LayerMeta = { source?: LayerSource; fetchedAt?: string | null; bbox: Bbox; truncated?: boolean };

function haversineMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371000;
  const φ1 = (lat1 * Math.PI) / 180;
  const φ2 = (lat2 * Math.PI) / 180;
  const Δφ = ((lat2 - lat1) * Math.PI) / 180;
  const Δλ = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(Δφ / 2) * Math.sin(Δφ / 2) +
    Math.cos(φ1) * Math.cos(φ2) * Math.sin(Δλ / 2) * Math.sin(Δλ / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

function getGeometryCenter(geom: any): [number, number] | null {
  if (!geom) return null;
  if (geom.type === "Point") return geom.coordinates ? [geom.coordinates[1], geom.coordinates[0]] : null;
  if (geom.type === "Polygon" && geom.coordinates?.[0]?.length) {
    const coords = geom.coordinates[0];
    let lat = 0, lon = 0;
    for (const c of coords) {
      lon += c[0];
      lat += c[1];
    }
    return [lat / coords.length, lon / coords.length];
  }
  if (geom.type === "MultiPolygon" && geom.coordinates?.length) {
    const first = geom.coordinates[0]?.[0];
    if (!first?.length) return null;
    let lat = 0, lon = 0;
    for (const c of first) {
      lon += c[0];
      lat += c[1];
    }
    return [lat / first.length, lon / first.length];
  }
  return null;
}

function filterByRadius(
  fc: FeatureCollection | null,
  dronePos: [number, number] | null,
  operatorPos: [number, number] | null,
  radiusMeters: number,
): FeatureCollection | null {
  if (!fc?.features?.length) return fc;
  const refs = [dronePos, operatorPos].filter(Boolean) as [number, number][];
  if (refs.length === 0) return fc;
  const filtered = fc.features.filter((f) => {
    const center = getGeometryCenter(f.geometry);
    if (!center) return true;
    const [lat, lon] = center;
    return refs.some(([refLat, refLon]) => haversineMeters(lat, lon, refLat, refLon) <= radiusMeters);
  });
  return { ...fc, features: filtered };
}

interface RegulatoryGeoJsonOverlayProps {
  showControl?: boolean;
  controlClassName?: string;
  dronePosition?: [number, number] | null;
  operatorPosition?: [number, number] | null;
  /** Where the panel starts, from the map's top-left corner (px). Keep it off the map's own controls. */
  defaultInset?: { x: number; y: number };
}

export function RegulatoryGeoJsonOverlay({
  showControl = true,
  controlClassName = "",
  dronePosition = null,
  operatorPosition = null,
  defaultInset,
}: RegulatoryGeoJsonOverlayProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const clampPanelPosition = useCallback((x: number, y: number, panelWidth = 288, panelHeight = 200) => {
    const b = mapBounds(panelRef.current);
    const minX = b.left + PANEL_MARGIN;
    const minY = b.top + PANEL_MARGIN;
    const maxX = Math.max(minX, b.right - panelWidth - PANEL_MARGIN);
    const maxY = Math.max(minY, b.bottom - panelHeight - PANEL_MARGIN);
    return {
      x: Math.max(minX, Math.min(x, maxX)),
      y: Math.max(minY, Math.min(y, maxY)),
    };
  }, []);
  const defaultPanelPosition = useCallback(() => {
    const b = mapBounds(panelRef.current);
    return { x: b.left + (defaultInset?.x ?? PANEL_DEFAULT_INSET_X), y: b.top + (defaultInset?.y ?? PANEL_DEFAULT_INSET_Y) };
  }, [defaultInset?.x, defaultInset?.y]);
  const resetPanelPosition = useCallback(() => {
    localStorage.removeItem(PANEL_POS_KEY);
    setPanelPos(defaultPanelPosition());
  }, [defaultPanelPosition]);

  const [enabled, setEnabled] = useState<Record<string, boolean>>(
    () => Object.fromEntries(LAYERS.map((l) => [l.id, l.defaultOn])),
  );
  const [displayRangeMiles, setDisplayRangeMiles] = useState<number>(() => {
    const raw = Number(localStorage.getItem("mouse_airspace_display_range_miles") || DEFAULT_RADIUS_MILES);
    return Number.isFinite(raw) ? Math.max(1, Math.min(200, raw)) : DEFAULT_RADIUS_MILES;
  });
  const [data, setData] = useState<Record<string, FeatureCollection | null>>({});
  const [loading, setLoading] = useState<Record<string, boolean>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [meta, setMeta] = useState<Record<string, LayerMeta>>({});
  const [collapsed, setCollapsed] = useState(false);
  const [panelPos, setPanelPos] = useState(() => {
    try {
      localStorage.removeItem("mouse_faa_panel_pos");
      const saved = localStorage.getItem(PANEL_POS_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        const x = Number(parsed?.x);
        const y = Number(parsed?.y);
        if (Number.isFinite(x) && Number.isFinite(y)) {
          const minX = Math.max(PANEL_MARGIN, PANEL_SAFE_LEFT);
          const maxX = Math.max(minX, window.innerWidth - 300);
          const maxY = Math.max(PANEL_SAFE_TOP, window.innerHeight - 200);
          return {
            x: Math.max(minX, Math.min(x, maxX)),
            y: Math.max(PANEL_SAFE_TOP, Math.min(y, maxY)),
          };
        }
      }
      return { x: PANEL_SAFE_LEFT, y: PANEL_SAFE_TOP };
    } catch { return { x: PANEL_SAFE_LEFT, y: PANEL_SAFE_TOP }; }
  });
  const [isDragging, setIsDragging] = useState(false);
  const dragStartRef = useRef({ x: 0, y: 0 });
  // Until it has mounted the panel cannot see its map; place it then, unless saved.
  useLayoutEffect(() => {
    if (!localStorage.getItem(PANEL_POS_KEY)) setPanelPos(defaultPanelPosition());
  }, [defaultPanelPosition]);
  const radiusMeters = displayRangeMiles * 1609.344;
  useEffect(() => {
    setMeta({});
  }, [radiusMeters]);

  useEffect(() => {
    localStorage.setItem(PANEL_POS_KEY, JSON.stringify(panelPos));
  }, [panelPos]);

  useEffect(() => {
    const panelW = panelRef.current?.offsetWidth || (collapsed ? 120 : 288);
    const panelH = panelRef.current?.offsetHeight || 200;
    // Functional update: the mount-time default (useLayoutEffect above) may be
    // newer than the panelPos this effect closed over.
    setPanelPos((prev) => {
      const next = clampPanelPosition(prev.x, prev.y, panelW, panelH);
      return next.x === prev.x && next.y === prev.y ? prev : next;
    });
  }, [panelPos.x, panelPos.y, collapsed, clampPanelPosition]);

  useEffect(() => {
    const onResize = () => {
      const panelW = panelRef.current?.offsetWidth || (collapsed ? 120 : 288);
      const panelH = panelRef.current?.offsetHeight || 200;
      setPanelPos((prev) => clampPanelPosition(prev.x, prev.y, panelW, panelH));
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [collapsed, clampPanelPosition]);

  const handleDragStart = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(true);
    dragStartRef.current = { x: e.clientX - panelPos.x, y: e.clientY - panelPos.y };
  }, [panelPos]);

  useEffect(() => {
    if (!isDragging) return;
    const onMove = (e: MouseEvent) => {
      const panelW = panelRef.current?.offsetWidth || 288;
      const panelH = panelRef.current?.offsetHeight || 200;
      setPanelPos(clampPanelPosition(
        e.clientX - dragStartRef.current.x,
        e.clientY - dragStartRef.current.y,
        panelW,
        panelH,
      ));
    };
    const onUp = () => setIsDragging(false);
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
    return () => {
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
    };
  }, [isDragging]);

  useEffect(() => {
    const onSession = (e: CustomEvent<{ isLoggedIn?: boolean }>) => {
      if (e.detail?.isLoggedIn) {
        setEnabled(Object.fromEntries(LAYERS.map((l) => [l.id, true])));
      }
    };
    window.addEventListener("session-change" as any, onSession);
    return () => window.removeEventListener("session-change" as any, onSession);
  }, []);

  useEffect(() => {
    const syncRange = () => {
      const raw = Number(localStorage.getItem("mouse_airspace_display_range_miles") || DEFAULT_RADIUS_MILES);
      const next = Number.isFinite(raw) ? Math.max(1, Math.min(200, raw)) : DEFAULT_RADIUS_MILES;
      setDisplayRangeMiles(next);
    };
    const onStorage = (e: StorageEvent) => {
      if (e.key && e.key !== "mouse_airspace_display_range_miles") return;
      syncRange();
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener("airspace-display-range-changed", syncRange as EventListener);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("airspace-display-range-changed", syncRange as EventListener);
    };
  }, []);

  // Area to show: around the drone, else the operator.
  const center: LatLng | null = dronePosition ?? operatorPosition ?? null;

  useEffect(() => {
    if (!center) return;
    const layersToLoad = LAYERS.filter(
      (layer) => enabled[layer.id] && !loading[layer.id] && needsRefetch(meta[layer.id]?.bbox ?? null, center),
    );
    if (layersToLoad.length === 0) return;

    let active = true;
    const loadAll = async () => {
      for (const layer of layersToLoad) {
        const bbox = bboxForRange(center, radiusMeters, layer.maxSpanDeg);
        setLoading((prev) => ({ ...prev, [layer.id]: true }));
        try {
          const url = layer.layer === "tfr"
            ? `/api/airspace/tfr?bbox=${bboxParam(bbox)}`
            : `/api/airspace/faa?layer=${encodeURIComponent(layer.layer)}&bbox=${bboxParam(bbox)}`;
          const res = await fetch(url);
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const json = await res.json();
          if (!active) return;
          const features = Array.isArray(json?.features) ? json.features : [];
          setData((prev) => ({ ...prev, [layer.id]: { type: "FeatureCollection", features } }));
          setMeta((prev) => ({ ...prev, [layer.id]: { source: json?.source, fetchedAt: json?.fetchedAt, bbox, truncated: Boolean(json?.truncated) } }));
          setErrors((prev) => ({ ...prev, [layer.id]: sourceNote(json?.source, json?.fetchedAt) }));
        } catch {
          if (!active) return;
          // Keep whatever was shown; try again when the area changes.
          setMeta((prev) => ({ ...prev, [layer.id]: { ...(prev[layer.id] || {}), bbox } }));
          setErrors((prev) => ({ ...prev, [layer.id]: "Could not reach the server for this layer" }));
        } finally {
          if (active) setLoading((prev) => ({ ...prev, [layer.id]: false }));
        }
      }
    };
    void loadAll();

    return () => {
      active = false;
    };
    // center is compared through needsRefetch; its array identity changes every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, loading, meta, center?.[0], center?.[1], radiusMeters]);

  const activeLayers = useMemo(() => LAYERS.filter((l) => enabled[l.id] && data[l.id]), [enabled, data]);

  const filteredData = useMemo(() => {
    const out: Record<string, FeatureCollection | null> = {};
    for (const layer of activeLayers) {
      const raw = data[layer.id];
      out[layer.id] = filterByRadius(raw, dronePosition, operatorPosition, radiusMeters);
    }
    return out;
  }, [activeLayers, data, dronePosition, operatorPosition, radiusMeters]);

  const totalVisibleFeatures = useMemo(
    () =>
      activeLayers.reduce((sum, layer) => {
        const count = filteredData[layer.id]?.features?.length || 0;
        return sum + count;
      }, 0),
    [activeLayers, filteredData],
  );

  return (
    <>
      {activeLayers.map((layer) => {
        const fc = filteredData[layer.id];
        if (!fc?.features?.length) return null;
        return (
          <GeoJSON
            key={`${layer.id}-${fc.features.length}-${displayRangeMiles}`}
            data={fc as any}
            style={() => ({
              color: layer.color,
              weight: 2,
              opacity: 0.9,
              fillColor: layer.color,
              fillOpacity: 0.2,
            })}
            onEachFeature={(feature, leafletLayer) => {
              leafletLayer.bindPopup(featurePopupHtml(feature.properties || {}, layer.label));
            }}
          />
        );
      })}

      {showControl && (
        <div
          ref={panelRef}
          className={`fixed z-[450] bg-card/90 backdrop-blur-md rounded-lg border border-border shadow-lg ${controlClassName}`.trim()}
          style={{ left: panelPos.x, top: panelPos.y, width: collapsed ? "auto" : 288 }}
          data-testid="faa-overlay-panel"
        >
          <div
            className="flex items-center justify-between p-2 gap-1 cursor-grab active:cursor-grabbing"
            onMouseDown={handleDragStart}
            onDoubleClick={resetPanelPosition}
            title="Drag this header to move, double-click to reset position"
          >
            <button
              className="p-0.5 text-muted-foreground hover:text-foreground"
              onMouseDown={(e) => e.stopPropagation()}
              onDoubleClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => {
                const move = arrowKeyMove(e);
                if (!move) return;
                e.preventDefault();
                if (move === "reset") {
                  resetPanelPosition();
                  return;
                }
                const panelW = panelRef.current?.offsetWidth || 288;
                const panelH = panelRef.current?.offsetHeight || 200;
                setPanelPos((prev) => clampPanelPosition(prev.x + move.dx, prev.y + move.dy, panelW, panelH));
              }}
              aria-label="Move FAA overlays panel (arrow keys, Shift for bigger steps, Home to reset)"
              title="Drag to move, double-click to reset position"
              data-testid="faa-panel-drag"
            >
              <GripVertical className="h-3.5 w-3.5" />
            </button>
            <span className="text-xs font-semibold flex-1">FAA Overlays</span>
            <span className="text-[10px] text-muted-foreground mr-1">{totalVisibleFeatures}</span>
            <button
              className="p-0.5 text-muted-foreground hover:text-foreground"
              onMouseDown={(e) => e.stopPropagation()}
              onDoubleClick={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                setCollapsed((c) => !c);
              }}
              data-testid="faa-panel-toggle"
              aria-label={collapsed ? "Expand FAA overlays" : "Collapse FAA overlays"}
              aria-expanded={!collapsed}
            >
              {collapsed ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronUp className="h-3.5 w-3.5" />}
            </button>
          </div>
          {!collapsed && (
            <div className="px-3 pb-3 space-y-2">
              {LAYERS.map((layer) => (
                <div key={layer.id} className="space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="inline-block h-2.5 w-4 rounded-sm" style={{ backgroundColor: layer.color }} />
                      <Label className="text-[11px] truncate">{layer.label}</Label>
                    </div>
                    <Switch aria-label={layer.label}
                      checked={Boolean(enabled[layer.id])}
                      onCheckedChange={(checked) => setEnabled((prev) => ({ ...prev, [layer.id]: checked }))}
                    />
                  </div>
                  {loading[layer.id] && <p className="text-[10px] text-blue-400 animate-pulse">Loading...</p>}
                  {errors[layer.id] && <p className="text-[10px] text-amber-500">{errors[layer.id]}</p>}
                </div>
              ))}
              <p className="text-[10px] text-muted-foreground">
                Visible within {displayRangeMiles}mi: {totalVisibleFeatures} feature(s).
                {!center && " Waiting for a drone or operator position."}
              </p>
              <p className="text-[10px] text-muted-foreground">
                Live FAA data. Advisory only: not an authorization to fly; check LAANC/B4UFLY and NOTAMs.
              </p>
            </div>
          )}
        </div>
      )}
    </>
  );
}
