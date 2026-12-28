import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import type { Drone } from "@shared/schema";
import {
  clearStoredSelectedDrone,
  clearStoredSession,
  readStoredSelectedDrone,
  readStoredSession,
  type ClientSession,
  writeStoredSelectedDrone,
  writeStoredSession,
} from "@/lib/clientState";
import { dronesApi, operatorPreferencesApi } from "@/lib/api";
import { queryClient } from "@/lib/queryClient";
import { operatorPreferencesQueryKey } from "@/hooks/useOperatorPreferences";

interface AppStateContextValue {
  session: ClientSession;
  isLoggedIn: boolean;
  selectedDrone: Drone | null;
  setSession: (session: ClientSession) => void;
  clearSession: () => void;
  selectDrone: (drone: Drone | null) => void;
  refreshSelectedDrone: (droneId: string) => Promise<Drone | null>;
}

const AppStateContext = createContext<AppStateContextValue | null>(null);

export function AppStateProvider({ children }: { children: ReactNode }) {
  const [session, setSessionState] = useState<ClientSession>(() => readStoredSession());
  const [selectedDrone, setSelectedDrone] = useState<Drone | null>(() => readStoredSelectedDrone<Drone>());

  const setSession = (nextSession: ClientSession) => {
    setSessionState(nextSession);
    writeStoredSession(nextSession);
  };

  const clearSession = () => {
    setSessionState({ user: null, isLoggedIn: false });
    clearStoredSession();
    setSelectedDrone(null);
    clearStoredSelectedDrone();
    // The next operator in this tab must not see the previous one's cached data.
    queryClient.clear();
  };

  const selectDrone = (drone: Drone | null) => {
    setSelectedDrone(drone);
    const newId = drone ? drone.id : null;
    if (drone) {
      writeStoredSelectedDrone(drone);
    } else {
      clearStoredSelectedDrone();
    }
    if (session.isLoggedIn) {
      operatorPreferencesApi
        .update({ selectedDroneId: newId })
        .then((prefs) => {
          // Push to TanStack cache so every consumer of useOperatorPreferences
          // reflects the new selection without a network round-trip.
          if (prefs) queryClient.setQueryData(operatorPreferencesQueryKey, prefs);
        })
        .catch(() => {});
    }
    // Invalidate so any stale subscribers re-fetch.
    queryClient.invalidateQueries({ queryKey: operatorPreferencesQueryKey });
  };

  const refreshSelectedDrone = async (droneId: string) => {
    const normalizedId = String(droneId || "").trim();
    if (!normalizedId) return null;
    const response = await fetch(`/api/drones/${encodeURIComponent(normalizedId)}`);
    if (!response.ok) {
      if (response.status === 404) {
        selectDrone(null);
        return null;
      }
      throw new Error(`Failed to refresh drone (${response.status})`);
    }
    const drone = (await response.json()) as Drone;
    selectDrone(drone);
    return drone;
  };

  useEffect(() => {
    const handleSessionChange = (event: Event) => {
      const detail = (event as CustomEvent<ClientSession>).detail;
      if (detail && typeof detail === "object") {
        setSessionState({
          user: detail.user ?? null,
          isLoggedIn: detail.isLoggedIn === true,
        });
        // Also covers a session the server ended (lib/sessionExpiry.ts).
        if (detail.isLoggedIn !== true) queryClient.clear();
      }
    };

    const handleDroneChange = (event: Event) => {
      const detail = (event as CustomEvent<Drone | null>).detail;
      setSelectedDrone(detail ?? null);
    };

    window.addEventListener("session-change", handleSessionChange);
    window.addEventListener("drone-selected", handleDroneChange);
    return () => {
      window.removeEventListener("session-change", handleSessionChange);
      window.removeEventListener("drone-selected", handleDroneChange);
    };
  }, []);

  // Fetch backend-owned preferences on mount when logged in.
  // COV7-TARGET: the restored drone is also written to the stored selection, which is
  // where commands (dispatchBackendCommand) take their target from; showing it in React
  // state only let the UI show drone B while commands went to drone A. A selection the
  // operator makes before the preference arrives wins.
  useEffect(() => {
    if (!session.isLoggedIn) return;
    let cancelled = false;
    const storedAtStart = readStoredSelectedDrone<Drone>()?.id ?? null;
    operatorPreferencesApi
      .get()
      .then((prefs) => {
        if (prefs?.selectedDroneId) {
          dronesApi.get(prefs.selectedDroneId).then((drone) => {
            if (!drone || cancelled) return;
            if ((readStoredSelectedDrone<Drone>()?.id ?? null) !== storedAtStart) return;
            writeStoredSelectedDrone(drone as Drone);
            setSelectedDrone(drone as Drone);
          }).catch(() => {});
        }
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [session.isLoggedIn]);

  const value = useMemo<AppStateContextValue>(() => ({
    session,
    isLoggedIn: session.isLoggedIn,
    selectedDrone,
    setSession,
    clearSession,
    selectDrone,
    refreshSelectedDrone,
  }), [selectedDrone, session]);

  return <AppStateContext.Provider value={value}>{children}</AppStateContext.Provider>;
}

export function useAppState(): AppStateContextValue {
  const context = useContext(AppStateContext);
  if (!context) {
    throw new Error("useAppState must be used within AppStateProvider");
  }
  return context;
}
