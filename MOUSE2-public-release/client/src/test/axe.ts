import axe from "axe-core";

/**
 * Runs axe-core (WCAG 2.0-2.2 A/AA rules) on a rendered component and returns
 * a readable list of violations. jsdom has no layout, so colour contrast is
 * checked separately (contrast.test.ts) and disabled here.
 */
export async function axeViolations(root: Element): Promise<string[]> {
  const result = await axe.run(root, {
    runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] },
    rules: { "color-contrast": { enabled: false } },
  });
  return result.violations.flatMap((v) =>
    v.nodes.map((n) => `${v.id}: ${v.help} -> ${n.target.join(" ")}`),
  );
}
