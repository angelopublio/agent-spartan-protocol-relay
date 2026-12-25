// Whether a host already trusts a folder, read from the file the host records it in.
//
// The answer is `trusted`, `not trusted` or `could not check`, and the file it came from.
// Nothing else leaves this module: one of these files also holds account data, so no parsed
// value, no other key, and no parser or system error text is returned, because such a text can
// quote the file. The files are only ever read.
//
// Their formats are the hosts' own and are not documented contracts. So anything not in the
// form seen from the host is `could not check`, never `trusted` and never `not trusted`.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { shellQuote as quote } from "../core/hosts.mjs";
import { canonical } from "../core/roots.mjs";
import { which } from "./environment.mjs";

export const TRUSTED = "trusted";
export const NOT_TRUSTED = "not trusted";
export const COULD_NOT_CHECK = "could not check";

// Where each host records trust, and how its file is read. `variable` moves the folder, for a host
// that documents one. `wrapped` marks the hosts whose configuration folder the shipped account
// wrapper chooses.
const HOSTS = {
  claude: { command: "claude", variable: "CLAUDE_CONFIG_DIR", fallback: "", file: ".claude.json", read: claudeAnswer, wrapped: true },
  grok: { command: "grok", variable: "GROK_HOME", fallback: ".grok", file: "trusted_folders.toml", read: grokAnswer, wrapped: false },
  codex: { command: "codex", variable: "CODEX_HOME", fallback: ".codex", file: "config.toml", read: codexAnswer, wrapped: true },
  agy: { command: "agy", variable: null, fallback: ".gemini/antigravity-cli", file: "settings.json", read: agyAnswer, wrapped: false },
};

export const recordsTrust = (kind) => Object.hasOwn(HOSTS, kind);

// What the relay's pane gives the host: this process's environment, then the host's own `env`.
function environment(env) {
  return { ...process.env, ...env };
}

// `cwd` is the folder the host is started in, which a relative configuration folder is read from.
export function folderTrust({ kind, folder, cwd = folder, env = {} }) {
  const host = HOSTS[kind];
  const vars = environment(env);
  const chosen = host.variable && vars[host.variable];
  if (!chosen && host.wrapped) {
    const command = which(host.command);
    if (command && isAccountWrapper(command)) return { state: COULD_NOT_CHECK, file: command };
  }
  const file = path.join(chosen ? path.resolve(cwd, String(chosen)) : path.join(vars.HOME || os.homedir(), host.fallback), host.file);
  let state = COULD_NOT_CHECK;
  try {
    if (fs.statSync(file).isFile()) state = host.read(fs.readFileSync(file, "utf8"), repositoryOf(folder));
  } catch {
    /* missing, unreadable or not in the expected form; the reason could quote the file */
  }
  return { state, file };
}

// The command with which the human settles a folder. The relay never runs it.
export function trustCommand({ kind, folder, env = {} }) {
  const { command, variable } = HOSTS[kind];
  const chosen = variable && environment(env)[variable];
  return `cd ${quote(folder)} && ${chosen ? `${variable}=${quote(String(chosen))} ` : ""}${command}`;
}

// The account wrapper in examples/agent-profiles chooses the configuration folder when it
// starts the host, unless the variable is set already. It is known by a variable only it reads.
function isAccountWrapper(command) {
  try {
    const { size } = fs.statSync(command);
    return size < 65_536 && fs.readFileSync(command, "utf8").includes("AGENT_PROFILES_RESOLVE");
  } catch {
    return false;
  }
}

// The spellings a path can be recorded in: Git's own and the canonical one.
const spellings = (dir) => [...new Set([dir, canonical(dir)])];

// The Git top level of a folder and its repository's main checkout, which is the same folder
// except in a linked worktree. `main` is null when a worktree's repository has no checkout of
// its own that can be told from here.
function repositoryOf(folder) {
  const answer = execFileSync("git", ["-C", folder, "rev-parse", "--show-toplevel", "--git-dir", "--git-common-dir"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const [top, own, shared, ...rest] = answer.replace(/\n$/, "").split("\n");
  if (rest.length) throw new Error("a path that holds a line break");
  const common = path.resolve(folder, shared);
  if (canonical(path.resolve(folder, own)) === canonical(common)) return { top: spellings(top), main: spellings(top), linked: false };
  return { top: spellings(top), main: path.basename(common) === ".git" ? spellings(path.dirname(common)) : null, linked: true };
}

const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

// Claude Code keys trust on the repository's main checkout, for its worktrees as well.
function claudeAnswer(text, { main }) {
  const projects = JSON.parse(text)?.projects;
  if (!main || !isObject(projects)) return COULD_NOT_CHECK;
  const answers = main.filter((dir) => Object.hasOwn(projects, dir)).map((dir) => {
    const entry = projects[dir];
    if (!isObject(entry)) return null;
    const accepted = Object.hasOwn(entry, "hasTrustDialogAccepted") ? entry.hasTrustDialogAccepted : false;
    return typeof accepted === "boolean" ? accepted : null;
  });
  return verdict(answers);
}

// Antigravity keeps one list of folders beside its other settings, and saves only settings that
// differ from their default, which here is an empty list. Whether a trusted folder covers a
// repository below it, or a main checkout its linked worktrees, is not established.
function agyAnswer(text, { top, main, linked }) {
  const settings = JSON.parse(text);
  if (!isObject(settings)) return COULD_NOT_CHECK;
  if (!Object.hasOwn(settings, "trustedWorkspaces")) return NOT_TRUSTED;
  const listed = settings.trustedWorkspaces;
  if (!Array.isArray(listed) || listed.some((dir) => typeof dir !== "string")) return COULD_NOT_CHECK;
  if (listed.some((dir) => top.includes(dir))) return TRUSTED;
  if (linked && listed.length && (!main || listed.some((dir) => main.includes(dir)))) return COULD_NOT_CHECK;
  const above = (dir) => dir && top.some((folder) => folder.startsWith(dir.endsWith("/") ? dir : `${dir}/`) || `${folder}/` === dir);
  return listed.some(above) ? COULD_NOT_CHECK : NOT_TRUSTED;
}

function grokAnswer(text, repository) {
  const tables = trustTables(text, "folders", "trusted", (value) => (typeof value === "boolean" ? value : null));
  return tables?.found ? tableAnswer(tables, repository) : COULD_NOT_CHECK;
}

// A Codex configuration holds much else, so one that names no project is still in the expected form.
function codexAnswer(text, repository) {
  const tables = trustTables(text, "projects", "trust_level", (value) => (typeof value === "string" ? value === "trusted" : null));
  return tables ? tableAnswer(tables, repository) : COULD_NOT_CHECK;
}

// Whether the trust of a main checkout covers its linked worktrees is not established for Grok
// and Codex, so such a worktree without an entry of its own is not answered.
function tableAnswer({ entries }, { top, main, linked }) {
  const answers = (dirs) => dirs.filter((dir) => entries.has(dir)).map((dir) => entries.get(dir));
  const own = answers(top);
  if (linked && !own.length && (!main || verdict(answers(main)) !== NOT_TRUSTED)) return COULD_NOT_CHECK;
  return verdict(own);
}

function verdict(answers) {
  if (answers.includes(null)) return COULD_NOT_CHECK;
  return answers.includes(true) ? TRUSTED : NOT_TRUSTED;
}

// Reads the tables `[<root>."<path>"]` and one field of each, and nothing else. It is not a
// TOML parser: it follows the rest of the file only as far as needed to know where a table
// starts. Null means that the file does not parse, or that it writes the trust tables in a
// form this does not follow, so no answer can be taken from it.
function trustTables(text, root, field, convert) {
  const entries = new Map();
  let found = false;
  let table = []; // the current table's name, as its parts
  let answered = false; // whether the current table has given the field
  let open = { string: null, depth: 0 }; // what a value left open at the end of the last line
  for (const line of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const continued = open.string || open.depth;
    // Text inside a multi-line string or array that looks like one of these tables.
    if (continued && new RegExp(`^\\s*\\[+\\s*["']?${root}\\b`).test(line)) return null;
    const read = scan(line, open);
    if (!read) return null;
    open = read.open;
    if (continued || !read.code.trim()) continue;

    if (/^\s*\[/.test(line)) {
      const header = read.code.trim().match(/^(\[\[?)(.*?)(\]\]?)$/s);
      const name = header && header[1].length === header[3].length && !open.string && !open.depth ? keyParts(header[2]) : null;
      if (!name) return null;
      table = name;
      answered = false;
      if (name[0] !== root) continue;
      if (header[1] === "[[" || name.length > 2 || (name.length === 2 && entries.has(name[1]))) return null;
      found = true;
      if (name.length === 2) entries.set(name[1], false);
      continue;
    }

    const { equals } = read;
    const key = equals < 0 ? null : keyParts(line.slice(0, equals));
    const value = equals < 0 ? "" : read.code.slice(equals + 1).trim();
    if (!key || !VALUE_RE.test(read.shape.slice(equals + 1).replace(/\0/g, "").trim())) return null;
    if (!table.length ? key[0] === root : table.length === 1 && table[0] === root) return null;
    if (table[0] !== root || key[0] !== field) continue;
    if (key.length > 1 || answered) return null;
    answered = true;
    entries.set(table[1], convert(scalar(value, open)));
  }
  return open.string || open.depth ? null : { entries, found };
}

// A value once its strings are blanked out: one string, a boolean, a number or a date, or the
// start of an array or an inline table.
const VALUE_RE = /^(?:""|true|false|[+-]?(?:\d[\w.:+-]*(?: \d[\d.:+-]*Z?)?|inf|nan)|[[{].*)$/s;

// Follows one line, starting from what the line before left open. `code` is the line without
// its comment, `shape` the same with every string replaced by `""` and padded with NUL to its length, and
// `equals` the place of the first equals sign outside a string. Null when the line cannot be TOML.
function scan(line, { string, depth }) {
  let shape = "";
  let equals = -1;
  let i = 0;
  const blank = (from, to) => (to - from >= 2 ? `""${"\0".repeat(to - from - 2)}` : "\0".repeat(to - from));
  while (i < line.length) {
    const from = i;
    if (!string) {
      const c = line[i];
      if (c === "#") break;
      if (c === '"' || c === "'") {
        string = line.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
        i += string.length;
      } else {
        if (c === "=" && equals < 0) equals = i;
        if (c === "[" || c === "{") depth++;
        if ((c === "]" || c === "}") && --depth < 0) return null;
        shape += c;
        i++;
        continue;
      }
    }
    while (i < line.length && !line.startsWith(string, i)) i += line[i] === "\\" && string[0] === '"' ? 2 : 1;
    if (i >= line.length) {
      if (string.length === 1) return null; // a string that ends with its line has to be closed
      shape += blank(from, line.length);
      i = line.length;
      break;
    }
    i += string.length;
    // Up to two more quotes can stand right before the closing three.
    while (string.length === 3 && line[i] === string[0]) i++;
    string = null;
    shape += blank(from, i);
  }
  return { code: line.slice(0, i), shape, equals, open: { string, depth } };
}

const ESCAPES = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", '"': '"', "\\": "\\" };

// The text of one quoted string, or null.
function unquote(quoted) {
  const literal = quoted.match(/^'([^']*)'$/);
  if (literal) return literal[1];
  const basic = quoted.match(/^"((?:[^"\\]|\\.)*)"$/);
  if (!basic) return null;
  let known = true;
  const text = basic[1].replace(/\\(?:u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|(.))/g, (_, short, long, one) => {
    const code = parseInt(short || long || "", 16);
    if (code <= 0x10ffff) return String.fromCodePoint(code);
    if (one === undefined || !Object.hasOwn(ESCAPES, one)) known = false;
    return ESCAPES[one] ?? "";
  });
  return known ? text : null;
}

// The parts of a dotted key, or null when it is not one.
function keyParts(text) {
  const parts = [];
  let rest = text;
  for (;;) {
    const m = rest.match(/^\s*([A-Za-z0-9_-]+|"(?:[^"\\]|\\.)*"|'[^']*')\s*(\.|$)/);
    if (!m) return null;
    const part = /^["']/.test(m[1]) ? unquote(m[1]) : m[1];
    if (part === null) return null;
    parts.push(part);
    if (!m[2]) return parts;
    rest = rest.slice(m[0].length);
  }
}

// A boolean or a one-line string, or undefined for any other value.
function scalar(value, open) {
  if (value === "true" || value === "false") return value === "true";
  if (open.string || open.depth || !/^["']/.test(value) || /^("""|''')/.test(value)) return undefined;
  return unquote(value) ?? undefined;
}
