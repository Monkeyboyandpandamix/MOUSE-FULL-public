/**
 * Typed API client for key endpoints. Use for consistent request/response handling.
 * Falls back to fetch for endpoints not yet typed.
 */
import type {
  AiAssistantStatus,
  AiOperationsInsight,
  OpsAircraft,
  OpsPilot,
  OpsBattery,
  OpsCustomer,
  OpsMaintenanceRecord,
  OperationsSummary,
} from "@shared/schema";

async function getSessionToken(): Promise<string | null> {
  if (typeof window === "undefined") return null;
  return localStorage.getItem("mouse_gcs_session_token");
}

/**
 * Authenticated fetch helper used by the typed API clients below. Exported so
 * shared TanStack hooks can reuse the same X-Session-Token / credentials
 * behaviour without duplicating it.
 */
export async function apiFetch<T = unknown>(
  path: string,
  init?: RequestInit
): Promise<T> {
  const token = await getSessionToken();
  const headers: Record<string, string> = {
    ...((init?.headers as Record<string, string>) ?? {}),
  };
  if (token) headers["X-Session-Token"] = token;
  if (init?.body && typeof init.body === "string") {
    headers["Content-Type"] = "application/json";
  }

  const res = await fetch(path, {
    ...init,
    headers: { ...headers, ...init?.headers },
    credentials: "include",
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    // Some routes put the reason on the record they return (e.g. a failed
    // mission run's `run.error`) rather than in a top-level `error`.
    const e = err as { error?: string; run?: { error?: string | null } };
    throw new Error(e?.error || e?.run?.error || `${res.status}: ${res.statusText}`);
  }
  return res.json() as Promise<T>;
}

// Missions (GET /api/missions returns array directly)
export const missionsApi = {
  list: () => apiFetch<unknown[]>("/api/missions"),
  get: (id: string) =>
    apiFetch<unknown>(`/api/missions/${id}`),
  create: (data: unknown) =>
    apiFetch<unknown>("/api/missions", {
      method: "POST",
      body: JSON.stringify(data),
    }),
  update: (id: string, data: unknown) =>
    apiFetch<unknown>(`/api/missions/${id}`, {
      method: "PATCH",
      body: JSON.stringify(data),
    }),
  delete: (id: string) =>
    apiFetch<{ success: boolean }>(`/api/missions/${id}`, { method: "DELETE" }),
  execute: (id: string, options?: { connectionString?: string; droneId?: string; armBeforeStart?: boolean; routePolicy?: unknown }) =>
    apiFetch<{ success: boolean; pending?: boolean; run?: MissionRun }>(`/api/missions/${id}/execute`, {
      method: "POST",
      body: JSON.stringify(options ?? {}),
    }),
  stopRun: (runId: string) =>
    apiFetch<{ success: boolean; run?: MissionRun }>(`/api/missions/runs/${runId}/stop`, {
      method: "POST",
    }),
  getRun: (runId: string) =>
    apiFetch<{ success: boolean; run?: MissionRun }>(`/api/missions/runs/${runId}`),
  /** Mission runs, newest first. `active` keeps only runs still in progress. */
  listRuns: (filter: { active?: boolean; missionId?: string; droneId?: string; connectionString?: string; limit?: number } = {}) => {
    const q = new URLSearchParams();
    if (filter.active) q.set("active", "1");
    if (filter.missionId) q.set("missionId", filter.missionId);
    if (filter.droneId) q.set("droneId", filter.droneId);
    if (filter.connectionString) q.set("connectionString", filter.connectionString);
    if (filter.limit) q.set("limit", String(filter.limit));
    const qs = q.toString();
    return apiFetch<{ success: boolean; runs: MissionRun[] }>(`/api/missions/runs${qs ? `?${qs}` : ""}`);
  },
};

/** A mission run as the server reports it (server/routes/shared.ts MissionRunRecord). */
export interface MissionRun {
  id: string;
  missionId?: string;
  status?: "queued" | "uploading" | "arming" | "starting" | "running" | "completed" | "stopped" | "failed" | string;
  error?: string | null;
  connectionString?: string;
  droneId?: string | null;
  waypointCount?: number | null;
  currentWaypointIndex?: number | null;
  progressUpdatedAt?: string | null;
}

// Waypoints (GET /api/missions/:id/waypoints returns array directly)
export const waypointsApi = {
  list: (missionId: string) =>
    apiFetch<unknown[]>(`/api/missions/${missionId}/waypoints`),
  create: (data: unknown) =>
    apiFetch<unknown>("/api/waypoints", {
      method: "POST",
      body: JSON.stringify(data),
    }),
  update: (id: string, data: unknown) =>
    apiFetch<unknown>(`/api/waypoints/${id}`, {
      method: "PATCH",
      body: JSON.stringify(data),
    }),
  delete: (id: string) =>
    apiFetch<{ success: boolean }>(`/api/waypoints/${id}`, { method: "DELETE" }),
};

// Operator preferences (backend-owned selected drone)
export const operatorPreferencesApi = {
  get: () =>
    apiFetch<{ selectedDroneId: string | null; cameraSettings?: Record<string, unknown> | null }>(
      "/api/operator/preferences"
    ),
  update: (data: { selectedDroneId?: string | null }) =>
    apiFetch<{ selectedDroneId: string | null; cameraSettings?: Record<string, unknown> | null }>(
      "/api/operator/preferences",
      { method: "PATCH", body: JSON.stringify(data) }
    ),
};

// Drones (GET /api/drones returns array directly)
export const dronesApi = {
  list: () => apiFetch<unknown[]>("/api/drones"),
  get: (id: string) =>
    apiFetch<unknown>(`/api/drones/${id}`),
  create: (data: unknown) =>
    apiFetch<unknown>("/api/drones", {
      method: "POST",
      body: JSON.stringify(data),
    }),
  update: (id: string, data: unknown) =>
    apiFetch<unknown>(`/api/drones/${id}`, {
      method: "PATCH",
      body: JSON.stringify(data),
    }),
  delete: (id: string) =>
    apiFetch<{ success: boolean }>(`/api/drones/${id}`, { method: "DELETE" }),
};

/** Operations records: one CRUD client per kind, matching server/routes/operations.ts. */
type OpsInput<T> = Omit<T, "id" | "createdAt" | "updatedAt">;
function opsRecordsApi<T extends { id: string }>(path: string) {
  const base = `/api/ops/${path}`;
  return {
    list: () => apiFetch<T[]>(base),
    create: (data: OpsInput<T>) => apiFetch<T>(base, { method: "POST", body: JSON.stringify(data) }),
    update: (id: string, data: Partial<OpsInput<T>>) =>
      apiFetch<T>(`${base}/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(data) }),
    remove: (id: string) => apiFetch<{ success: boolean }>(`${base}/${encodeURIComponent(id)}`, { method: "DELETE" }),
  };
}

export const operationsApi = {
  getSummary: () => apiFetch<OperationsSummary>("/api/ops/summary"),
  customers: opsRecordsApi<OpsCustomer>("customers"),
  aircraft: opsRecordsApi<OpsAircraft>("aircraft"),
  pilots: opsRecordsApi<OpsPilot>("pilots"),
  batteries: opsRecordsApi<OpsBattery>("batteries"),
  maintenance: opsRecordsApi<OpsMaintenanceRecord>("maintenance"),
};

export const aiApi = {
  getStatus: () => apiFetch<AiAssistantStatus>("/api/ai/status"),
  generateOperationsBrief: () => apiFetch<AiOperationsInsight & { context?: Record<string, unknown> }>("/api/ai/operations-brief", {
    method: "POST",
  }),
};

export const settingsApi = {
  listByCategory: (category: string) => apiFetch<Array<{ id: string; key: string; value: unknown; category: string; updatedAt: string }>>(`/api/settings/${encodeURIComponent(category)}`),
  upsert: (data: { key: string; value: unknown; category: string }) =>
    apiFetch<{ id: string; key: string; value: unknown; category: string; updatedAt: string }>("/api/settings", {
      method: "POST",
      body: JSON.stringify(data),
    }),
};

// Commands
export const commandsApi = {
  dispatch: (data: {
    commandType: string;
    payload?: Record<string, unknown>;
    timeoutMs?: number;
    requireConnection?: boolean;
  }) =>
    apiFetch<{ success: boolean; command?: unknown }>("/api/commands/dispatch", {
      method: "POST",
      body: JSON.stringify(data),
    }),
  getLease: (connectionString: string) =>
    apiFetch<{
      lease: { heldBy: string; acquiredAt: number; expiresInMs: number } | null;
      currentUserId: string;
      hasLease: boolean;
    }>(`/api/commands/lease?connectionString=${encodeURIComponent(connectionString)}`),
};

// Flight sessions
export const flightSessionsApi = {
  list: () => apiFetch<unknown[]>("/api/flight-sessions"),
  getActive: (droneId: string) =>
    apiFetch<{ session?: { id: string; startTime: string } }>(
      `/api/flight-sessions/active?droneId=${encodeURIComponent(droneId)}`
    ),
  getLogs: (sessionId: string) =>
    apiFetch<unknown[]>(`/api/flight-sessions/${sessionId}/logs`),
  start: (droneId: string) =>
    apiFetch<{ success: boolean; session?: { id: string } }>(
      "/api/flight-sessions/start",
      { method: "POST", body: JSON.stringify({ droneId }) }
    ),
  end: (data: {
    sessionId: string | null;
    droneId: string;
    maxAltitude?: number;
    totalDistance?: number;
    totalFlightTime?: number;
  }) =>
    apiFetch<{ success: boolean }>("/api/flight-sessions/end", {
      method: "POST",
      body: JSON.stringify(data),
    }),
  update: (id: string, updates: Record<string, unknown>) =>
    apiFetch<unknown>(`/api/flight-sessions/${id}`, {
      method: "PATCH",
      body: JSON.stringify(updates),
    }),
  delete: (id: string) =>
    apiFetch<{ success: boolean }>(`/api/flight-sessions/${id}`, { method: "DELETE" }),
};

// Generic fetch for untyped endpoints — already exported above
