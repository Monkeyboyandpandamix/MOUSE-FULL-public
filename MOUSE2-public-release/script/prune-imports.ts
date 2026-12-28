/**
 * Remove unused imports from the given files with the TypeScript language
 * service (OrganizeImportsMode.RemoveUnused: no reordering, side-effect
 * imports kept). Usage: npx tsx script/prune-imports.ts <file>...
 */
import ts from "typescript";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const files = process.argv.slice(2).map((f) => path.resolve(f));
const configPath = ts.findConfigFile(process.cwd(), ts.sys.fileExists, "tsconfig.json")!;
const parsed = ts.parseJsonConfigFileContent(ts.readConfigFile(configPath, ts.sys.readFile).config, ts.sys, path.dirname(configPath));
// One language service per file: edits computed against a service that has
// seen an earlier file change are not reliable.
function pruneFile(file: string): number {
const host: ts.LanguageServiceHost = {
  getScriptFileNames: () => parsed.fileNames,
  getScriptVersion: () => "0",
  getScriptSnapshot: (f) => {
    const text = ts.sys.fileExists(f) ? ts.sys.readFile(f) : undefined;
    return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text);
  },
  getCurrentDirectory: () => process.cwd(),
  getCompilationSettings: () => parsed.options,
  getDefaultLibFileName: ts.getDefaultLibFilePath,
  fileExists: ts.sys.fileExists,
  readFile: ts.sys.readFile,
};
const service = ts.createLanguageService(host);
  let text = readFileSync(file, "utf8");
  const changes = service.organizeImports({ type: "file", fileName: file, mode: ts.OrganizeImportsMode.RemoveUnused }, {}, undefined);
  const edits = changes.flatMap((c) => c.textChanges).sort((a, b) => b.span.start - a.span.start);
  for (const e of edits) text = text.slice(0, e.span.start) + e.newText + text.slice(e.span.start + e.span.length);
  writeFileSync(file, text);
  service.dispose();
  return edits.length;
}

for (const file of files) console.log(`${path.relative(process.cwd(), file)}: ${pruneFile(file)} edits`);
