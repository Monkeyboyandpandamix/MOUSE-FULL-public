/**
 * RI-SEC3: run operator-configured command templates (MOUSE_NTRIP_CLIENT_CMD,
 * MOUSE_GPS_INJECT_CMD, MOUSE_SIK_AT_CMD, MOUSE_SERIAL_PASSTHROUGH_CMD) without
 * a shell.
 *
 * The template is split into argv words first (simple POSIX-style quoting, no
 * expansion of any kind), and only then are `{placeholders}` replaced inside
 * each word. A substituted value therefore always stays inside the word it was
 * placed in: it can never start a new argument, a pipe, a redirect, a glob or a
 * command substitution, whatever characters it contains.
 */

const SHELL_OPERATOR = /[|;&<>`]|\$\(/;

export class CommandTemplateError extends Error {}

/** Split a template into words. Supports '...' and "..." quoting and backslash escapes; no expansion. */
export function splitTemplate(template: string): string[] {
  const words: string[] = [];
  let cur = "";
  let inWord = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < template.length; i++) {
    const ch = template[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === "\\" && quote === '"' && i + 1 < template.length) cur += template[++i];
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inWord = true;
    } else if (ch === "\\" && i + 1 < template.length) {
      cur += template[++i];
      inWord = true;
    } else if (/\s/.test(ch)) {
      if (inWord) words.push(cur);
      cur = "";
      inWord = false;
    } else {
      if (SHELL_OPERATOR.test(ch) || (ch === "$" && template[i + 1] === "(")) {
        throw new CommandTemplateError(
          `Command template contains the shell operator '${ch}'. Templates run without a shell; wrap pipelines in a script and point the template at it.`,
        );
      }
      cur += ch;
      inWord = true;
    }
  }
  if (quote) throw new CommandTemplateError("Command template has an unterminated quote");
  if (inWord) words.push(cur);
  return words;
}

/**
 * Build [executable, ...args] from a template and placeholder values.
 * Values must not contain control characters (NUL, newline...), which no legitimate
 * port, host, mountpoint or credential needs.
 */
export function buildArgv(template: string, values: Record<string, string>): { file: string; args: string[] } {
  for (const [k, v] of Object.entries(values)) {
    if (/[\u0000-\u001f\u007f]/.test(String(v))) throw new CommandTemplateError(`Invalid ${k}: control characters are not allowed`);
  }
  const words = splitTemplate(template);
  if (words.length === 0) throw new CommandTemplateError("Command template is empty");
  if (/\{[a-z]+\}/.test(words[0])) throw new CommandTemplateError("The executable in a command template cannot be a placeholder");
  const argv = words.map((w) =>
    w.replace(/\{([a-z]+)\}/g, (m, name: string) => (Object.prototype.hasOwnProperty.call(values, name) ? String(values[name]) : m)),
  );
  if (!argv[0]) throw new CommandTemplateError("Command template has no executable");
  return { file: argv[0], args: argv.slice(1) };
}
