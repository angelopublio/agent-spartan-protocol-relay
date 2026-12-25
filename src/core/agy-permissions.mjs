// What the relay asks Antigravity CLI (`agy`) before it opens a session, and around a review.
//
// A read-only session: is it in one of the states known to be read-only? agy combines the rules of
// a session with those saved on the machine, and no argument of a session can undo a saved rule
// that lets a command leave the sandbox. One "always allow" in any project is such a rule. It also
// starts hooks, MCP servers and status lines by itself. So before a review starts, before anything
// is submitted to it, and when it is back, the relay looks at agy's version, at its files
// (agy-saved.mjs), at the lists agy gives of its rules, hooks and agents, and at the files once
// more. Neither the files nor the lists are enough alone: agy's list leaves out saved rules of a
// project, and only the list shows that the session's own deny rules are in force. agy answers all
// of this in print mode, without an agent turn. It is a check of known states, not a guarantee.
//
// A new writable session: does agy accept its arguments? Print mode refuses a model or an effort
// that agy does not have, while a session started interactively warns and opens on another model.
// The relay starts print mode with an empty stream of messages, so there is no prompt that could
// become a turn. No rule is judged there.
//
// Nothing of what agy prints, of a rule's text, of an error or of a path leaves this module: a
// refusal names a scope and an action, both from the fixed lists here, and the model and the
// effort that AGENTS.md binds. The cause of an error is not read from agy's words.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { modelArgs } from "./bindings.mjs";
import { ACTIONS, ANOTHER_HOST, FILES_LATE, LISTS, SETTLE, hasKeyTwice, isObject, ruleRefusal, savedState } from "./agy-saved.mjs";
import { AGY_DENY, homeIn, hostEnv } from "./hosts.mjs";
import { stopIfSignalled } from "./interrupt.mjs";

const CHECK_TIMEOUT_MS = 30_000;
const SCOPES = ["project", "shared", "global"];
const RULE_RE = /^([A-Za-z_]\w*)\(([^]+)\)$/;

// The versions whose files, lists and sandbox were looked at, by system. A new one is added here
// after somebody has looked at it, never by its number alone.
const EXAMINED = { darwin: ["1.6.4"] };
// Variables that may move agy's configuration or name a server for it to talk to. agy itself sets
// some of them for the commands it runs.
const MOVING = ["GEMINI_HOME", "ANTIGRAVITY_GEMINI_DIR", "ANTIGRAVITY_APP_DATA_DIR", "ANTIGRAVITY_CONFIG_REL_DIR", "JETSKI_APP_DATA_DIR", "ANTIGRAVITY_LS_ADDRESS", "ANTIGRAVITY_CSRF_TOKEN"];

// Every session of this host is checked before it is started, in the pane it will have.
export const isChecked = (kind) => kind === "agy";
// The part of a refusal that says that nothing was opened.
export const NOT_STARTED = "No session was started";

// What a command of agy answered, or null when the text is something else: not JSON, a key given
// twice, or an answer that counts a turn of the agent.
function dataOf(text) {
  try {
    const answer = JSON.parse(text);
    const turn = isObject(answer) && Object.hasOwn(answer, "num_turns") && answer.num_turns !== 0;
    return turn || hasKeyTwice(text) ? null : answer?.command?.data;
  } catch {
    return null; // the parser's message can quote the text
  }
}

// The rules by scope, or null for an answer in any other form than the one known.
function scopesOf(text) {
  const listed = dataOf(text)?.permissions;
  if (!Array.isArray(listed) || listed.length !== SCOPES.length) return null;
  const scopes = {};
  for (const entry of listed) {
    if (!isObject(entry)) return null;
    const { scope, ...lists } = entry;
    if (!SCOPES.includes(scope) || Object.hasOwn(scopes, scope)) return null;
    for (const [name, rules] of Object.entries(lists)) {
      if (!LISTS.includes(name) || !Array.isArray(rules)) return null;
      if (!rules.every((rule) => typeof rule === "string" && RULE_RE.test(rule))) return null;
    }
    scopes[scope] = lists;
  }
  return scopes;
}

// Why the rules agy listed do not make a session read-only, or null when they do.
export function judgePermissions(text) {
  const scopes = scopesOf(text);
  if (!scopes) return `agy did not list its permission rules in the form the relay knows. ${SETTLE}`;
  const denied = Object.values(scopes).flatMap((lists) => lists.deny || []);
  const missing = AGY_DENY.filter((rule) => !denied.includes(rule));
  if (missing.length) return `agy does not have the session's own rules in force: ${missing.map((r) => `\`${r}\``).join(", ")} ${missing.length > 1 ? "are" : "is"} not denied. ${SETTLE}`;
  const refused = new Set();
  for (const [scope, lists] of Object.entries(scopes)) {
    for (const rule of lists.allow || []) {
      const action = rule.match(RULE_RE)[1];
      if (action !== "read_file") refused.add(`${ACTIONS.includes(action) ? `\`${action}(…)\`` : "an unknown action"} in \`${scope}\``);
    }
  }
  return refused.size ? ruleRefusal([...refused]) : null;
}

// Why agy's list of hooks or of agents speaks against a read-only session, or null when it is empty.
export function judgeEmpty(text, name) {
  const data = dataOf(text);
  if (!isObject(data) || Object.keys(data).join() !== name || !Array.isArray(data[name])) return `agy did not list its ${name} in the form the relay knows. ${SETTLE}`;
  return data[name].length ? `agy lists ${name} of its own, which can approve what a read-only session may not do. Remove the file or the plugin that brings them if it is not needed, or ${ANOTHER_HOST}` : null;
}

// The model and the effort of a row, and the effort agy is given where that is another one.
function pairOf(binding) {
  if (!binding) return "";
  const { model, effort } = binding;
  if (effort === "none") return ` for model \`${model}\``;
  const sent = modelArgs("agy", binding).at(-1);
  return ` for model \`${model}\`, effort \`${effort}\`${sent === effort ? "" : ` (sent as \`${sent}\`)`}`;
}

const AGY_LATE = "agy did not answer in time. ";

// What agy prints for these arguments with nothing on its standard input: `{text}`, or `{why}`.
// `opening` says that the session these arguments are for has not been started. With no time left,
// agy is not started.
function askAgy({ file, cwd, env, binding }, args, { opening, limitMs = CHECK_TIMEOUT_MS, failed = null }) {
  const nothing = opening ? `${NOT_STARTED}. ` : "";
  const neutral = failed || `agy could not validate the launch arguments${pairOf(binding)}. ${nothing}Check the available combinations with \`agy models\`, or start agy once to see the error`;
  const late = { why: `${AGY_LATE}${nothing}When it is signed out, agy opens a sign-in page in the browser. Start agy once and sign in, then run the same command again` };
  if (limitMs <= 0) return late;
  try {
    const text = execFileSync(file, args, {
      cwd,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: Math.max(1, Math.min(CHECK_TIMEOUT_MS, Math.floor(limitMs))),
      killSignal: "SIGKILL", // the default one would read as an operator's stop
    });
    return { text, neutral };
  } catch (e) {
    stopIfSignalled(e);
    if (e.code === "ETIMEDOUT") return late;
    if (e.code && e.code !== "ENOBUFS") return { why: `agy could not be started. ${nothing}Look at its installation, then run the same command again` };
    return { why: neutral };
  }
}

// Says why a read-only session may not go on, or null. `limitMs` is what a round has left, when that
// is less than the check may take: one limit holds for everything here, the files too. Its clock
// is one that nobody can set back.
//
// Before each call of agy, and before the check passes, the file that is run has to be the one
// that was checked first, and still the one that a shell finds.
export function permissionRefusal(session, { opening = false, limitMs = CHECK_TIMEOUT_MS } = {}) {
  const until = performance.now() + Math.min(CHECK_TIMEOUT_MS, limitMs);
  const left = () => until - performance.now();
  const replaced = () => (identity(session.file) === session.identity && identity(agyOnPath(session.env, session.cwd)) === session.identity ? null : "agy is another file than when this session was checked first, as after an update. Run the same command again");
  const ask = (args, failed) => {
    const why = replaced();
    return why ? { why } : askAgy(session, args, { opening, limitMs: left(), failed });
  };
  const examined = EXAMINED[process.platform] || [];
  const unknown = `this agy or this system is not one the relay has examined for a read-only session, which is agy ${EXAMINED.darwin.join(" or ")} on macOS. Update the relay when a release knows it, or ${ANOTHER_HOST}`;
  if (!examined.length) return unknown;
  const version = ask(["--version"], unknown);
  if (version.why || !examined.includes(version.text.trim())) return version.why || unknown;

  // The files come before the lists, so agy is not started for a list while a server is configured.
  const places = { home: homeIn(session.env), code: session.cwd, ops: session.ops };
  const before = savedState(places, left);
  if (before.why) return before.why;
  for (const [name, judge] of [["permissions", judgePermissions], ["hooks", judgeEmpty], ["agents", judgeEmpty]]) {
    const { text, why } = ask(["-p", `/${name}`, "--output-format", "json", ...session.args]);
    const refused = why || judge(text, name);
    if (refused) return refused;
  }
  const after = savedState(places, left);
  if (after.why) return after.why;
  if (after.seen !== before.seen) return "agy's saved settings changed while the relay looked at them. Run the same command again";
  return replaced() || (left() > 0 ? null : FILES_LATE);
}

// Whether a refusal says only that the time was over, and nothing about the session.
export const ranLate = (why) => why === FILES_LATE || why.startsWith(AGY_LATE);

// Whether agy's whole output is the one event it prints when it has taken its arguments and was
// given no message: one line, a JSON object, `init`. What the event holds is not looked at.
export function onlyInit(text) {
  const line = text.replace(/\r?\n$/, "");
  if (/[\r\n]/.test(line)) return false;
  try {
    const event = JSON.parse(line);
    return isObject(event) && event.event === "init";
  } catch {
    return false;
  }
}

// Why a new writable session may not be started, or null. The arguments of the check come last,
// where they win over the same flags in the session's own.
export function launchRefusal(session, { limitMs } = {}) {
  const { text, why, neutral } = askAgy(session, [...session.args, "--input-format", "stream-json", "--output-format", "stream-json", "-p", ""], { opening: true, limitMs });
  return why || (onlyInit(text) ? null : neutral);
}

// The file a shell runs for `agy`: the first executable one on PATH.
function agyOnPath(env, cwd) {
  for (const dir of (env.PATH || "").split(path.delimiter)) {
    const file = path.resolve(cwd, dir, "agy");
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return file;
    } catch {
      /* not there, or not to be run */
    }
  }
  return null;
}

// Which file a path stands for now. An update in place changes it as well as one to another folder.
function identity(file) {
  try {
    const { dev, ino, size, mtimeMs } = fs.statSync(file);
    return [real(file), dev, ino, size, mtimeMs].join(":");
  } catch {
    return null;
  }
}

function real(file) {
  try {
    return path.isAbsolute(file) ? fs.realpathSync.native(file) : null;
  } catch {
    return null;
  }
}

// The command a pane's shell is asked with. Its answer goes to a file of the relay's own, so that
// no path is left on the screen and a narrow pane cuts nothing. For an alias or a function
// `command -v` prints something that is not an absolute path; fish hides both, so it is named. Of
// the variables that may move agy's configuration only their number is asked, never a value.
export const shellQuestion = (quotedFile) => ` printf '%s\\n' "$HOME" "$PWD" "$(command -v agy)" "$FISH_VERSION" "$(command env | command grep -cE '^(${MOVING.join("|")})=')" end > ${quotedFile}`;

// What the shell wrote, or null while it is not complete or when it is something else.
export function shellAnswer(text) {
  const lines = String(text ?? "").split("\n");
  if (lines.length !== 7 || !/^\d+$/.test(lines[4]) || lines[5] !== "end" || lines[6] !== "") return null;
  return { home: lines[0], cwd: lines[1], file: lines[2], fish: lines[3], moving: Number(lines[4]) };
}

// Whether the check and a session in that pane are the same agy: the same home folder, where its
// saved settings are, the same working folder, and the same file. Returns what the check runs, or why
// it would say nothing about the session. The paths are never part of the reason.
//
// For a read-only session none of the variables that may move agy's configuration may be set in
// that shell. They are left out for the check, because the relay may itself run inside agy.
export function sameAgy(answer, { h, repo, ops = null, readOnly = false }) {
  const env = hostEnv(h);
  if (readOnly) for (const name of MOVING) delete env[name];
  const file = agyOnPath(env, repo);
  const differs = (what) => ({ why: `the shell of the new pane ${what}, so what the relay asks agy would not hold for a session there` });
  if (!file) return { why: "agy is not on the relay's own PATH, so the relay cannot check a session of it" };
  if (!answer) return differs("did not say which agy it runs");
  if (answer.fish) return differs("is fish, which does not say whether agy is an alias or a function");
  const same = (theirs, mine) => real(theirs) !== null && real(theirs) === real(mine);
  if (!same(answer.home, homeIn(env))) return differs("has another home folder than the relay");
  if (!same(answer.cwd, repo)) return differs("is in another folder than the checkout");
  if (!same(answer.file, file)) return differs("runs another agy than the relay, or an alias or a function of that name");
  if (readOnly && answer.moving) return differs(`has a variable set that may move agy's configuration or name a server for it (${MOVING.map((name) => `\`${name}\``).join(", ")})`);
  return { file, cwd: repo, ops, env, identity: identity(file) };
}
