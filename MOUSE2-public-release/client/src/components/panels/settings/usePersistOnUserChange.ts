import { useCallback, useEffect, useRef } from "react";

/**
 * Persists a settings value only after the operator changes it.
 *
 * Call the returned `markEdited()` in the change handler, right before the
 * state update; `persist` then runs with the new value once it is rendered.
 * Mounting, and loading saved values into state, never persist: Settings used
 * to write (and broadcast to every GCS) its hard-coded defaults on every mount,
 * which turned the gamepad off and reset the GPS-denied config everywhere.
 */
export function usePersistOnUserChange<T>(value: T, persist: (value: T) => void): () => void {
  const pending = useRef(false);
  const persistRef = useRef(persist);
  persistRef.current = persist;

  useEffect(() => {
    if (!pending.current) return;
    pending.current = false;
    persistRef.current(value);
  }, [value]);

  return useCallback(() => {
    pending.current = true;
  }, []);
}
