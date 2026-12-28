// Operations records: customers, fleet aircraft, pilots, batteries and
// maintenance, plus the optional AI operations brief. These are business
// records only; nothing here is sent to a vehicle.
//
// Each record type has a full schema (as stored) and an insert schema (what a
// client may send: no id or timestamps). Updates accept any subset of the
// insert fields; see server/routes/operations.ts.
import { z } from "zod";

const shortText = z.string().trim().max(200);
const optionalText = (max: number) => z.string().trim().max(max).nullable().optional();
const optionalEmail = z.string().trim().email().max(254).nullable().optional();
/** ISO date or date-time as typed in a date input; not interpreted by the server. */
const optionalDate = z.string().trim().max(40).nullable().optional();
const timestamps = { id: z.string(), createdAt: z.string(), updatedAt: z.string() };

export const opsCustomerSchema = z.object({
  ...timestamps,
  name: shortText.min(1),
  email: optionalEmail,
  phone: optionalText(50),
  company: optionalText(200),
  address: optionalText(500),
  status: z.enum(["lead", "active", "vip", "archived"]).default("lead"),
  notes: optionalText(5000),
});
export const insertOpsCustomerSchema = opsCustomerSchema.omit({ id: true, createdAt: true, updatedAt: true });
export type InsertOpsCustomer = z.infer<typeof insertOpsCustomerSchema>;
export type OpsCustomer = z.infer<typeof opsCustomerSchema>;

export const opsAircraftSchema = z.object({
  ...timestamps,
  name: shortText.min(1),
  manufacturer: shortText.min(1),
  model: shortText.min(1),
  serialNumber: optionalText(100),
  status: z.enum(["active", "maintenance", "retired"]).default("active"),
  flightHours: z.number().min(0).max(1_000_000).default(0),
  lastInspectionAt: optionalDate,
  notes: optionalText(5000),
});
export const insertOpsAircraftSchema = opsAircraftSchema.omit({ id: true, createdAt: true, updatedAt: true });
export type InsertOpsAircraft = z.infer<typeof insertOpsAircraftSchema>;
export type OpsAircraft = z.infer<typeof opsAircraftSchema>;

export const opsPilotSchema = z.object({
  ...timestamps,
  name: shortText.min(1),
  email: optionalEmail,
  phone: optionalText(50),
  certificationType: shortText.min(1).default("Part 107"),
  certificationId: optionalText(100),
  certificationExpiresAt: optionalDate,
  status: z.enum(["active", "currency-watch", "inactive"]).default("active"),
  notes: optionalText(5000),
});
export const insertOpsPilotSchema = opsPilotSchema.omit({ id: true, createdAt: true, updatedAt: true });
export type InsertOpsPilot = z.infer<typeof insertOpsPilotSchema>;
export type OpsPilot = z.infer<typeof opsPilotSchema>;

export const opsBatterySchema = z.object({
  ...timestamps,
  label: shortText.min(1),
  aircraftId: z.string().max(100).nullable().optional(),
  serialNumber: optionalText(100),
  cycleCount: z.number().int().min(0).max(100_000).default(0),
  healthPercent: z.number().min(0).max(100).default(100),
  status: z.enum(["ready", "charging", "service", "retired"]).default("ready"),
  notes: optionalText(5000),
});
export const insertOpsBatterySchema = opsBatterySchema.omit({ id: true, createdAt: true, updatedAt: true });
export type InsertOpsBattery = z.infer<typeof insertOpsBatterySchema>;
export type OpsBattery = z.infer<typeof opsBatterySchema>;

export const opsMaintenanceRecordSchema = z.object({
  ...timestamps,
  entityType: z.enum(["aircraft", "battery"]),
  entityId: z.string().min(1).max(100),
  title: shortText.min(1),
  status: z.enum(["scheduled", "due", "completed"]).default("scheduled"),
  priority: z.enum(["low", "medium", "high"]).default("medium"),
  dueDate: optionalDate,
  completedAt: optionalDate,
  cost: z.number().min(0).nullable().optional(),
  notes: optionalText(5000),
});
export const insertOpsMaintenanceRecordSchema = opsMaintenanceRecordSchema.omit({ id: true, createdAt: true, updatedAt: true });
export type InsertOpsMaintenanceRecord = z.infer<typeof insertOpsMaintenanceRecordSchema>;
export type OpsMaintenanceRecord = z.infer<typeof opsMaintenanceRecordSchema>;

/**
 * A maintenance item counts as due when it is marked due, or when it is not
 * completed and its due date (YYYY-MM-DD or ISO) is today or earlier.
 */
export function isMaintenanceDue(record: Pick<OpsMaintenanceRecord, "status" | "dueDate">, now = new Date()): boolean {
  if (record.status === "completed") return false;
  if (record.status === "due") return true;
  if (!record.dueDate) return false;
  const due = Date.parse(record.dueDate);
  if (!Number.isFinite(due)) return false;
  const endOfToday = new Date(now);
  endOfToday.setHours(23, 59, 59, 999);
  return due <= endOfToday.getTime();
}

export const operationsSummarySchema = z.object({
  customerCount: z.number(),
  activeAircraft: z.number(),
  readyBatteries: z.number(),
  dueMaintenance: z.number(),
  missionCount: z.number(),
  completedFlightSessions: z.number(),
  totalFlightHours: z.number(),
});
export type OperationsSummary = z.infer<typeof operationsSummarySchema>;

export const aiAssistantStatusSchema = z.object({
  status: z.enum(["disabled", "online", "offline", "error"]),
  provider: z.string(),
  enabled: z.boolean(),
  baseUrl: z.string().nullable().optional(),
  configuredModel: z.string().nullable().optional(),
  availableModels: z.array(z.string()).optional(),
  modelAvailable: z.boolean().optional(),
  error: z.string().nullable().optional(),
});
export type AiAssistantStatus = z.infer<typeof aiAssistantStatusSchema>;

export const aiOperationsInsightSchema = z.object({
  narrative: z.string(),
  generatedAt: z.string(),
  source: z.string(),
});
export type AiOperationsInsight = z.infer<typeof aiOperationsInsightSchema>;
