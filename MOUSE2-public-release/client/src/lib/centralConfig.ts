/**
 * Lightweight write-through helpers that mirror legacy localStorage-based
 * settings into the unified backend app-config store.
 *
 * Usage:
 *   import { mirrorToCentralConfig } from "@/lib/centralConfig";
 *   localStorage.setItem("mouse_theme", value);
 *   mirrorToCentralConfig("ui.theme", value);
 *
 * The mirror call is fire-and-forget: it never throws, and if the user has
 * no system_settings permission it just no-ops (the local change still
 * applied). When the request DOES land, every other connected GCS receives
 * an `app_config_updated` WS broadcast and reflects the new value live.
 */

import { apiFetch } from "./api";
import { APP_CONFIG_KEYS } from "@shared/appConfig";

/**
 * Legacy keys that stay in this browser even though the registry lists them.
 * The map centre is each operator's own view: syncing it turned every pan or
 * zoom into a server write and a broadcast that moved every other GCS's map.
 */
const LOCAL_ONLY_LEGACY_KEYS = new Set(["mouse_map_center"]);

export function isLocalOnlyLegacyKey(legacyKey: string): boolean {
  return LOCAL_ONLY_LEGACY_KEYS.has(legacyKey);
}

const LEGACY_TO_CENTRAL: Record<string, string> = (() => {
  const out: Record<string, string> = {};
  for (const def of APP_CONFIG_KEYS) {
    if (def.legacyLocalStorageKey && !isLocalOnlyLegacyKey(def.legacyLocalStorageKey)) {
      out[def.legacyLocalStorageKey] = def.key;
    }
  }
  return out;
})();

export const MIRROR_DEBOUNCE_MS = 400;
const pendingMirrors = new Map<string, { value: unknown; timer: ReturnType<typeof setTimeout> }>();

function sendToCentralConfig(centralKey: string, value: unknown): void {
  // Parse JSON-strings so we store the actual value, not the literal string.
  let parsed: unknown = value;
  if (typeof value === "string") {
    try { parsed = JSON.parse(value); } catch { parsed = value; }
  }
  void apiFetch(`/api/app-config/${encodeURIComponent(centralKey)}`, {
    method: "PUT",
    body: JSON.stringify({ value: parsed }),
  }).catch(() => {
    // 401 (not yet logged in) / 403 (no system_settings perm) → silent.
    // localStorage already has the value, so this device still works.
  });
}

/**
 * Push a single key/value to the unified backend app-config store.
 *
 * Rapid writes to one key are coalesced with a trailing debounce: the LAST
 * value is sent once the writes stop. (A leading-edge throttle used to send
 * the first value of a burst and drop the rest, so the final change was lost
 * and the server broadcast a stale value to every client.)
 */
export function mirrorToCentralConfig(centralKey: string, value: unknown): void {
  if (typeof window === "undefined") return;
  const pending = pendingMirrors.get(centralKey);
  if (pending) clearTimeout(pending.timer);
  const timer = setTimeout(() => {
    const latest = pendingMirrors.get(centralKey);
    pendingMirrors.delete(centralKey);
    if (latest) sendToCentralConfig(centralKey, latest.value);
  }, MIRROR_DEBOUNCE_MS);
  pendingMirrors.set(centralKey, { value, timer });
}

/**
 * Map a legacy localStorage key to its central app-config key. Returns null
 * if the legacy key isn't registered.
 */
export function centralKeyForLegacy(legacyKey: string): string | null {
  return LEGACY_TO_CENTRAL[legacyKey] ?? null;
}

/**
 * Install a global hook so EVERY localStorage.setItem with a registered legacy
 * key automatically pushes to the central store too. Idempotent: safe to call
 * multiple times. Call once at app start.
 */
// Module-level reference to the unpatched, native setItem so the WS bridge
// can write without triggering the upstream mirror.
let originalSetItemRef: ((key: string, value: string) => void) | null = null;

export function installLocalStorageMirror(): void {
  if (typeof window === "undefined") return;
  const w = window as any;
  if (w.__mouseLocalStorageMirrorInstalled) return;
  w.__mouseLocalStorageMirrorInstalled = true;

  originalSetItemRef = window.localStorage.setItem.bind(window.localStorage);
  window.localStorage.setItem = function patchedSetItem(key: string, value: string) {
    originalSetItemRef!(key, value);
    // Suppression flag honored *inside* the patched setter so the WS bridge
    // can call us without echoing back to the server.
    if ((window as any).__mouseSuppressMirror) return;
    const central = LEGACY_TO_CENTRAL[key];
    if (central) mirrorToCentralConfig(central, value);
  } as typeof window.localStorage.setItem;
}

/**
 * Install a listener that turns incoming `app-config-updated` events (fanned
 * out by TopBar from the WS broadcast) into legacy `localStorage` writes +
 * the existing `gui-config-changed` CustomEvent, so panels that still read
 * from localStorage automatically pick up cross-client changes.
 */
export function installAppConfigBridge(): void {
  if (typeof window === "undefined") return;
  const w = window as any;
  if (w.__mouseAppConfigBridgeInstalled) return;
  w.__mouseAppConfigBridgeInstalled = true;

  window.addEventListener("app-config-updated", (e: Event) => {
    const detail = (e as CustomEvent<{ key?: string; value?: unknown }>).detail;
    if (!detail?.key) return;
    const def = APP_CONFIG_KEYS.find((k) => k.key === detail.key);
    if (!def?.legacyLocalStorageKey || isLocalOnlyLegacyKey(def.legacyLocalStorageKey)) return;
    try {
      if (detail.value === null || detail.value === undefined) {
        // A cleared value: remove the key rather than store the text "null",
        // which readers then parse into null and crash on.
        window.localStorage.removeItem(def.legacyLocalStorageKey);
      } else {
        const serialized =
          typeof detail.value === "string" ? detail.value : JSON.stringify(detail.value);
        // Suppress the mirror so we don't echo back to the server.
        const w2 = window as any;
        const prev = w2.__mouseSuppressMirror;
        w2.__mouseSuppressMirror = true;
        try {
          window.localStorage.setItem(def.legacyLocalStorageKey, serialized);
        } finally {
          w2.__mouseSuppressMirror = prev;
        }
      }
    } catch {
      /* ignore quota / serialization errors */
    }
    // Fire the legacy event so panels listening to it re-render.
    window.dispatchEvent(
      new CustomEvent("gui-config-changed", { detail: { [def.key]: detail.value } }),
    );
  });
}
