// Child process for fileStorageMultiprocess.test.ts. Runs with DATA_DIR set.
//   append <name> <count> <goFile>  print "ready", wait for goFile, then add <count> messages one by one
//   hold                            enter a FileStorage mutation, print "holding", never return
//   register                        register as a server process, print the startup warning (or null), stay alive
import { existsSync } from "node:fs";

delete process.env.USE_DB;
const [mode, name, count, goFile] = process.argv.slice(2);

if (mode === "append") {
  const { FileStorage } = await import("../../../server/storage");
  const store = new FileStorage();
  process.stdout.write("ready\n");
  while (!existsSync(goFile)) await new Promise((r) => setTimeout(r, 2));
  const base = { senderId: name, senderName: name, senderRole: "operator", recipientId: null, recipientName: null, recipients: null };
  for (let i = 0; i < Number(count); i++) {
    await store.createMessage({ ...base, content: `${name}-${i}` } as any);
  }
  process.stdout.write("done\n");
  process.exit(0);
} else if (mode === "hold") {
  const { FileStorage, runFileMutation } = await import("../../../server/storage");
  const store = new FileStorage();
  await store.createMessage({ senderId: "holder", senderName: "holder", senderRole: "operator", recipientId: null, recipientName: null, recipients: null, content: "held" } as any);
  void runFileMutation(async () => {
    process.stdout.write("holding\n");
    await new Promise(() => {});
  });
  setInterval(() => {}, 1000);
} else if (mode === "register") {
  const { registerDataDirProcess } = await import("../../../server/storage/dataDirLock");
  const warning = registerDataDirProcess(process.env.DATA_DIR!, "file", () => {});
  process.stdout.write(JSON.stringify({ warning }) + "\n");
  setInterval(() => {}, 1000);
} else {
  throw new Error(`unknown mode ${mode}`);
}
