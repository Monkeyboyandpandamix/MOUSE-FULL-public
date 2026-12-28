import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

// A Radix <Tabs> with no <TabsContent> is a tab list that controls nothing:
// the selected tab's aria-controls points at a missing element (axe:
// aria-valid-attr-value) and screen readers announce tabs with no panel.
// Use a group of aria-pressed buttons for a plain choice instead.
function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith(".tsx") && !p.endsWith(".test.tsx") && !p.includes(`${path.sep}ui${path.sep}`)) out.push(p);
  }
  return out;
}

test("every Tabs block in the client has at least one TabsContent", () => {
  const offenders: string[] = [];
  for (const file of walk(path.resolve("client/src"))) {
    const src = readFileSync(file, "utf8");
    const blocks = src.match(/<Tabs\b[\s\S]*?<\/Tabs>/g) ?? [];
    blocks.forEach((block, i) => {
      if (!/<TabsContent\b/.test(block)) offenders.push(`${path.relative(process.cwd(), file)} (Tabs block ${i + 1})`);
    });
  }
  assert.deepEqual(offenders, []);
});
