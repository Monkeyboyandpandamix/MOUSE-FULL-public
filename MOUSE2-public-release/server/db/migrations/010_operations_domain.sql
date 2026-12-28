CREATE TABLE IF NOT EXISTS ops_customers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT,
  phone TEXT,
  company TEXT,
  address TEXT,
  status TEXT NOT NULL DEFAULT 'lead',
  notes TEXT,
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ops_aircraft (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  manufacturer TEXT NOT NULL,
  model TEXT NOT NULL,
  serialNumber TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  flightHours REAL NOT NULL DEFAULT 0,
  lastInspectionAt TEXT,
  notes TEXT,
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ops_batteries (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  aircraftId TEXT,
  serialNumber TEXT,
  cycleCount INTEGER NOT NULL DEFAULT 0,
  healthPercent REAL NOT NULL DEFAULT 100,
  status TEXT NOT NULL DEFAULT 'ready',
  notes TEXT,
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL,
  FOREIGN KEY (aircraftId) REFERENCES ops_aircraft(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS ops_maintenance (
  id TEXT PRIMARY KEY,
  entityType TEXT NOT NULL,
  entityId TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'scheduled',
  priority TEXT NOT NULL DEFAULT 'medium',
  dueDate TEXT,
  completedAt TEXT,
  cost REAL,
  notes TEXT,
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ops_customers_status ON ops_customers(status);
CREATE INDEX IF NOT EXISTS idx_ops_aircraft_status ON ops_aircraft(status);
CREATE INDEX IF NOT EXISTS idx_ops_batteries_status ON ops_batteries(status);
CREATE INDEX IF NOT EXISTS idx_ops_maintenance_status_due ON ops_maintenance(status, dueDate);
