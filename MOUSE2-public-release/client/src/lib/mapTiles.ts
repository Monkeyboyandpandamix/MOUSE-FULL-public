/**
 * UX-2: one place for the map tile sources.
 *
 * CARTO's dark basemap now answers keyless requests with an "API KEY REQUIRED"
 * image (HTTP 200, so Leaflet cannot tell it failed). The dark style therefore
 * uses the keyless OpenStreetMap tiles with a CSS dark filter (`map-tiles-dark`
 * in index.css) instead.
 */
export type MapTileStyle = "dark" | "street" | "satellite";

export interface MapTileSource {
  url: string;
  attribution: string;
  /** Extra class for the Leaflet tile pane (used for the dark filter). */
  className?: string;
}

const OSM_ATTRIBUTION = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';

export const MAP_TILES: Record<MapTileStyle, MapTileSource> = {
  street: {
    url: "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",
    attribution: OSM_ATTRIBUTION,
  },
  dark: {
    url: "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",
    attribution: OSM_ATTRIBUTION,
    className: "map-tiles-dark",
  },
  satellite: {
    url: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
    attribution: '&copy; <a href="https://www.esri.com/">Esri</a>',
  },
};

export function mapTileSource(style: string | null | undefined): MapTileSource {
  if (style === "street" || style === "standard") return MAP_TILES.street;
  if (style === "satellite") return MAP_TILES.satellite;
  return MAP_TILES.dark;
}
