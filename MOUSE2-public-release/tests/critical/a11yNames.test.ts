/**
 * WCAG 4.1.2 (name, role, value) regression guard, by static scan of the client.
 *
 * - Icon-only buttons need aria-label / aria-labelledby / title,
 *   visible text or sr-only text.
 * - Switch, Checkbox and Slider need aria-label / aria-labelledby, an id that a
 *   <Label htmlFor> in the same file points at, or a wrapping <label>.
 *
 * components/ui/* (shadcn primitives) pass their children through, so they are
 * checked where they are used, not defined.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve("client/src");

function tsxFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) return p.includes(`${path.sep}ui`) && p.endsWith(`${path.sep}ui`) ? [] : tsxFiles(p);
    // Test fixtures (*.test.tsx) are not shipped UI; some break these rules on purpose.
    return p.endsWith(".tsx") && !p.endsWith(".test.tsx") ? [p] : [];
  });
}

const OPEN_TAG = (tag: string) => new RegExp(`<(${tag})\\b((?:[^>{]|\\{[^}]*\\})*?)(/?)>`, "gs");
const lineOf = (s: string, i: number) => s.slice(0, i).split("\n").length;

function elementBody(s: string, from: number, tag: string): string {
  const re = new RegExp(`<(/?)${tag}\\b(?:[^>{]|\\{[^}]*\\})*?(/?)>`, "gs");
  re.lastIndex = from;
  let depth = 1;
  for (let m = re.exec(s); m; m = re.exec(s)) {
    if (m[1]) depth--;
    else if (!m[2]) depth++;
    if (depth === 0) return s.slice(from, m.index);
  }
  return "";
}

function iconButtonsWithoutName(file: string, s: string): string[] {
  const out: string[] = [];
  for (const m of s.matchAll(OPEN_TAG("Button|button"))) {
    const attrs = m[2];
    if (/aria-label|aria-labelledby|\btitle=/.test(attrs)) continue;
    const body = m[3] ? "" : elementBody(s, m.index! + m[0].length, m[1]);
    const text = body
      .replace(/\{\/\*[\s\S]*?\*\/\}/g, "")
      // {cond ? <IconA /> : <IconB />} is still just an icon
      .replace(/\{([^{}]*<[A-Z][^{}]*)\}/g, (_m, expr: string) => {
        const shown = expr.replace(/<[^>]*>/g, "");
        return /\w/.test(shown.slice(shown.indexOf("?") + 1)) ? "X" : "";
      })
      .replace(/<[^>]*>/g, "")
      .replace(/\{[^}]*\}/g, "X")
      .trim();
    if (body.includes("sr-only") || text) continue;
    out.push(`${path.relative(ROOT, file)}:${lineOf(s, m.index!)} icon button`);
  }
  return out;
}

function controlsWithoutName(file: string, s: string, tags = "Switch|Checkbox|Slider"): string[] {
  // wouter's <Switch> is a router, not a toggle.
  if (/import\s*\{[^}]*\bSwitch\b[^}]*\}\s*from\s*["']wouter["']/.test(s)) s = s.replace(/<\/?Switch\b[^>]*>/g, "");
  const out: string[] = [];
  for (const m of s.matchAll(OPEN_TAG(tags))) {
    const attrs = m[2];
    // Hidden inputs are not exposed; file pickers here are hidden and opened by a named button.
    if (/\btype=["'](hidden|file)["']/.test(attrs)) continue;
    if (/aria-label|aria-labelledby/.test(attrs)) continue;
    const id = attrs.match(/\bid=["']([^"']+)["']/);
    if (id && s.includes(`htmlFor="${id[1]}"`)) continue;
    const exprId = attrs.match(/\bid=(\{[^}]+\})/);
    if (exprId && s.includes(`htmlFor=${exprId[1]}`)) continue;
    const before = s.slice(Math.max(0, m.index! - 900), m.index!);
    const opens = [...before.matchAll(/<(label|Label)\b[^>]*>/g)];
    const closes = [...before.matchAll(/<\/(label|Label)>/g)];
    if (opens.length && (!closes.length || opens[opens.length - 1].index! > closes[closes.length - 1].index!)) continue;
    out.push(`${path.relative(ROOT, file)}:${lineOf(s, m.index!)} ${m[1]}${id ? ` (id="${id[1]}" has no matching htmlFor)` : ""}`);
  }
  return out;
}

test("a11y: every icon-only button has an accessible name (any size)", () => {
  const missing = tsxFiles(ROOT).flatMap((f) => iconButtonsWithoutName(f, readFileSync(f, "utf8")));
  assert.deepEqual(missing, []);
});

function markersWithoutTitle(file: string, s: string): string[] {
  const out: string[] = [];
  for (const m of s.matchAll(OPEN_TAG("Marker"))) {
    if (!/\b(title|alt)=/.test(m[2])) out.push(`${path.relative(ROOT, file)}:${lineOf(s, m.index!)} map marker`);
  }
  return out;
}

test("a11y: every map marker has a title (Leaflet renders it as a focusable button)", () => {
  const missing = tsxFiles(ROOT).flatMap((f) => markersWithoutTitle(f, readFileSync(f, "utf8")));
  assert.deepEqual(missing, []);
});

test("a11y: every switch, checkbox and slider has an accessible name", () => {
  const missing = tsxFiles(ROOT).flatMap((f) => controlsWithoutName(f, readFileSync(f, "utf8")));
  assert.deepEqual(missing, []);
});

// animate-pulse fades the whole element, text included: a badge's text then
// spends part of every cycle below 4.5:1 (axe, light theme: 3.44:1 on GPS LOST).
// Pulse a decorative dot inside the badge instead.
test("a11y: no text badge pulses its own opacity", () => {
  const offenders = tsxFiles(ROOT)
    .filter((f) => !f.includes(`${path.sep}ui${path.sep}`))
    .flatMap((f) => {
      const s = readFileSync(f, "utf8");
      return [...s.matchAll(OPEN_TAG("Badge"))]
        .filter((m) => /animate-pulse/.test(m[2]))
        .map((m) => `${path.relative(ROOT, f)}:${lineOf(s, m.index!)}`);
    });
  assert.deepEqual(offenders, []);
});

// axe (aria-progressbar-name) found 8 unnamed progress bars in the browser sweep.
test("a11y: every progress bar has an accessible name", () => {
  const missing = tsxFiles(ROOT)
    .filter((f) => !f.includes(`${path.sep}ui${path.sep}`))
    .flatMap((f) => controlsWithoutName(f, readFileSync(f, "utf8"), "Progress"));
  assert.deepEqual(missing, []);
});

const TEXT_INPUTS = "Input|input|Textarea|textarea|SelectTrigger";

test("a11y: every text input, textarea and select has an accessible name (a placeholder is not one)", () => {
  const missing = tsxFiles(ROOT).flatMap((f) => controlsWithoutName(f, readFileSync(f, "utf8"), TEXT_INPUTS));
  assert.deepEqual(missing, []);
});

test("a11y scan: catches what it is meant to catch", () => {
  assert.equal(iconButtonsWithoutName("x.tsx", `<Button size="icon" onClick={go}><Trash2 className="h-4" /></Button>`).length, 1);
  assert.equal(iconButtonsWithoutName("x.tsx", `<Button size="icon" aria-label="Delete"><Trash2 /></Button>`).length, 0);
  assert.equal(iconButtonsWithoutName("x.tsx", `<button onClick={x} className="ml-2"><X className="h-3" /></button>`).length, 1);
  assert.equal(iconButtonsWithoutName("x.tsx", `<Button size="sm"><Plus /> Add</Button>`).length, 0);
  assert.equal(iconButtonsWithoutName("x.tsx", `<button onClick={t}>{open ? <ChevronUp className="h-3" /> : <ChevronDown className="h-3" />}</button>`).length, 1);
  assert.equal(iconButtonsWithoutName("x.tsx", `<Button>{busy ? (<><Loader2 className="mr-2" />Saving...</>) : "Save"}</Button>`).length, 0);
  assert.equal(markersWithoutTitle("x.tsx", `<Marker position={p} icon={I} />`).length, 1);
  assert.equal(markersWithoutTitle("x.tsx", `<Marker title="Home" position={p} />`).length, 0);
  assert.equal(iconButtonsWithoutName("x.tsx", `<Button size="icon"><X /><span className="sr-only">Close</span></Button>`).length, 0);
  assert.equal(controlsWithoutName("x.tsx", `<Label>Wind</Label><Switch checked={a} />`).length, 1);
  assert.equal(controlsWithoutName("x.tsx", `<Label htmlFor="w">Wind</Label><Switch id="w" checked={a} />`).length, 0);
  assert.equal(controlsWithoutName("x.tsx", `<Switch id="w" checked={a} />`).length, 1, "an id nobody labels");
  assert.equal(controlsWithoutName("x.tsx", "<Checkbox id={`r-${p.id}`} /><label htmlFor={`r-${p.id}`}>P</label>").length, 0);
  assert.equal(controlsWithoutName("x.tsx", `<label className="row"><Checkbox checked={a} /> Wind</label>`).length, 0);
  assert.equal(controlsWithoutName("x.tsx", `<Input placeholder="Username" value={u} />`, TEXT_INPUTS).length, 1, "placeholder only");
  assert.equal(controlsWithoutName("x.tsx", `<Input aria-label="Username" value={u} />`, TEXT_INPUTS).length, 0);
  assert.equal(controlsWithoutName("x.tsx", `<SelectTrigger><SelectValue /></SelectTrigger>`, TEXT_INPUTS).length, 1);
  assert.equal(controlsWithoutName("x.tsx", `<input type="file" className="hidden" />`, TEXT_INPUTS).length, 0);
});

// --- Keyboard operation (WCAG 2.1.1) and nested interactive controls ---

function nestedInRoleButton(file: string, s: string): string[] {
  const out: string[] = [];
  for (const m of s.matchAll(/<(\w+)\b(?:[^>{]|\{(?:[^{}]|\{[^{}]*\})*\})*?\brole="button"(?:[^>{]|\{(?:[^{}]|\{[^{}]*\})*\})*?>/gs)) {
    const body = elementBody(s, m.index! + m[0].length, m[1]);
    const inner = body.match(/<(Button|button|Input|input|Textarea|textarea|Switch|Checkbox|SelectTrigger|Slider|a)\b/);
    if (inner) out.push(`${path.relative(ROOT, file)}:${lineOf(s, m.index!)} role="button" contains <${inner[1]}>`);
  }
  return out;
}

function mapsWithoutKeyboardAccess(file: string, s: string): string[] {
  const out: string[] = [];
  for (const m of s.matchAll(/<MapContainer\b/g)) {
    if (!/<MapKeyboardAccess\b/.test(elementBody(s, m.index! + 1, "MapContainer"))) {
      out.push(`${path.relative(ROOT, file)}:${lineOf(s, m.index!)} map without MapKeyboardAccess`);
    }
  }
  return out;
}

function dragHandlesWithoutKeys(file: string, s: string): string[] {
  const out: string[] = [];
  for (const m of s.matchAll(OPEN_TAG("button|Button"))) {
    if (/onMouseDown=\{\w*[Dd]rag\w*\}/.test(m[2]) && !/onKeyDown=/.test(m[2])) {
      out.push(`${path.relative(ROOT, file)}:${lineOf(s, m.index!)} drag handle without arrow keys`);
    }
  }
  return out;
}

test("a11y: no control is nested inside a role=\"button\" element", () => {
  assert.deepEqual(tsxFiles(ROOT).flatMap((f) => nestedInRoleButton(f, readFileSync(f, "utf8"))), []);
});

test("a11y: every Leaflet map is named and keyboard operable (MapKeyboardAccess)", () => {
  assert.deepEqual(tsxFiles(ROOT).flatMap((f) => mapsWithoutKeyboardAccess(f, readFileSync(f, "utf8"))), []);
});

test("a11y: every drag handle also moves with the arrow keys", () => {
  assert.deepEqual(tsxFiles(ROOT).flatMap((f) => dragHandlesWithoutKeys(f, readFileSync(f, "utf8"))), []);
});

test("a11y keyboard scans: catch what they are meant to catch", () => {
  assert.equal(nestedInRoleButton("x.tsx", `<Card role="button" onClick={s}><span>A</span><Button>Run</Button></Card>`).length, 1);
  assert.equal(nestedInRoleButton("x.tsx", `<Card onClick={s}><button type="button">A</button></Card>`).length, 0);
  assert.equal(mapsWithoutKeyboardAccess("x.tsx", `<MapContainer center={c}><TileLayer url={u} /></MapContainer>`).length, 1);
  assert.equal(mapsWithoutKeyboardAccess("x.tsx", `<MapContainer center={c}><TileLayer url={u} /><MapKeyboardAccess label="Map" /></MapContainer>`).length, 0);
  assert.equal(dragHandlesWithoutKeys("x.tsx", `<button onMouseDown={handleDragStart}><Grip /></button>`).length, 1);
  assert.equal(dragHandlesWithoutKeys("x.tsx", `<button onMouseDown={handleDragStart} onKeyDown={k}><Grip /></button>`).length, 0);
});

test("arrowKeyMove: arrow steps, Shift for bigger steps, Home resets, other keys ignored", async () => {
  const { arrowKeyMove } = await import("../../client/src/lib/a11y.ts");
  const key = (k: string, shiftKey = false) => ({ key: k, shiftKey }) as any;
  assert.deepEqual(arrowKeyMove(key("ArrowLeft")), { dx: -10, dy: 0 });
  assert.deepEqual(arrowKeyMove(key("ArrowDown", true)), { dx: 0, dy: 50 });
  assert.equal(arrowKeyMove(key("Home")), "reset");
  assert.equal(arrowKeyMove(key("Enter")), null);
});
