import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { modelArgs } from "./bindings.mjs";
import { Stop } from "./errors.mjs";

// Antigravity CLI takes a session's own settings as inline JSON. `{spartan-skill}` stands for the
// real folder of the skill it loads: it checks the read permission on that folder, also when it
// found the skill through a link, and would ask in every session without the rule.
//
// The reviewer's deny rules hold what the sandbox is not known to hold: the file tool, MCP tools
// and the web tools. A deny rule wins over every saved allow rule. `altScreenMode` keeps the
// review in the scrollback the relay reads the verdict from. `disableSlashCommands` keeps the
// permission check, which is a slash command, from becoming a prompt. `--no-server` keeps the
// reviewer out of a server that was started elsewhere, with an environment nobody checked, and
// `agentViewOnStart` off another screen. `hideActiveItems` would hide the list that says what is
// still running, so both modes set it.
const SKILL_PLACEHOLDER = "{spartan-skill}";
export const AGY_DENY = ["write_file(*)", "mcp(*)", "read_url(*)", "execute_url(*)", "download_url(*)"];
const AGY_ALLOW = [`read_file(${SKILL_PLACEHOLDER})`];
const agyArgs = (mode, settings) => [...(mode === "plan" ? ["--no-server"] : []), "--mode", mode, "--sandbox", "--settings", JSON.stringify(settings)];
const AGY_REVIEWER = agyArgs("plan", { toolPermission: "proceed-in-sandbox", altScreenMode: "never", showFeedbackSurvey: false, disableSlashCommands: false, agentViewOnStart: false, hideActiveItems: false, permissions: { allow: AGY_ALLOW, deny: AGY_DENY } });
const AGY_PRODUCER = agyArgs("accept-edits", { toolPermission: "proceed-in-sandbox", showFeedbackSurvey: false, hideActiveItems: false, permissions: { allow: AGY_ALLOW } });

// Host table. The key is the host name Spartan writes in "- Host:".
// `producer` and `reviewer` are the client's own CLI arguments. Reviewer arguments must
// make the session read-only; the relay also checks the working tree after every review.
export const DEFAULT_HOSTS = {
  "Claude Code": {
    kind: "claude",
    token: "/spartan",
    producer: ["--permission-mode", "acceptEdits"],
    reviewer: [
      "--permission-mode", "dontAsk",
      "--allowed-tools", "Read,Grep,Glob,Bash(git diff:*),Bash(git status:*),Bash(git log:*),Bash(git show:*)",
      "--disallowed-tools", "Write,Edit,NotebookEdit,WebFetch,WebSearch",
    ],
    env: {},
  },
  Codex: {
    kind: "codex",
    token: "$spartan",
    producer: ["--sandbox", "workspace-write", "--ask-for-approval", "on-request"],
    reviewer: ["--sandbox", "read-only", "--ask-for-approval", "never"],
    env: {},
  },
  Cursor: {
    kind: "cursor",
    token: "/spartan",
    producer: ["--sandbox", "enabled"],
    reviewer: ["--mode", "plan", "--sandbox", "enabled"],
    env: {},
  },
  Grok: {
    kind: "grok",
    token: "/spartan",
    aliases: ["Grok Build"],
    producer: [],
    reviewer: ["--sandbox", "read-only"],
    env: {},
  },
  Antigravity: {
    kind: "agy",
    token: "/spartan",
    producer: AGY_PRODUCER,
    reviewer: AGY_REVIEWER,
    env: {},
  },
};

export const CONFIG_NAME = "spartan-relay";

// What gives agy a prompt in its arguments. A producer's may hold none: the relay sends the prompt
// itself, and its check of these arguments must not run one.
const AGY_PROMPT_RE = /^(?:--?(?:p|print|prompt|i|prompt-interactive)(?:=|$)|--$)/;

// Defaults, then the user's hosts.json, then the repository's own git-ignored hosts.json.
// Each listed field replaces the default field of that host, except the reviewer arguments of a
// host of kind `agy`: those are fixed, because the permission check is made for them.
export function loadHosts(repo, { env = process.env, home = os.homedir() } = {}) {
  const hosts = structuredClone(DEFAULT_HOSTS);
  const base = env.XDG_CONFIG_HOME || path.join(home, ".config");
  const files = [path.join(base, CONFIG_NAME, "hosts.json"), path.join(repo, `.${CONFIG_NAME}`, "hosts.json")];
  const reviewerFrom = {}; // the file that gave a host its reviewer arguments
  const producerFrom = {};
  for (const file of files.filter((f) => fs.existsSync(f))) {
    let overrides;
    try {
      overrides = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (e) {
      throw new Stop(`cannot parse ${file}: ${e.message}`);
    }
    for (const [name, override] of Object.entries(overrides)) {
      if (name.startsWith("_")) continue; // comments
      hosts[name] = { ...(hosts[name] || { producer: [], reviewer: [], env: {}, token: "" }), ...override };
      if (!hosts[name].kind) throw new Stop(`${file}: host "${name}" needs "kind"`);
      if (Object.hasOwn(Object(override), "reviewer")) reviewerFrom[name] = file;
      if (Object.hasOwn(Object(override), "producer")) producerFrom[name] = file;
    }
  }
  for (const [name, h] of Object.entries(hosts)) {
    if (h.kind !== "agy") continue;
    if (reviewerFrom[name]) throw new Stop(`${reviewerFrom[name]}: host "${name}" may not set "reviewer", because the read-only arguments of a host of kind agy are fixed. Remove that field`);
    const prompt = [h.producer].flat().find((a) => AGY_PROMPT_RE.test(a));
    if (prompt) throw new Stop(`${producerFrom[name]}: host "${name}" may not have a prompt in "producer" (\`${prompt.split("=")[0]}\`), because the relay sends the prompt itself. Remove that argument`);
    h.reviewer = [...AGY_REVIEWER];
  }
  return hosts;
}

// The environment a host's session gets as far as the relay knows it: its own, then the host's.
export const hostEnv = (h) => ({ ...process.env, ...h.env });
export const homeIn = (env) => env.HOME || os.homedir();

// Where agy looks for a skill, in the order it takes them. The order between the first two is not
// documented. It looks one level deep: a skill's own folder is directly in one of these.
function agySkillFolders({ home, workspace }) {
  const under = (...parts) => path.join(home, ...parts);
  return [
    under(".gemini", "antigravity-cli", "skills"),
    under(".gemini", "skills"),
    ...(workspace ? [path.join(workspace, ".agents", "skills")] : []),
    under(".gemini", "config", "skills"),
    under(".agents", "skills"),
  ];
}

const isFile = (file) => fs.statSync(file, { throwIfNoEntry: false })?.isFile() || false;

// The copy of a skill that agy loads, for the launch, `doctor` and `setup` alike. `dir` is null
// when there is none, and when the first two folders both have it, which `both` then holds.
export function agySkill(name, { home, workspace = null }) {
  const folders = agySkillFolders({ home, workspace });
  const has = (folder) => {
    try {
      return isFile(path.join(folder, name, "SKILL.md"));
    } catch {
      return false; // a link that leads to itself, or a folder that may not be read
    }
  };
  if (has(folders[0]) && has(folders[1])) return { folders, dir: null, both: folders.slice(0, 2).map((f) => path.join(f, name)) };
  const folder = folders.find(has);
  return { folders, dir: folder ? path.join(folder, name) : null, both: null };
}

// The same copy as the read permission is checked on: the real folder of its SKILL.md.
function agySkillPath({ host, h, repo }) {
  const { folders, dir, both } = agySkill("spartan", { home: homeIn(hostEnv(h)), workspace: repo });
  if (both) throw new Stop(`the spartan skill is in both ${both.join(" and ")}, and it is not known which one ${host} loads, so no session was opened. Keep one of them and run the same command again`);
  if (!dir) throw new Stop(`${host} has no spartan skill, so no session was opened. Looked for spartan/SKILL.md directly in ${folders.join(", ")}. Run spartan-relay setup, or install the Agent Spartan Protocol skill`);
  return path.dirname(fs.realpathSync.native(path.join(dir, "SKILL.md")));
}

// The whole argument list of a session. The dry run, the permission check and the launch all use
// this one, so what is printed and what is checked is what runs. It stops for a combination that
// is not known to work, and is called before any pane is touched.
export function launchArgs({ hosts, host, mode, opsRoot, binding, repo }) {
  const h = hosts[host];
  const access = accessArgs({ host, kind: h.kind, mode, opsRoot });
  let own = h[mode];
  if (h.kind === "agy" && own.some((a) => a.includes(SKILL_PLACEHOLDER))) {
    const skill = JSON.stringify(agySkillPath({ host, h, repo })).slice(1, -1);
    own = own.map((a) => a.replaceAll(SKILL_PLACEHOLDER, () => skill));
  }
  return [...own, ...access, ...modelArgs(h.kind, binding)];
}

// An argument as a shell reads it back, quoted only when it would be split or changed.
export const shellQuote = (s) => (/^[\w@%+:,./-][\w@%+=:,./-]*$/.test(s) ? s : `'${String(s).replace(/'/g, "'\\''")}'`);

export function resolveHost(hosts, written) {
  const value = written.trim().toLowerCase();
  const names = [];
  for (const [name, h] of Object.entries(hosts)) {
    names.push([name, name]);
    for (const alias of h.aliases || []) names.push([alias, name]);
  }
  names.sort((a, b) => b[0].length - a[0].length);
  for (const [label, name] of names) {
    if (value.startsWith(label.toLowerCase())) return name;
  }
  throw new Stop(`handoff names host "${written}", which is not in the host table; add it to hosts.json`);
}

export function hostForKind(hosts, kind) {
  return Object.keys(hosts).find((name) => hosts[name].kind === kind) || null;
}

export function withToken(hosts, host, prompt) {
  const token = hosts[host].token;
  return token ? `${token} ${prompt}` : `Use the spartan skill.\n\n${prompt}`;
}

// The extra launch arguments that let a session reach an operational root outside its
// checkout, or none when `opsRoot` is null because the two are the same folder. Only the
// combinations known to work are listed; any other one stops, because a session that cannot
// reach the task file fails in the middle of a round instead of before it.
export function accessArgs({ host, kind, mode, opsRoot }) {
  if (!opsRoot) return [];
  if (kind === "claude" || kind === "agy") return ["--add-dir", opsRoot];
  if ((kind === "codex" || kind === "grok") && mode === "reviewer") return []; // a read-only session may read any folder
  throw new Stop(`${host} as ${mode} is not supported while the tasks are kept outside the checkout, in ${opsRoot}. Supported: Claude Code or Antigravity as producer or reviewer, and Codex or Grok as reviewer. Bind another host in AGENTS.md`);
}
