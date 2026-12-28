CREATE TABLE IF NOT EXISTS ops_pilots (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT,
  phone TEXT,
  certificationType TEXT NOT NULL DEFAULT 'Part 107',
  certificationId TEXT,
  certificationExpiresAt TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  notes TEXT,
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ops_pilots_name ON ops_pilots(name);
CREATE INDEX IF NOT EXISTS idx_ops_pilots_status ON ops_pilots(status);
