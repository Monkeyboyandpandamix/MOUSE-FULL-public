/**
 * Safe readers for JSON kept in localStorage.
 *
 * Several keys are synced from the central app-config store, so they can hold
 * any JSON another client (or an admin tool) wrote: `null`, an object where a
 * list was expected, or text that does not parse. One such value used to crash
 * every connected GCS on its next render.
 */

function readJson(key: string): unknown {
  try {
    const raw = localStorage.getItem(key);
    return raw == null ? undefined : JSON.parse(raw);
  } catch {
    return undefined;
  }
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The stored list's object entries, or `fallback` when the key is missing or not a list. */
export function readStoredObjectList<T extends object>(key: string, fallback: T[] = []): T[] {
  const value = readJson(key);
  return Array.isArray(value) ? (value.filter(isPlainObject) as T[]) : fallback;
}

/** The stored object, or null when the key is missing or holds anything but an object. */
export function readStoredObject<T extends object>(key: string): Partial<T> | null {
  const value = readJson(key);
  return isPlainObject(value) ? (value as Partial<T>) : null;
}
