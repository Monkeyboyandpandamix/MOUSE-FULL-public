/**
 * Keyboard focus regression guards (WCAG 2.4.3 Focus Order, 2.4.7 Focus
 * Visible, 2.1.2 No Keyboard Trap, 2.4.11 Focus Not Obscured), by static scan
 * of the client. Behaviour that needs a DOM (dialogs trapping and returning
 * focus, popovers letting Tab out) is tested in
 * client/src/components/ui/{dialogFocus,popoverFocus}.test.tsx.
 *
 * Rules:
 * 1. No positive tabIndex / tabindex: it pulls an element ahead of the page's
 *    visual order (2.4.3).
 * 2. Only components/ui may import the Radix dialog, alert-dialog or popover
 *    packages: the wrappers there return focus to the opener on close and let
 *    Tab leave a popover. Importing Radix directly would skip that.
 * 3. A control hidden until hover (opacity-0 + group-hover:opacity-100) must
 *    also show on keyboard focus (focus-visible:/focus-within:/group-focus-within:),
 *    or Tab lands on an invisible button (2.4.7).
 * 4. outline-none needs a replacement indicator (a focus/state ring, outline,
 *    border or background) in the same class string (2.4.7). The allowlist is
 *    containers that never take Tab focus, or primitives the app does not use.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve("client/src");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) return sourceFiles(p);
    return /\.(tsx|ts)$/.test(p) && !/\.test\.tsx?$/.test(p) && !p.includes(`${path.sep}test${path.sep}`) ? [p] : [];
  });
}

const files = sourceFiles(ROOT).map((p) => ({ rel: path.relative(ROOT, p), src: readFileSync(p, "utf8") }));
const lineOf = (s: string, i: number) => s.slice(0, i).split("\n").length;

test("no positive tabIndex in the client (WCAG 2.4.3)", () => {
  const bad: string[] = [];
  const re = /\btab[Ii]ndex\s*=\s*(?:\{\s*(\d+)\s*\}|["'](\d+)["'])/g;
  for (const { rel, src } of files) {
    for (const m of src.matchAll(re)) {
      const n = Number(m[1] ?? m[2]);
      if (n > 0) bad.push(`${rel}:${lineOf(src, m.index!)} tabIndex=${n}`);
    }
  }
  assert.deepEqual(bad, [], `positive tabIndex reorders focus:\n${bad.join("\n")}`);
});

test("modals and popovers come from the focus-managing wrappers in components/ui", () => {
  const bad: string[] = [];
  const re = /from\s+["']@radix-ui\/react-(dialog|alert-dialog|popover)["']/g;
  for (const { rel, src } of files) {
    if (rel.startsWith(`components${path.sep}ui${path.sep}`)) continue;
    for (const m of src.matchAll(re)) bad.push(`${rel}:${lineOf(src, m.index!)} imports @radix-ui/react-${m[1]}`);
  }
  assert.deepEqual(bad, [], `use @/components/ui/{dialog,alert-dialog,sheet,popover} instead:\n${bad.join("\n")}`);
});

test("the modal and popover wrappers keep their focus handling", () => {
  const need: Record<string, RegExp> = {
    [`components${path.sep}ui${path.sep}dialog.tsx`]: /\{\.\.\.restoreFocus\}/,
    [`components${path.sep}ui${path.sep}alert-dialog.tsx`]: /\{\.\.\.restoreFocus\}/,
    [`components${path.sep}ui${path.sep}sheet.tsx`]: /\{\.\.\.restoreFocus\}/,
    [`components${path.sep}ui${path.sep}popover.tsx`]: /\{\.\.\.tabOut\}/,
  };
  for (const [rel, re] of Object.entries(need)) {
    const f = files.find((x) => x.rel === rel);
    assert.ok(f, `${rel} missing`);
    // The spread must come after {...props}, or a caller's handler would replace it.
    const spread = f!.src.search(re);
    assert.ok(spread > 0, `${rel} no longer spreads its focus handlers`);
    assert.ok(f!.src.lastIndexOf("{...props}", spread) > 0, `${rel}: focus handlers must be spread after {...props}`);
  }
});

const CLASS_STRING = /(["'`])((?:(?!\1)[^\\]|\\.)*?)\1/gs;

test("controls hidden until hover also show on keyboard focus (WCAG 2.4.7)", () => {
  const bad: string[] = [];
  for (const { rel, src } of files) {
    for (const m of src.matchAll(CLASS_STRING)) {
      const cls = m[2];
      if (!/(^|\s)opacity-0(\s|$)/.test(cls) || !/group-hover:opacity-100/.test(cls)) continue;
      if (/(focus-visible|focus-within|group-focus-within|focus):opacity-100/.test(cls)) continue;
      // Not focusable: a caption or overlay label, not a control.
      const tagStart = src.lastIndexOf("<", m.index!);
      const tag = src.slice(tagStart, m.index!);
      if (/^<(div|span|p)\b/.test(tag) && !/onClick|tabIndex|role=/.test(tag)) continue;
      bad.push(`${rel}:${lineOf(src, m.index!)} "${cls.slice(0, 80)}"`);
    }
  }
  assert.deepEqual(bad, [], `add focus-visible:opacity-100 (and group-focus-within:opacity-100):\n${bad.join("\n")}`);
});

test("outline-none always has a replacement focus indicator (WCAG 2.4.7)", () => {
  // Never take Tab focus themselves, or are primitives no screen uses (checked
  // when this guard was added: no import outside components/ui).
  const allow = new Set([
    `components${path.sep}ui${path.sep}popover.tsx`, // content container (tabIndex -1)
    `components${path.sep}ui${path.sep}hover-card.tsx`, // content container, unused
    `components${path.sep}ui${path.sep}chart.tsx`, // recharts internals, unused
    `components${path.sep}ui${path.sep}command.tsx`, // unused
    `components${path.sep}ui${path.sep}input-group.tsx`, // unused
  ]);
  const replacement = /(focus(-visible|-within)?|data-\[[^\]]+\]|group-[a-z-/]+|has-\[[^\]]+\]):(ring-|outline-|shadow|border|bg-)/;
  const bad: string[] = [];
  for (const { rel, src } of files) {
    if (allow.has(rel)) continue;
    for (const m of src.matchAll(CLASS_STRING)) {
      const cls = m[2];
      if (!/(^|[\s:])outline-none\b/.test(cls) || replacement.test(cls)) continue;
      bad.push(`${rel}:${lineOf(src, m.index!)} "${cls.slice(0, 80)}"`);
    }
  }
  assert.deepEqual(bad, [], `outline-none without a visible focus style:\n${bad.join("\n")}`);
});
