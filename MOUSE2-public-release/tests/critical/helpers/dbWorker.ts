// Child process for dbStorageRace.test.ts. Runs with DATA_DIR set (a SQLite
// database the parent already created and migrated).
//   update <missionId> <field> <count> <goFile>
//     print "ready", wait for goFile, then <count> times: check that the field
//     still holds the value this process last wrote (another writer must not
//     have put an old value back), then write the next value. Prints
//     {"lost": n} where n counts reverted values, and exits.
import { existsSync } from "node:fs";

const [mode, missionId, field, count, goFile] = process.argv.slice(2);
if (mode !== "update" || (field !== "name" && field !== "description")) throw new Error(`bad args ${process.argv.slice(2).join(" ")}`);

const { DbStorage } = await import("../../../server/storage/dbStorage");
const store = new DbStorage();
process.stdout.write("ready\n");
while (!existsSync(goFile)) await new Promise((r) => setTimeout(r, 2));

let lost = 0;
let last: string | null = null;
for (let i = 0; i < Number(count); i++) {
  const now = await store.getMission(missionId);
  if (last !== null && (now as any)?.[field] !== last) lost++;
  last = `${field}-${process.pid}-${i}`;
  await store.updateMission(missionId, { [field]: last } as any);
}
const final = await store.getMission(missionId);
if ((final as any)?.[field] !== last) lost++;
process.stdout.write(JSON.stringify({ lost, last }) + "\n");
process.exit(0);
