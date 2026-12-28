/**
 * Moves statements out of registerRoutes() in server/routes.ts into a route
 * module under server/routes/, using the TypeScript checker to find which of
 * registerRoutes' own declarations (closures, state) the moved code uses.
 *
 *   npx tsx script/extract-routes.ts <module> <registerFn> <from>-<to> [<from>-<to> ...]
 *
 * Line ranges are 1-based, inclusive, in the current server/routes.ts; every
 * top-level statement of registerRoutes that starts inside a range moves, in
 * order, into `export function <registerFn>(app, deps)` in
 * server/routes/<module>.ts. Each use of a registerRoutes declaration becomes
 * `deps.<name>`; RouteDeps (server/routes/deps.ts) gains its type, and the
 * `routeDeps` object in registerRoutes (getters, plus setters for `let`s)
 * is regenerated. The first range is replaced by the call. Refuses to move a
 * declaration that code staying behind still uses.
 *
 * A maintenance tool for the routes split (audit item TEST-HTTP); the
 * compiler re-checks everything afterwards.
 */
import ts from "typescript";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const ROUTES = path.join(ROOT, "server/routes.ts");
const DEPS = path.join(ROOT, "server/routes/deps.ts");
const SHARED = path.join(ROOT, "server/routes/shared.ts");

const [moduleName, fnName, ...rangeArgs] = process.argv.slice(2);
if (!moduleName || !fnName || rangeArgs.length === 0) {
  console.error("usage: extract-routes.ts <module> <registerFn> <from>-<to> ...");
  process.exit(2);
}
// --prefix=audio,mapping: every route under /api/audio or /api/mapping, plus the
// declarations only those routes use. Otherwise: line ranges.
const prefixArg = rangeArgs.find((a) => a.startsWith("--prefix="));
const prefixes = prefixArg ? prefixArg.slice("--prefix=".length).split(",").filter(Boolean) : [];
const ranges = prefixArg ? [] : rangeArgs.map((r) => r.split("-").map(Number) as [number, number]);

const cfg = ts.readConfigFile(path.join(ROOT, "tsconfig.json"), ts.sys.readFile);
const parsed = ts.parseJsonConfigFileContent(cfg.config, ts.sys, ROOT);
const program = ts.createProgram([ROUTES], { ...parsed.options, noEmit: true });
const checker = program.getTypeChecker();
const sf = program.getSourceFile(ROUTES)!;
const text = sf.getFullText();
const lineOf = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;

const reg = sf.statements.find(
  (s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s) && s.name?.text === "registerRoutes",
)!;
const body = reg.body!;

// Declarations that live directly in registerRoutes (and its httpServer param).
type ScopeDecl = { name: string; isLet: boolean; stmt: ts.Statement | null; decl: ts.Node };
const scope = new Map<ts.Symbol, ScopeDecl>();
for (const p of reg.parameters) {
  if (ts.isIdentifier(p.name) && p.name.text !== "app") {
    scope.set(checker.getSymbolAtLocation(p.name)!, { name: p.name.text, isLet: false, stmt: null, decl: p });
  }
}
for (const st of body.statements) {
  if (ts.isVariableStatement(st)) {
    const isLet = (st.declarationList.flags & ts.NodeFlags.Let) !== 0;
    for (const d of st.declarationList.declarations) {
      if (!ts.isIdentifier(d.name)) throw new Error(`destructuring at line ${lineOf(d.getStart())} is not supported`);
      scope.set(checker.getSymbolAtLocation(d.name)!, { name: d.name.text, isLet, stmt: st, decl: d });
    }
  } else if (ts.isFunctionDeclaration(st) && st.name) {
    scope.set(checker.getSymbolAtLocation(st.name)!, { name: st.name.text, isLet: false, stmt: st, decl: st });
  }
}

const inRanges = (line: number) => ranges.some(([a, b]) => line >= a && line <= b);
const routePath = (st: ts.Statement): string | null => {
  if (!ts.isExpressionStatement(st) || !ts.isCallExpression(st.expression)) return null;
  const c = st.expression;
  if (!ts.isPropertyAccessExpression(c.expression) || c.expression.expression.getText() !== "app") return null;
  if (!["get", "post", "put", "patch", "delete"].includes(c.expression.name.text)) return null;
  const a0 = c.arguments[0];
  return a0 && (ts.isStringLiteral(a0) || ts.isNoSubstitutionTemplateLiteral(a0)) ? a0.text : null;
};
const selectByPrefix = (): ts.Statement[] => {
  const matches = (p: string | null) => p !== null && prefixes.some((x) => p === `/api/${x}` || p.startsWith(`/api/${x}/`));
  const chosen = new Set<ts.Statement>(body.statements.filter((st) => matches(routePath(st))));
  // Which statements use each declaration statement.
  const users = new Map<ts.Statement, Set<ts.Statement>>();
  for (const st of body.statements) {
    const visit = (n: ts.Node) => {
      if (ts.isIdentifier(n)) {
        const sym = n.parent && ts.isShorthandPropertyAssignment(n.parent) && n.parent.name === n
          ? checker.getShorthandAssignmentValueSymbol(n.parent) : checker.getSymbolAtLocation(n);
        const sd = sym && scope.get(sym);
        if (sd?.stmt && sd.stmt !== st) {
          if (!users.has(sd.stmt)) users.set(sd.stmt, new Set());
          users.get(sd.stmt)!.add(st);
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(st);
  }
  for (let changed = true; changed; ) {
    changed = false;
    for (const st of body.statements) {
      if (chosen.has(st) || !(ts.isVariableStatement(st) || ts.isFunctionDeclaration(st))) continue;
      const u = users.get(st);
      if (u && u.size > 0 && [...u].every((x) => chosen.has(x))) {
        chosen.add(st);
        changed = true;
      }
    }
  }
  return body.statements.filter((st) => chosen.has(st));
};
const moved = prefixArg ? selectByPrefix() : body.statements.filter((st) => inRanges(lineOf(st.getStart())));
if (moved.length === 0) throw new Error("no statements in the given ranges");
const movedSet = new Set<ts.Node>(moved);
for (const st of prefixArg ? [] : moved) {
  if (!inRanges(lineOf(st.getEnd()))) throw new Error(`statement at ${lineOf(st.getStart())} ends outside its range (line ${lineOf(st.getEnd())})`);
}
// Lines in the ranges that no moved statement covers must be blank or comments.
for (const [a, b] of ranges) {
  for (let l = a; l <= b; l++) {
    const covered = moved.some((st) => l >= lineOf(st.getStart()) && l <= lineOf(st.getEnd()));
    const src = text.split("\n")[l - 1] ?? "";
    if (!covered && src.trim() && !/^\s*(\/\/|\/\*|\*)/.test(src)) throw new Error(`line ${l} is in a range but not in a whole statement: ${src.trim()}`);
  }
}

const symbolFor = (id: ts.Identifier): ts.Symbol | undefined => {
  if (ts.isShorthandPropertyAssignment(id.parent) && id.parent.name === id) {
    return checker.getShorthandAssignmentValueSymbol(id.parent);
  }
  return checker.getSymbolAtLocation(id);
};

// Uses of registerRoutes declarations inside the moved code.
const needed = new Map<string, ScopeDecl & { sym: ts.Symbol }>();
const edits: Array<{ start: number; end: number; text: string }> = [];
let usesAwait = false;
for (const st of moved) {
  const visit = (n: ts.Node) => {
    if (ts.isAwaitExpression(n) || (ts.isForOfStatement(n) && n.awaitModifier)) {
      let f: ts.Node | undefined = n.parent;
      while (f && !ts.isFunctionLike(f)) f = f.parent;
      if (f === reg) usesAwait = true;
    }
    if (ts.isIdentifier(n)) {
      if (n.text === "deps") throw new Error(`the moved code already uses the name "deps" (line ${lineOf(n.getStart())})`);
      const sym = symbolFor(n);
      const sd = sym && scope.get(sym);
      if (sd && !(sd.stmt && movedSet.has(sd.stmt))) {
        // Skip the declaration's own name and property names.
        if (!(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n)) {
          needed.set(sd.name, { ...sd, sym: sym! });
          const isShorthand = ts.isShorthandPropertyAssignment(n.parent) && n.parent.name === n;
          edits.push({ start: n.getStart(), end: n.getEnd(), text: isShorthand ? `${n.text}: deps.${n.text}` : `deps.${n.text}` });
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(st);
}

// Declarations that move but are still used by code that stays.
const escaping = new Set<string>();
for (const st of body.statements) {
  if (movedSet.has(st)) continue;
  const visit = (n: ts.Node) => {
    if (ts.isIdentifier(n)) {
      const sym = symbolFor(n);
      const sd = sym && scope.get(sym);
      if (sd?.stmt && movedSet.has(sd.stmt)) escaping.add(`${sd.name} (used at line ${lineOf(n.getStart())})`);
    }
    ts.forEachChild(n, visit);
  };
  visit(st);
}
if (escaping.size) throw new Error(`these moved declarations are still used in routes.ts:\n  ${[...escaping].join("\n  ")}`);

// Types for RouteDeps.
const flags = ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.UseAliasDefinedOutsideCurrentScope;
const typeOf = (d: ScopeDecl & { sym: ts.Symbol }) => {
  const t = checker.getTypeOfSymbolAtLocation(d.sym, d.decl);
  return checker.typeToString(t, reg, flags);
};

const depsSrc = existsSync(DEPS) ? readFileSync(DEPS, "utf8") : "";
const existing = new Map<string, { type: string; isLet: boolean }>();
for (const m of depsSrc.matchAll(/^  (\/\*\* let \*\/ )?(\w+): (.*);$/gm)) existing.set(m[2], { type: m[3], isLet: Boolean(m[1]) });
for (const d of needed.values()) if (!existing.has(d.name)) existing.set(d.name, { type: typeOf(d), isLet: d.isLet });

const sharedSrc = readFileSync(SHARED, "utf8");
const sharedImports = [...sharedSrc.matchAll(/^import [\s\S]*?from\s+["'][^"']+["'];?$|^import\s+["'][^"']+["'];?$/gm)].map((m) => m[0]);
const sharedExports = [...sharedSrc.matchAll(/^export (?:async function|function|const|let|class|interface|type|enum) (\w+)/gm)].map((m) => m[1]);
const importBlock = [
  ...sharedImports,
  `import {\n${sharedExports.map((n) => `  ${n},`).join("\n")}\n} from "./shared";`,
].join("\n");

writeFileSync(
  DEPS,
  `// What the route modules use from registerRoutes() in server/routes.ts:
// its closures and state, reached through the routeDeps object there.
// Generated by script/extract-routes.ts; the compiler checks it against routeDeps.
/* eslint-disable */
${importBlock}

export interface RouteDeps {
${[...existing.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([n, v]) => `  ${v.isLet ? "/** let */ " : ""}${n}: ${v.type};`).join("\n")}
}
`,
);

// The module.
const applyEdits = (start: number, end: number) => {
  let out = text.slice(start, end);
  for (const e of [...edits].filter((e) => e.start >= start && e.end <= end).sort((a, b) => b.start - a.start)) {
    out = out.slice(0, e.start - start) + e.text + out.slice(e.end - start);
  }
  return out;
};
const movedText = moved.map((st) => applyEdits(st.getFullStart(), st.getEnd())).join("").replace(/^\n+/, "")
  // The module sits one directory down: relative dynamic imports go up one more.
  .replace(/\b(import|require)\((["'])\.\.\//g, "$1($2../../")
  .replace(/\b(import|require)\((["'])\.\//g, "$1($2../");
const modPath = path.join(ROOT, "server/routes", `${moduleName}.ts`);
if (existsSync(modPath)) throw new Error(`${modPath} exists`);
writeFileSync(
  modPath,
  `// Routes moved out of server/routes.ts (registerRoutes) by script/extract-routes.ts.
${importBlock}
${/\bExpress\b/.test(sharedImports.join("\n")) ? "" : 'import type { Express } from "express";\n'}import type { RouteDeps } from "./deps";

export ${usesAwait ? "async " : ""}function ${fnName}(app: Express, deps: RouteDeps): ${usesAwait ? "Promise<void>" : "void"} {
${movedText}
}
`,
);

// routes.ts: call in place of the first range, drop the rest, regenerate routeDeps.
let out = text;
const cuts = moved.map((st) => ({ start: st.getFullStart(), end: st.getEnd() }));
const firstCut = cuts[0];
for (const c of [...cuts].reverse()) {
  const repl = c === firstCut ? `\n  ${usesAwait ? "await " : ""}${fnName}(app, routeDeps);` : "";
  out = out.slice(0, c.start) + repl + out.slice(c.end);
}
const all = [...existing.keys()].sort();
const scopeByName = new Map([...scope.values()].map((d) => [d.name, d]));
const depsObj = `  // <route-deps> generated by script/extract-routes.ts
  const routeDeps: RouteDeps = {
${all
  .map((n) => {
    const sd = scopeByName.get(n);
    const isLet = sd ? sd.isLet : existing.get(n)!.isLet;
    return `    get ${n}() { return ${n}; },${isLet ? `\n    set ${n}(v) { ${n} = v; },` : ""}`;
  })
  .join("\n")}
  };
  // </route-deps>`;
if (/\n  \/\/ <route-deps>[\s\S]*?\/\/ <\/route-deps>/.test(out)) {
  out = out.replace(/\n  \/\/ <route-deps>[\s\S]*?\/\/ <\/route-deps>/, `\n${depsObj}`);
} else {
  const bodyOpen = out.indexOf("{", out.indexOf("export async function registerRoutes(")) + 1;
  out = out.slice(0, bodyOpen) + `\n${depsObj}` + out.slice(bodyOpen);
}
const importLine = `import { ${fnName} } from "./routes/${moduleName}";\n`;
if (!out.includes('import type { RouteDeps } from "./routes/deps";')) {
  out = out.replace(/(\nexport \{ getWsBroadcast, setWsBroadcast \};\n)/, `\nimport type { RouteDeps } from "./routes/deps";$1`);
}
out = out.replace(/(\nimport type \{ RouteDeps \} from "\.\/routes\/deps";\n)/, `$1${importLine}`);
writeFileSync(ROUTES, out);

console.log(
  `moved ${moved.length} statements (${movedText.split("\n").length} lines) to server/routes/${moduleName}.ts; ` +
    `deps used: ${[...needed.keys()].sort().join(", ") || "none"}${usesAwait ? "; async" : ""}`,
);
