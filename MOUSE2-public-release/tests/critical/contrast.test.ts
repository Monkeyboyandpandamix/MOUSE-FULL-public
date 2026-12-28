/**
 * WCAG 1.4.3 / 1.4.11 contrast for the theme tokens and the per-theme Tailwind
 * text overrides in client/src/index.css. Pure arithmetic on the CSS source.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

const CSS = readFileSync(path.resolve("client/src/index.css"), "utf8");

type RGB = [number, number, number];

function hslToRgb(h: number, s: number, l: number): RGB {
  s /= 100; l /= 100;
  const k = (n: number) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return [f(0), f(8), f(4)];
}
const hex = (h: string): RGB => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255) as RGB;
const lum = ([r, g, b]: RGB) => {
  const c = (v: number) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * c(r) + 0.7152 * c(g) + 0.0722 * c(b);
};
export const ratio = (a: RGB, b: RGB) => {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

function tokens(block: string): Record<string, RGB> {
  const out: Record<string, RGB> = {};
  for (const m of block.matchAll(/--([a-z-]+):\s*([\d.]+)\s+([\d.]+)%\s+([\d.]+)%/g)) {
    out[m[1]] = hslToRgb(+m[2], +m[3], +m[4]);
  }
  return out;
}
const rootBlock = CSS.slice(CSS.indexOf(":root {"), CSS.indexOf(".light {"));
const lightBlock = CSS.slice(CSS.indexOf(".light {"), CSS.indexOf("}", CSS.indexOf(".light {")));
const THEMES = { dark: tokens(rootBlock), light: tokens(lightBlock) };

// Tailwind v4 default palette (oklch rounded to sRGB hex), only the shades used as targets.
const TW: Record<string, string> = {
  "emerald-400": "#34d399", "emerald-700": "#047857", "teal-700": "#0f766e", "cyan-700": "#0e7490",
  "sky-400": "#38bdf8", "sky-700": "#0369a1", "green-800": "#166534", "lime-800": "#3f6212",
  "amber-400": "#fbbf24", "amber-800": "#92400e", "yellow-800": "#854d0e", "orange-800": "#9a3412",
  "red-400": "#f87171", "red-700": "#b91c1c", "rose-700": "#be123c", "pink-700": "#be185d",
  "fuchsia-700": "#a21caf", "blue-400": "#60a5fa", "blue-700": "#1d4ed8", "indigo-700": "#4338ca",
  "violet-400": "#a78bfa", "violet-700": "#6d28d9", "purple-400": "#c084fc", "purple-700": "#7e22ce",
  "emerald-800": "#065f46", "teal-800": "#115e59", "cyan-800": "#155e75", "sky-800": "#075985",
  "gray-400": "#9ca3af", "gray-600": "#4b5563", "slate-600": "#475569", "zinc-600": "#52525b",
};

const TEXT_PAIRS: Array<[string, string]> = [
  ["foreground", "background"], ["foreground", "card"], ["foreground", "muted"],
  ["muted-foreground", "background"], ["muted-foreground", "card"], ["muted-foreground", "muted"],
  ["primary", "background"], ["primary", "card"],
  ["destructive", "background"], ["destructive", "card"],
  ["primary-foreground", "primary"], ["destructive-foreground", "destructive"],
];

for (const [name, t] of Object.entries(THEMES)) {
  test(`contrast: ${name} theme text tokens reach 4.5:1`, () => {
    const low = TEXT_PAIRS.map(([fg, bg]) => [fg, bg, ratio(t[fg], t[bg])] as const).filter(([, , r]) => r < 4.5);
    assert.deepEqual(low.map(([fg, bg, r]) => `${fg} on ${bg}: ${r.toFixed(2)}`), []);
  });
  test(`contrast: ${name} theme focus ring reaches 3:1 (non-text)`, () => {
    assert.ok(ratio(t.ring, t.background) >= 3 && ratio(t.ring, t.card) >= 3);
  });
}

test("contrast: every per-theme Tailwind text override lands on a passing shade", () => {
  const rules = [...CSS.matchAll(/^\s*\.(light|dark) :is\(([^)]*)\)[^{]*\{ color: var\(--color-([a-z]+-\d+)\); \}/gm)];
  assert.ok(rules.length >= 20, `found ${rules.length} override rules`);
  const bad: string[] = [];
  for (const [, theme, , target] of rules) {
    const t = THEMES[theme as "light" | "dark"];
    assert.ok(TW[target], `add ${target} to TW`);
    for (const bg of ["background", "card"]) {
      const r = ratio(hex(TW[target]), t[bg]);
      if (r < 4.5) bad.push(`${theme} ${target} on ${bg}: ${r.toFixed(2)}`);
    }
  }
  assert.deepEqual(bad, []);
});

test("contrast: Sonner light rich-colour text reaches 4.5:1 on its own background", () => {
  // Backgrounds are Sonner's light-theme defaults (node_modules/sonner).
  const bgs: Record<string, RGB> = {
    success: hslToRgb(143, 85, 96), info: hslToRgb(208, 100, 97), warning: hslToRgb(49, 100, 97), error: hslToRgb(359, 100, 97),
  };
  const block = CSS.slice(CSS.indexOf('[data-sonner-theme="light"]'));
  for (const [kind, bg] of Object.entries(bgs)) {
    const m = block.match(new RegExp(`--${kind}-text: hsl\\((\\d+), (\\d+)%, (\\d+)%\\)`));
    assert.ok(m, `--${kind}-text override missing`);
    const r = ratio(hslToRgb(+m[1], +m[2], +m[3]), bg);
    assert.ok(r >= 4.5, `${kind}: ${r.toFixed(2)}`);
  }
});

test("contrast: dark overlays keep dark-theme token values in the light theme", () => {
  const island = CSS.match(/\.light :is\(\[class\*="bg-black"\][^{]*\{([^}]*)\}/);
  assert.ok(island, "dark-island rule missing");
  const t = tokens(island[1]);
  const black: RGB = [0, 0, 0];
  for (const k of ["foreground", "muted-foreground", "secondary-foreground", "primary"]) {
    assert.ok(ratio(t[k], black) >= 4.5, `${k} on black`);
  }
});

test("contrast: dark: variants follow the app theme class, not the OS", () => {
  assert.match(CSS, /@custom-variant dark \(&:where\(\.dark, \.dark \*\)\);/);
});

test("contrast: the maths is right", () => {
  assert.equal(ratio([1, 1, 1], [0, 0, 0]).toFixed(1), "21.0");
  assert.equal(ratio(hex("#777777"), [1, 1, 1]).toFixed(2), "4.48");
});
