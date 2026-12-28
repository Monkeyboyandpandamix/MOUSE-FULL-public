// Shared description of the operations record types (customers, aircraft,
// pilots, batteries, maintenance) for both storage back ends, so FileStorage
// and DbStorage store, sort and unlink them the same way.
import {
  insertOpsAircraftSchema,
  insertOpsBatterySchema,
  insertOpsCustomerSchema,
  insertOpsMaintenanceRecordSchema,
  insertOpsPilotSchema,
  type InsertOpsAircraft,
  type InsertOpsBattery,
  type InsertOpsCustomer,
  type InsertOpsMaintenanceRecord,
  type InsertOpsPilot,
  type OpsAircraft,
  type OpsBattery,
  type OpsCustomer,
  type OpsMaintenanceRecord,
  type OpsPilot,
} from "@shared/schema";

export interface OpsRecordTypes {
  customers: OpsCustomer;
  aircraft: OpsAircraft;
  pilots: OpsPilot;
  batteries: OpsBattery;
  maintenance: OpsMaintenanceRecord;
}
export interface OpsInsertTypes {
  customers: InsertOpsCustomer;
  aircraft: InsertOpsAircraft;
  pilots: InsertOpsPilot;
  batteries: InsertOpsBattery;
  maintenance: InsertOpsMaintenanceRecord;
}
export type OpsKind = keyof OpsRecordTypes;

const INSERT_SCHEMAS = {
  customers: insertOpsCustomerSchema,
  aircraft: insertOpsAircraftSchema,
  pilots: insertOpsPilotSchema,
  batteries: insertOpsBatterySchema,
  maintenance: insertOpsMaintenanceRecordSchema,
} as const;

/** Where each kind is stored: JSON file name (FileStorage) and table (DbStorage, migration 010/011). */
export const OPS_STORES: Record<OpsKind, { file: string; table: string }> = {
  customers: { file: "ops_customers.json", table: "ops_customers" },
  aircraft: { file: "ops_aircraft.json", table: "ops_aircraft" },
  pilots: { file: "ops_pilots.json", table: "ops_pilots" },
  batteries: { file: "ops_batteries.json", table: "ops_batteries" },
  maintenance: { file: "ops_maintenance.json", table: "ops_maintenance" },
};

export const OPS_KINDS = Object.keys(OPS_STORES) as OpsKind[];

export function isOpsKind(value: string): value is OpsKind {
  return Object.prototype.hasOwnProperty.call(OPS_STORES, value);
}

/** The editable fields of a kind; also its SQL column names besides id/createdAt/updatedAt. */
export function opsFieldNames(kind: OpsKind): string[] {
  return Object.keys(INSERT_SCHEMAS[kind].shape);
}

/** Names A-Z (labels for batteries); maintenance by due date, then last update. */
export function sortOpsRecords<K extends OpsKind>(kind: K, records: OpsRecordTypes[K][]): OpsRecordTypes[K][] {
  const key = (record: OpsRecordTypes[OpsKind]): string => {
    if (kind === "maintenance") {
      const item = record as OpsMaintenanceRecord;
      return item.dueDate || item.updatedAt;
    }
    if (kind === "batteries") return (record as OpsBattery).label;
    return (record as OpsCustomer | OpsAircraft | OpsPilot).name;
  };
  return [...records].sort((a, b) => key(a).localeCompare(key(b)));
}

export function newOpsRecord<K extends OpsKind>(id: string, data: OpsInsertTypes[K], now = new Date().toISOString()): OpsRecordTypes[K] {
  return { ...data, id, createdAt: now, updatedAt: now } as OpsRecordTypes[K];
}

/** Applies an update; id and timestamps cannot be changed through it. */
export function applyOpsUpdate<K extends OpsKind>(
  kind: K,
  existing: OpsRecordTypes[K],
  changes: Partial<OpsInsertTypes[K]>,
): OpsRecordTypes[K] {
  const allowed = new Set(opsFieldNames(kind));
  const filtered = Object.fromEntries(Object.entries(changes).filter(([field]) => allowed.has(field)));
  return { ...existing, ...filtered, updatedAt: new Date().toISOString() };
}
