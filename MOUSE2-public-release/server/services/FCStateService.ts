import { getDb } from "../db/client.js";

export interface AppliedRecord {
  hash: string;
  appliedAt: string | null;
  appliedBy: string | null;
}

export interface FCAppliedState {
  droneId: string;
  missionHash: string | null;
  fenceHash: string | null;
  profileHash: string | null;
  /** Most recent write of any kind. */
  appliedAt: string;
  appliedBy: string | null;
  /** Per kind (FC-STATE-TIME): a fence upload no longer overwrites who applied the mission. */
  mission: AppliedRecord | null;
  fence: AppliedRecord | null;
  profile: AppliedRecord | null;
}

type Kind = "mission" | "fence" | "profile";

const perKind = (row: any, kind: Kind): AppliedRecord | null =>
  row[`${kind}Hash`] == null
    ? null
    : { hash: row[`${kind}Hash`], appliedAt: row[`${kind}AppliedAt`] ?? null, appliedBy: row[`${kind}AppliedBy`] ?? null };

export class FCStateService {
  private get db() {
    return getDb();
  }

  getState(droneId: string): FCAppliedState | undefined {
    const row = this.db.prepare("SELECT * FROM fc_applied_state WHERE droneId = ?").get(droneId) as any;
    if (!row) return undefined;
    return {
      droneId: row.droneId,
      missionHash: row.missionHash,
      fenceHash: row.fenceHash,
      profileHash: row.profileHash,
      appliedAt: row.appliedAt,
      appliedBy: row.appliedBy,
      mission: perKind(row, "mission"),
      fence: perKind(row, "fence"),
      profile: perKind(row, "profile"),
    };
  }

  private record(kind: Kind, droneId: string, hash: string, appliedBy?: string): void {
    const now = new Date().toISOString();
    const by = appliedBy ?? null;
    // Column names come from the fixed Kind union, never from input.
    this.db
      .prepare(
        `INSERT INTO fc_applied_state (droneId, ${kind}Hash, ${kind}AppliedAt, ${kind}AppliedBy, appliedAt, appliedBy)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(droneId) DO UPDATE SET
           ${kind}Hash = excluded.${kind}Hash,
           ${kind}AppliedAt = excluded.${kind}AppliedAt,
           ${kind}AppliedBy = excluded.${kind}AppliedBy,
           appliedAt = excluded.appliedAt,
           appliedBy = excluded.appliedBy`,
      )
      .run(droneId, hash, now, by, now, by);
  }

  recordMissionApplied(droneId: string, missionHash: string, appliedBy?: string): void {
    this.record("mission", droneId, missionHash, appliedBy);
  }

  recordFenceApplied(droneId: string, fenceHash: string, appliedBy?: string): void {
    this.record("fence", droneId, fenceHash, appliedBy);
  }

  recordProfileApplied(droneId: string, profileHash: string, appliedBy?: string): void {
    this.record("profile", droneId, profileHash, appliedBy);
  }
}
