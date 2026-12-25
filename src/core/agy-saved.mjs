// What Antigravity CLI (`agy`) has saved, and what it would start by itself, as its files say it.
//
// agy's own lists leave out some of the rules and agents that count, so a read-only session is
// also judged by the files. Two sentences decide. What approves by itself: only forms that were
// looked at pass. What agy starts by itself, without a call of the agent, is refused where it can
// be seen here. A file, a key or a rule that nobody has looked at is refused, never interpreted.
//
// Everything here only reads. What is refused by its presence or its size is looked for first, in
// every folder, and no file is opened before that has passed: any of the others can be a link to
// such a file. An MCP file can hold tokens, so one that is seen to be large enough to name a server
// is not opened. A refusal names a rule by its scope and action, and a file by a fixed name of this
// module: never a rule's text, a key, a value, the name of a plugin or a path.
import fs from "node:fs";
import path from "node:path";

export const LISTS = ["allow", "ask", "deny"];
export const ACTIONS = ["read_file", "write_file", "read_url", "execute_url", "download_url", "command", "unsandboxed", "mcp"];
const RULE_RE = new RegExp(`^(${ACTIONS.join("|")})\\([^]+\\)$`);

export const ANOTHER_HOST = "bind another host as reviewer";
const AGAIN = "then run the same command again";
export const SETTLE = `Start agy once in the checkout, settle what it asks, ${AGAIN}`;
export const FILES_LATE = `agy's saved settings could not be looked at in time. Run the same command again`;
const NOT_NEEDED = `Remove it if it is not needed, ${AGAIN}, or ${ANOTHER_HOST}`;

const SETTINGS = "~/.gemini/antigravity-cli/settings.json";
const CONFIG = "~/.gemini/config/config.json";
const PROJECTS = "~/.gemini/config/projects";
const DEFAULT_PROJECT = "default-cli-project.json";

const MOST_JSON = 1 << 20;
// `{"mcpServers":{"a":{"url":"b"}}}`, the shortest entry of a server, has this many bytes.
const SERVER_BYTES = 32;
const NO_SERVER = ["", "{}", '{"mcpServers":{}}'];

const CUSTOM_FOLDERS = [".agents", ".agent", "_agents", "_agent"];
const STARTED = {
  "hooks.json": "a hook can approve a command",
  agents: "a custom agent can bring hooks and a policy of its own",
  "agents.json": "it can bring custom agents from another folder",
  "plugins.json": "it can bring plugins from another folder",
};
// Only in the folder of a plugin. They are about a sign-in, so they are never opened.
const STARTED_IN_PLUGIN = {
  ...STARTED,
  "auth.json": "by Antigravity's documentation it lets commands of that plugin use its own sign-in and the network",
  "remote_auth.json": "Antigravity's changelog names it with `auth.json` as a sign-in of that plugin",
};

class Refused extends Error {}
const refuse = (says) => {
  throw new Refused(says);
};
const odd = () => {
  throw new Error("another form"); // becomes the refusal of the file it was read from
};
// Runs `look`, and refuses in the words of this module when anything could not be read or has
// another form. An error of the file system names a path, so it is never passed on.
function judged(name, look) {
  try {
    return look();
  } catch (e) {
    if (e instanceof Refused) throw e;
    return refuse(`${name} could not be read in a form the relay knows. ${SETTLE}`);
  }
}

export const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

const isThere = (file) => {
  try {
    return fs.lstatSync(file);
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
};
// What a path leads to, one part after the other, or null when a part is not there. A link that
// leads nowhere is there, so it throws.
function found(from, ...parts) {
  let at = from;
  let stat = null;
  for (const part of parts) {
    at = path.join(at, part);
    if (!isThere(at)) return null;
    stat = fs.statSync(at);
  }
  return { at, stat };
}

// The whole of a file with fewer than `most` bytes. What was opened has to be the file that was
// looked at, with the size it had, and one byte more is asked for than it should have.
function content({ at, stat }, most) {
  if (!stat.isFile() || stat.size >= most) odd();
  const fd = fs.openSync(at, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const now = fs.fstatSync(fd);
    if (!now.isFile() || now.dev !== stat.dev || now.ino !== stat.ino || now.size !== stat.size) odd();
    const bytes = Buffer.alloc(stat.size + 1);
    let length = 0;
    for (let n = -1; n !== 0 && length < bytes.length; length += n) n = fs.readSync(fd, bytes, length, bytes.length - length, null);
    if (length !== stat.size) odd();
    return bytes.toString("utf8", 0, length);
  } finally {
    fs.closeSync(fd);
  }
}

// Whether an object in this valid JSON text gives a key twice, at any level. A parser keeps one of
// the two, and agy's may keep the other one.
export function hasKeyTwice(text) {
  const open = [];
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\[^])*"\s*:?|[{}[\]]/g)) {
    if (token === "{" || token === "[") open.push(new Set());
    else if (token === "}" || token === "]") open.pop();
    else if (token.endsWith(":")) {
      const key = JSON.parse(token.slice(0, -1));
      if (open.at(-1).has(key)) return true;
      open.at(-1).add(key);
    }
  }
  return false;
}

// The rules one place holds. `rules` is undefined when it holds none.
function judgeRules(rules, scope) {
  if (rules === undefined) return;
  if (!isObject(rules) || !Object.keys(rules).every((name) => LISTS.includes(name))) odd();
  for (const list of Object.values(rules)) {
    if (!Array.isArray(list) || !list.every((rule) => typeof rule === "string" && RULE_RE.test(rule))) odd();
  }
  const actions = new Set((rules.allow || []).map((rule) => rule.match(RULE_RE)[1]).filter((action) => action !== "read_file"));
  if (actions.size) refuse(ruleRefusal([...actions].map((action) => `\`${action}(…)\` in \`${scope}\``)));
}
export const ruleRefusal = (rules) =>
  `agy has a permission rule that allows ${rules.join(", ")}, so a session would not be read-only. Look at that rule with \`/permissions\` in agy and remove it, or in that project's settings in the Antigravity app, ${AGAIN}`;

const only = (value, keys, says) => {
  if (!Object.keys(value).every((key) => keys.includes(key))) refuse(says);
};
// The object under a key, or an empty one when the key is not there.
const part = (value, key) => {
  if (!Object.hasOwn(value, key)) return {};
  return isObject(value[key]) ? value[key] : odd();
};

function judgeConfig(value) {
  const says = `\`${CONFIG}\` holds something else than \`plugins\` and, in \`userSettings\`, \`globalPermissionGrants\`. It may be a setting of the Antigravity app that switches off the sandbox or approves commands, so ${ANOTHER_HOST}, or look in that file for the key that is not one of these`;
  only(value, ["plugins", "userSettings"], says);
  const settings = part(value, "userSettings");
  only(settings, ["globalPermissionGrants"], says);
  judgeRules(settings.globalPermissionGrants, "shared");
}

function judgeProject(value) {
  const says = `a project in \`${PROJECTS}\` holds something else than \`id\`, \`name\`, an empty \`projectResources\` and, in \`permissionGrants\`, \`permissionGrants\`. A project of the Antigravity app can win over the session's settings, so ${ANOTHER_HOST}, or look in that folder for the file and the key`;
  only(value, ["id", "name", "projectResources", "permissionGrants"], says);
  if (Object.keys(part(value, "projectResources")).length) refuse(says);
  for (const key of ["id", "name"]) if (Object.hasOwn(value, key) && typeof value[key] !== "string") odd();
  const grants = part(value, "permissionGrants");
  only(grants, ["permissionGrants"], says);
  judgeRules(grants.permissionGrants, "project");
}

// The other keys of agy's settings are documented and run nothing. These three count in any
// upper or lower case, because it is not known that agy tells them apart.
function judgeSettings(value) {
  const named = (re) => Object.keys(value).filter((key) => re.test(key));
  for (const [key, re] of [["statusLine", /^statusLine$/iu], ["title", /^title$/iu]]) {
    if (named(re).length) refuse(`\`${key}\` in \`${SETTINGS}\` runs a command by itself, also while a review runs. Take that key out of the file, ${AGAIN}, or ${ANOTHER_HOST}`);
  }
  const rules = named(/^permissions$/iu);
  if (rules.length > 1) odd();
  if (rules.length) judgeRules(value[rules[0]], "global");
}

// Looks at everything once, and returns what was read, for a comparison in memory. `left` says how
// much time there is. It is asked between the files; one call that hangs is not cut short.
function look({ home, code, ops }, left) {
  const seen = [];
  const inTime = () => left() > 0 || refuse(FILES_LATE);
  const small = []; // the MCP files that are read, once nothing is refused by presence or size
  const json = (file) => {
    inTime();
    const text = content(file, MOST_JSON);
    seen.push([file.at, text]);
    const value = JSON.parse(text);
    return isObject(value) && !hasKeyTwice(text) ? value : odd();
  };
  // An empty folder is the same as none: agy makes its own `plugins` folder after its first start.
  const names = (dir) => {
    const all = fs.readdirSync(dir).sort();
    if (all.length) seen.push([dir, all]);
    return all;
  };

  // One folder that agy takes its customizations from, and each plugin in it.
  const customizations = (dir, where, { plugin = false } = {}) => {
    for (const [name, why] of Object.entries(plugin ? STARTED_IN_PLUGIN : STARTED)) {
      if (judged(`\`${name}\` ${where}`, () => isThere(path.join(dir, name)))) refuse(`there is \`${name}\` ${where}, and ${why}. ${NOT_NEEDED}`);
    }
    for (const name of ["mcp_config.json", ...(plugin ? ["mcp.json"] : [])]) {
      judged(`\`${name}\` ${where}`, () => {
        const file = found(dir, name);
        if (!file) return;
        const server = () => refuse(`\`${name}\` ${where} is not empty, so an MCP server may be configured there, and agy starts one by itself. The relay does not read which one it is, because such a file can hold tokens. To review with Antigravity no server may be configured for it; otherwise ${ANOTHER_HOST}`);
        if (file.stat.isFile() && file.stat.size >= SERVER_BYTES) server();
        small.push(() => judged(`\`${name}\` ${where}`, () => {
          inTime();
          const text = content(file, SERVER_BYTES).replace(/[ \t\r\n]/g, "");
          seen.push([file.at, text]);
          if (!NO_SERVER.includes(text)) server();
        }));
      });
    }
    if (plugin) return;
    judged(`the folder \`plugins\` ${where}`, () => {
      const plugins = found(dir, "plugins");
      for (const name of plugins ? names(plugins.at) : []) {
        inTime();
        const one = found(plugins.at, name) || odd();
        if (one.stat.isDirectory()) customizations(one.at, `of a plugin ${where}`, { plugin: true });
      }
    });
  };
  const within = (from, name, where) => inTime() && judged(`\`${name}\` ${where}`, () => found(from, ...name.split("/")));

  for (const [dir, where] of folders({ code, ops })) {
    for (const name of CUSTOM_FOLDERS) {
      const base = within(dir, name, where);
      if (base) customizations(base.at, where);
    }
    if (within(dir, ".gemini/config.json", where)) refuse(`there is \`.gemini/config.json\` ${where}, and it can bring environment variables and another folder of customizations. ${NOT_NEEDED}`);
  }
  const own = within(home, ".gemini/config", "in agy's own folder");
  if (own) customizations(own.at, "in agy's own folder");

  for (const read of small) read();
  judged(`\`${CONFIG}\``, () => {
    const file = found(home, ".gemini", "config", "config.json");
    if (file) judgeConfig(json(file));
  });
  judged(`\`${PROJECTS}\``, () => {
    const dir = found(home, ".gemini", "config", "projects") || odd();
    const files = names(dir.at).filter((name) => /\.json$/i.test(name));
    if (!files.includes(DEFAULT_PROJECT)) odd();
    for (const name of files) judgeProject(json(found(dir.at, name) || odd()));
  });
  judged(`\`${SETTINGS}\``, () => {
    const file = found(home, ".gemini", "antigravity-cli", "settings.json");
    if (file) judgeSettings(json(file));
  });
  return JSON.stringify(seen);
}

// The checkout, then the operational root with every folder above it up to the root of its own
// repository, each once.
function folders({ code, ops }) {
  const all = [[code, "in this repository"]];
  for (let dir = ops; dir && !samePlace(dir, code); dir = path.dirname(dir)) {
    all.push([dir, "in the operational repository"]);
    if (judged("the operational repository", () => isThere(path.join(dir, ".git"))) || dir === path.dirname(dir)) break;
  }
  return all;
}
const samePlace = (a, b) => judged("the operational repository", () => fs.realpathSync.native(a) === fs.realpathSync.native(b));

// What speaks against a read-only session: `{why}`, or `{seen}` when nothing does. `seen` is what a
// later look has to find unchanged. It holds what was read, so it never leaves the process.
// `home` is where agy has its settings, `code` the checkout, and `ops` the operational root or
// null when that is the checkout. `left` gives the milliseconds that are left for it.
export function savedState(places, left = () => Infinity) {
  try {
    return { seen: look(places, left) };
  } catch (e) {
    if (e instanceof Refused) return { why: e.message };
    throw e;
  }
}
