// A stand-in for the `herdr` CLI, and what a test needs to run the real binary against it in
// temporary repositories.
//
// The stand-in answers from files, so a test says what each agent looks like, and runs one
// shell fragment per prompt, which is what the prompted agent does. It also follows what the
// relay does: a session it starts is live from then on, a rename and a title show, and a closed
// pane is gone. Its folder also holds a `sleep` that returns at once, so the settling time costs
// nothing. Each scenario has folders of its own, so several run at a time.
//
// `agent start` also leaves its arguments, one per NUL, in `argv.<n>`. `pane run` runs the command
// as the pane's shell would. A world made with `agy` has a home folder of its own with the spartan
// skill and what agy saves there, a clock that a sleep moves on, and a stand-in for `agy` in print
// mode: it says its version, lists permission rules, hooks and agents, or prints its one `init` event
// when it is asked for a stream. As the real one, it lists what `rules` holds and says nothing of a
// rule that is only in its files. The relay takes the system for macOS there, on any machine.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { lockPath } from "../src/core/lock.mjs";
import { agentNames } from "../src/core/names.mjs";

export const BIN = fileURLToPath(new URL("../bin/spartan-relay.mjs", import.meta.url));
export const git = (dir, ...args) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
export const q = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;

export const REVIEW = "HX-002";
export const COUNTED = `${REVIEW}-implementation-review.txt`;
export const HANG = "exec /bin/sleep 30";
// A prompt that hangs, and leaves its mark only once it is being answered: from then on `script`
// may replace the folder it was read from.
export const PROMPTED_HANG = `: > "$F/prompted"; ${HANG}`;
export const TIMEOUT = `printf '{"error":{"code":"timeout","message":"timed out"}}\\n'; exit 1`;
export const answer = (verdict) => `The review.\nOne.\nTwo.\nThree.\nFour.\nSPARTAN-VERDICT: ${verdict}\n`;
export const DIALOG = "Do you want to proceed?\n❯ 1. Yes\n  2. No\n";

// A task file whose outstanding handoff is `next`, or none.
export function taskText({ handoff = "HX-001", next = REVIEW, role = "reviewer", host = "Claude Code", status = "active", number = "0042", type = "implementation", current = "implementer" } = {}) {
  const permission = ["reviewer", "arbiter"].includes(role) ? "read-only" : "writable";
  const head = `---\nstatus: ${status}\ntask_type: ${type}\ncurrent_role: ${current}\nnext_role: ${next === "none" ? "none" : role}\nhandoff_id: ${handoff}\nnext_handoff_id: ${next}\n---\n\n# Task\n\n## Next Handoff\n`;
  if (next === "none") return `${head}\nNone.\n`;
  return `${head}\n\`\`\`text\nRecommended execution (human decides):\n- Host: ${host}\n- Role: ${role}\n- Handoff: ${next}\n- Permission: ${permission}\n\`\`\`\n\n\`\`\`text\nOpen \`spartan/tasks/${number}-x.md\` (handoff ${next}).\n\nAct as ${role}. Do the round.\n\`\`\`\n`;
}
export const WRITABLE = { handoff: REVIEW, next: "HX-003", role: "implementer" };

// One committed repository, made once and copied for every scenario that needs one.
export const TEMPLATE = fs.mkdtempSync(path.join(os.tmpdir(), "spartan-relay-template-"));
after(() => fs.rmSync(TEMPLATE, { recursive: true, force: true }));
git(TEMPLATE, "init", "--template=");
fs.writeFileSync(path.join(TEMPLATE, ".gitignore"), ".spartan-relay/\nspartan/\n");
git(TEMPLATE, "add", ".gitignore");
git(TEMPLATE, "commit", "-m", "start");

export function repository(dir) {
  fs.cpSync(TEMPLATE, dir, { recursive: true });
  return dir;
}

// One temporary folder: a code repository, a private repository with one folder per project,
// and the stand-in. `external` keeps the task in the private repository; otherwise it is in the
// checkout, with nothing configured unless `configured` names the checkout itself.
export function world({ external = true, configured = external, task = {}, agy = false } = {}) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "spartan-relay-external-")));
  const code = repository(path.join(dir, "code"));
  const ops = external ? path.join(repository(path.join(dir, "private")), "project") : code;
  if (configured) git(code, "config", "--local", "spartan.opsRoot", ops);
  const w = { dir, code, ops, fake: path.join(dir, "fake"), bin: path.join(dir, "bin"), running: [] };
  w.task = path.join(ops, "spartan", "tasks", "0042-x.md");
  w.captures = path.join(ops, ".spartan-relay", "0042");
  fs.mkdirSync(path.dirname(w.task), { recursive: true });
  fs.mkdirSync(w.fake);
  fs.mkdirSync(w.bin);
  fs.writeFileSync(w.task, taskText(task));
  fs.writeFileSync(path.join(w.bin, "sleep"), '#!/bin/sh\n[ -f "$FAKE_HERDR/clock" ] && echo "$1" >> "$FAKE_HERDR/clock"\nexit 0\n', { mode: 0o755 });
  if (agy) antigravity(w);
  fs.writeFileSync(
    path.join(w.bin, "herdr"),
    `#!/bin/sh
F="$FAKE_HERDR"
printf '%s\\n' "$*" >> "$F/calls"
# Answers with successive entries of a series and then keeps repeating the last one.
series() {
  n=$(cat "$F/$1.at" 2>/dev/null || echo 1)
  [ -f "$F/$1.$((n+1))" ] && echo $((n+1)) > "$F/$1.at"
  [ -f "$F/$1.$n" ] || { printf '{}\\n'; exit 0; }
  . "$F/$1.$n"
  exit 0
}
fail() { printf '{"error":{"code":"%s","message":"%s"}}\\n' "$1" "$2"; exit 1; }

# A live agent is a file named after its pane: its name, then the rest of what herdr says of it.
load() { NAME=; REST=; { IFS= read -r NAME; IFS= read -r REST; } < "$F/agents/$1"; }
save() { printf '%s\\n%s\\n' "$2" "$3" > "$F/agents/$1"; }
holder() { for a in "$F"/agents/*; do [ -f "$a" ] || continue; load "\${a##*/}"; [ "$NAME" = "$1" ] && { HOLDER=\${a##*/}; return 0; }; done; return 1; }
# What a scenario does to them: move a name to the session of another pane, end a session, or
# put another one in a pane.
move() { holder "$1" && save "$HOLDER" "" "$REST"; load "$2"; save "$2" "$1" "$REST"; }
gone() { rm -f "$F/agents/$1"; }
pass() { echo "$1" >> "$F/clock"; } # lets that many seconds go by
rules() { cp "$1" "$F/rules"; } # what agy lists from now on
put() { save "$1" "$2" '"pane_id":"'$1'","agent":"claude","agent_status":"idle","workspace_id":"w1","cwd":"'"$PWD"'"'; }

# A pane is a file too: title, both marks, tab, folder, whether its shell is at its prompt, size.
loadpane() { { IFS= read -r LABEL; IFS= read -r HOSTMARK; IFS= read -r TITLEMARK; IFS= read -r TAB; IFS= read -r CWD; IFS= read -r PROMPT; IFS= read -r W; IFS= read -r H; } < "$F/panes/$1"; }
retitle() { loadpane "$1"; LABEL="$2"; savepane "$1"; }
savepane() { printf '%s\\n' "$LABEL" "$HOSTMARK" "$TITLEMARK" "$TAB" "$CWD" "$PROMPT" "$W" "$H" > "$F/panes/$1"; }
newpane() {
  id=9; while [ -f "$F/panes/w1:p$id" ] || [ -f "$F/used.$id" ]; do id=$((id+1)); done
  : > "$F/used.$id"; LABEL=; HOSTMARK=; TITLEMARK=; CWD="$PWD"; PROMPT=yes; savepane "w1:p$id"
}
eachpane() { SEP=; for f in "$F"/panes/*; do [ -f "$f" ] || continue; P=\${f##*/}; loadpane "$P"; "$1" "$2"; done; }
listpane() {
  printf '%s{"pane_id":"%s","tab_id":"%s","workspace_id":"w1","cwd":"%s"' "$SEP" "$P" "$TAB" "$CWD"; SEP=,
  [ -n "$LABEL" ] && printf ',"label":"%s"' "$LABEL"
  [ -n "$HOSTMARK$TITLEMARK" ] && printf ',"tokens":{"spartan-relay-host":"%s","spartan-relay-title":"%s"}' "$HOSTMARK" "$TITLEMARK"
  printf '}'
}
eachagent() {
  printf '['; SEP=
  for a in "$F"/agents/*; do
    [ -f "$a" ] || continue; load "\${a##*/}"
    printf '%s{' "$SEP"; [ -n "$NAME" ] && printf '"name":"%s",' "$NAME"; printf '%s}' "$REST"; SEP=,
  done
  printf ']'
}
layoutpane() { [ "$TAB" = "$1" ] || return 0; printf '%s{"pane_id":"%s","rect":{"width":%s,"height":%s}}' "$SEP" "$P" "$W" "$H"; SEP=,; }
ourtab() { [ "$TAB" = t9 ] && FOUND=yes; return 0; }

# What the scenario does at the n-th call of a kind, before that call is answered.
KEY="$1-$2"; case "$*" in *recent-unwrapped*) KEY=output ;; esac
C=0; [ -f "$F/count.$KEY" ] && read -r C < "$F/count.$KEY"; C=$((C+1)); echo $C > "$F/count.$KEY"
[ -f "$F/at.$KEY.$C" ] && . "$F/at.$KEY.$C"

case "$1 $2" in
  "api snapshot")
    [ -f "$F/snapshot.1" ] && series snapshot
    AGENTS=
    if [ -f "$F/started" ] && [ -f "$F/opened.1" ]; then AGENTS=$( ( series opened ) ) || { printf '%s\\n' "$AGENTS"; exit 1; }; fi
    printf '{"result":{"snapshot":{"agents":'
    if [ -n "$AGENTS" ]; then printf '%s' "$AGENTS"; else eachagent; fi
    printf ',"panes":['; eachpane listpane; printf ']}}}\\n' ;;
  "agent start")
    if holder "$3"; then fail agent_name_taken "the name is taken"; fi
    if [ -f "$F/agents/$7" ]; then fail agent_pane_busy "an agent runs in the pane"; fi
    : > "$F/started"
    printf '%s\\0' "$@" > "$F/argv.$C"
    if [ -f "$F/start.1" ]; then ANSWER=$( ( series start ) ); OK=$?; else ANSWER='{}'; OK=0; fi
    case "$OK$ANSWER" in 0*|*agent_not_ready*) save "$7" "$3" '"pane_id":"'$7'","agent":"'$5'","agent_status":"idle","workspace_id":"w1","cwd":"'"$PWD"'"' ;; esac
    printf '%s\\n' "$ANSWER"; exit $OK ;;
  "agent rename")
    load "$3"; new="$4"; [ "$new" = --clear ] && new=
    keep="$REST"; if [ -n "$new" ] && holder "$new"; then fail agent_name_taken "the name is taken"; fi
    save "$3" "$new" "$keep"; printf '{}\\n' ;;
  "agent get") series get ;;
  "agent wait") series wait ;;
  "agent prompt") series prompt ;;
  "agent read")
    case "$*" in
      *recent-unwrapped*) cat "$F/output" ;;
      *)
        [ -f "$F/screen-$3.1" ] && series "screen-$3"
        [ -f "$F/screen-$3" ] && { cat "$F/screen-$3"; exit 0; }
        [ -f "$F/screen.1" ] && series screen ;;
    esac ;;
  "pane close") ( series close ) || exit 1; rm -f "$F/agents/$3" "$F/panes/$3" ;;
  "pane layout") loadpane "$4"; printf '{"result":{"layout":{"panes":['; eachpane layoutpane "$TAB"; printf ']}}}\\n' ;;
  "pane process-info")
    loadpane "$4"; PID=1; if [ "$PROMPT" != yes ] || [ -f "$F/agents/$4" ]; then PID=2; fi
    printf '{"result":{"process_info":{"shell_pid":1,"foreground_processes":[{"pid":%s}]}}}\\n' $PID ;;
  "pane run") ( eval "$4" ) ;;
  "pane rename") loadpane "$3"; LABEL="$4"; savepane "$3"; printf '{}\\n' ;;
  "pane report-metadata")
    loadpane "$3"; P="$3"
    for a in "$@"; do case "$a" in spartan-relay-host=*) HOSTMARK=\${a#*=} ;; spartan-relay-title=*) TITLEMARK=\${a#*=} ;; esac; done
    savepane "$P"; printf '{}\\n' ;;
  "pane split")
    loadpane "$3"; case "$*" in *"direction right"*) W=$((W/2)) ;; *) H=$((H/2)) ;; esac; savepane "$3"
    newpane; printf '{"result":{"pane":{"pane_id":"w1:p%s"}}}\\n' $id ;;
  "tab list") FOUND=; eachpane ourtab; [ -n "$FOUND" ] && printf '{"result":{"tabs":[{"tab_id":"t9","label":"sp-0042"}]}}\\n' || printf '{"result":{"tabs":[]}}\\n' ;;
  "tab create") TAB=t9; W=200; H=48; newpane; printf '{"result":{"root_pane":{"pane_id":"w1:p%s"}}}\\n' $id ;;
  *) printf '{}\\n' ;;
esac
exit 0
`,
    { mode: 0o755 },
  );
  return w;
}

// The five rules a read-only session of its own brings, and one answer of `agy -p "/permissions"`.
export const DENIED = ["write_file(*)", "mcp(*)", "read_url(*)", "execute_url(*)", "download_url(*)"];
export const permissions = (scopes) => JSON.stringify({ command: { data: { permissions: scopes } } });
export const RULES = permissions([{ scope: "project" }, { scope: "shared" }, { scope: "global", allow: ["read_file(/path/to/skill)"], deny: DENIED }]);

// One answer of `/hooks` or `/agents`, and what agy saves on a machine where nobody saved anything.
export const listed = (name, entries = []) => JSON.stringify({ status: "SUCCESS", num_turns: 0, command: { name, data: { [name]: entries } } });
export const PROJECT = "config/projects/default-cli-project.json";
export const SAVED = {
  "antigravity-cli/settings.json": '{"model":"Gemini Neon (High)","trustedWorkspaces":["/path/to/code"]}',
  "config/config.json": '{"plugins":{},"userSettings":{"globalPermissionGrants":{}}}',
  [PROJECT]: '{"id":"default-cli-project","name":"Default","projectResources":{}}',
  "config/mcp_config.json": "",
};
export function saveIn(folder, files) {
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
    fs.writeFileSync(path.join(folder, name), text);
  }
}

// What agy prints when it has taken its arguments and gets no message.
export const INIT = '{"event":"init","conversation_id":"c","init":{"cwd":"/path/to/code","tools":["run_command"],"permission_mode":"request-review"}}';

// What a world needs for Antigravity: see the top of this file.
function antigravity(w) {
  w.home = path.join(w.dir, "home");
  w.skill = path.join(w.home, ".agents", "skills", "spartan");
  fs.mkdirSync(w.skill, { recursive: true });
  fs.writeFileSync(path.join(w.skill, "SKILL.md"), "---\nname: spartan\n---\n");
  saveIn(path.join(w.home, ".gemini"), SAVED);
  fs.writeFileSync(
    path.join(w.bin, "agy"),
    `#!/bin/sh
F="$FAKE_HERDR"
rules() { cp "$1" "$F/rules"; }
pass() { echo "$1" >> "$F/clock"; }
# The version and the two other lists are counted and noted apart from the rules and the arguments.
KEY=agy; SAYS="agy $1 $2"
case "$1 $2" in --version*) KEY=agy-version ;; "-p /hooks") KEY=agy-hooks ;; "-p /agents") KEY=agy-agents ;; esac
[ "$KEY" = agy ] || SAYS="asks agy $1 $2"
C=0; [ -f "$F/count.$KEY" ] && read -r C < "$F/count.$KEY"; C=$((C+1)); echo $C > "$F/count.$KEY"
echo "$SAYS" >> "$F/calls"
[ "$KEY" = agy ] && { printf '%s\\0' "$PWD" "$HOME" "$@" > "$F/check.$C"; cat > "$F/stdin.$C"; }
env | grep -E '^(GEMINI_HOME|ANTIGRAVITY_|JETSKI_)' >> "$F/moving"
[ -f "$F/at.$KEY.$C" ] && . "$F/at.$KEY.$C"
[ "$KEY" = agy ] || { cat "$F/$KEY"; exit; }
case " $* " in *" --output-format stream-json "*) printf '%s\\n' ${q(INIT)} ;; *) cat "$F/rules" ;; esac
`,
    { mode: 0o755 },
  );
  const clock = path.join(w.dir, "clock.mjs");
  fs.writeFileSync(
    clock,
    `import fs from "node:fs";
import "node:os"; // loaded before the platform is replaced: Node 20 and 22 choose the temporary folder by it then
const system = process.env.FAKE_HERDR + "/system";
Object.defineProperty(process, "platform", { value: fs.existsSync(system) ? fs.readFileSync(system, "utf8") : "darwin" });
const slept = () => {
  let slept = 0;
  try {
    slept = fs.readFileSync(process.env.FAKE_HERDR + "/clock", "utf8").split("\\n").reduce((sum, s) => sum + Number(s), 0);
  } catch {}
  return slept * 1000;
};
const now = Date.now;
Date.now = () => now() + slept();
const tick = performance.now.bind(performance);
performance.now = () => tick() + slept();
`,
  );
  w.env = { HOME: w.home, NODE_OPTIONS: `--import ${new URL(`file://${clock}`).href}` };
}
// The arguments one call was given: the n-th session started, or the n-th check of agy.
const nulls = (file) => fs.readFileSync(file, "utf8").split("\0").slice(0, -1);
export const argvOf = (w, n = 1) => {
  const all = nulls(path.join(w.fake, `argv.${n}`));
  return all.slice(all.indexOf("--") + 1);
};
export const checkOf = (w, n = 1) => {
  const [cwd, home, ...args] = nulls(path.join(w.fake, `check.${n}`));
  return { cwd, home, args, stdin: fs.readFileSync(path.join(w.fake, `stdin.${n}`), "utf8") };
};

export const say = (json) => `printf '%s\\n' ${q(JSON.stringify(json))}`;
export const status = (agent_status) => say({ result: { agent: { agent_status } } });
export const listing = (agents) => say(agents);
export const snapshotOf = (agents) => say({ result: { snapshot: { agents, panes: [] } } });
export const becomes = (w, spec) => {
  const file = path.join(w.dir, `task-${Math.random().toString(36).slice(2)}`);
  fs.writeFileSync(file, taskText(spec));
  return `cp ${q(file)} ${q(w.task)}`;
};
export const session = (w, over = {}) => ({ name: agentNames("sp", over.checkout || w.code, "0042").for("implementer"), pane_id: "w1:p2", agent: "claude", agent_status: "idle", workspace_id: "w1", cwd: over.checkout || w.code, ...over });

// A prompt is what the agent does before it reports that it is done; `raw` is the whole answer.
export const raw = (text) => ({ raw: text });

// What the stand-in answers from now on. Every series starts again. `agents` and `panes` are what
// is there at first; an agent's pane needs no entry of its own. `snapshots` replaces the whole
// answer about both, and `opened` the agents in it once one was started. A screen given as an array is a series of readings,
// and `screen` is what an agent without a screen of its own shows. `rules`, `hooks` and `custom` are what
// agy lists of rules, hooks and agents, `version` what it calls itself, and `system` the one the relay sees. `at` maps a call and
// its number, such as "agent-prompt.2", to what happens right before it is answered.
export function script(w, { prompts = [], agents = null, panes = [], at = {}, snapshots = [], starts = [], opened = [], gets = [status("done")], waits = [], closes = [], output = answer("APPROVED"), screens = {}, screen = [], rules = RULES, version = "1.6.4\n", hooks = listed("hooks"), custom = listed("agents"), system = "darwin" } = {}) {
  fs.rmSync(w.fake, { recursive: true, force: true });
  for (const dir of ["", "agents", "panes"]) fs.mkdirSync(path.join(w.fake, dir));
  const live = agents || [session(w)];
  for (const { name, ...rest } of live) fs.writeFileSync(path.join(w.fake, "agents", rest.pane_id), `${name || ""}\n${JSON.stringify(rest).slice(1, -1)}\n`);
  for (const p of [...live.map((a) => ({ pane_id: a.pane_id })), ...panes]) {
    const { label = "", host = "", title = "", tab = "t1", cwd = w.code, prompt = "yes", width = 200, height = 48 } = p;
    fs.writeFileSync(path.join(w.fake, "panes", p.pane_id), `${[label, host, title, tab, cwd, prompt, width, height].join("\n")}\n`);
  }
  for (const [call, does] of Object.entries(at)) fs.writeFileSync(path.join(w.fake, `at.${call}`), `${does}\n`);
  const series = (name, entries) => entries.forEach((text, i) => fs.writeFileSync(path.join(w.fake, `${name}.${i + 1}`), `${text}\n`));
  series("prompt", prompts.map((p) => p.raw ?? `${p}\n${status("done")}`));
  series("snapshot", snapshots);
  series("start", starts);
  series("opened", opened);
  series("get", gets);
  series("wait", waits);
  series("close", closes);
  series("screen", [screen].flat().map(drawn));
  if (w.home) for (const [name, text] of [["clock", "0\n"], ["rules", rules], ["agy-version", version], ["agy-hooks", hooks], ["agy-agents", custom], ["system", system]]) fs.writeFileSync(path.join(w.fake, name), text);
  fs.writeFileSync(path.join(w.fake, "output"), output);
  fs.writeFileSync(path.join(w.fake, "calls"), "");
  for (const [name, text] of Object.entries(screens)) {
    if (Array.isArray(text)) series(`screen-${name}`, text.map(drawn));
    else fs.writeFileSync(path.join(w.fake, `screen-${name}`), text);
  }
}
const drawn = (text) => (text === null ? UNREADABLE : `printf '%s' ${q(text)}`);
export const failure = (code, message) => `printf '%s\\n' ${q(JSON.stringify({ error: { code, message } }))}; exit 1`;
export const UNREADABLE = failure("agent_read_failed", "no screen");

export function environment(w, fake = w.fake) {
  const env = { ...process.env, ...w.env, PATH: `${w.bin}:${process.env.PATH}`, FAKE_HERDR: fake, HERDR_ENV: "1", HERDR_WORKSPACE_ID: "w1", XDG_CONFIG_HOME: w.dir };
  delete env.HERDR_PANE_ID;
  if (w.here) env.HERDR_PANE_ID = w.here; // the pane the relay runs in
  return env;
}

export const callsOf = (w) => fs.readFileSync(path.join(w.fake, "calls"), "utf8");

export async function relay(w, { cwd = w.code, task = w.task, args = [], ...behaviour } = {}) {
  script(w, behaviour);
  const child = spawn(process.execPath, [BIN, task, ...args], { cwd, env: environment(w), stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  const status = await new Promise((resolve) => child.on("close", resolve));
  return { status, out, calls: callsOf(w) };
}

// The binary in its own process group, so a signal reaches the child it is blocked in.
export function start(w, { cwd = w.code, task = w.task, ...behaviour } = {}) {
  script(w, behaviour);
  const child = spawn(process.execPath, [BIN, task], { cwd, detached: true, env: environment(w), stdio: ["ignore", "pipe", "pipe"] });
  const run = { child, out: "" };
  child.stdout.on("data", (d) => (run.out += d));
  child.stderr.on("data", (d) => (run.out += d));
  run.ended = new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal })));
  run.stop = (signal) => {
    process.kill(-child.pid, signal);
    return run.ended;
  };
  w.running.push(child);
  return run;
}

export async function until(what, ready) {
  for (let left = 30_000; left > 0; left -= 25) {
    if (ready()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
}

export const lockOf = (w, ops = w.ops) => lockPath(ops, "0042");
export const lockText = (w) => (fs.existsSync(lockOf(w)) ? fs.readFileSync(lockOf(w), "utf8") : null);
export const roundOf = (w) => JSON.parse(lockText(w)).round;
export const captureNames = (w) => (fs.existsSync(w.captures) ? fs.readdirSync(w.captures).sort() : []);
export const keep = (w, name, text = answer("CHANGES_REQUESTED")) => {
  fs.mkdirSync(w.captures, { recursive: true });
  fs.writeFileSync(path.join(w.captures, name), text);
};
export const DEAD_PID = spawnSync(process.execPath, ["-e", ""]).pid;

// The lock a run of this checkout left behind with a round out.
export function leaveLock(w, round, over = {}) {
  const file = lockOf(w);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const full = round && { role: null, readOnly: false, persists: false, capture: null, agent: session(w).name, pane: "w1:p2", ...round };
  fs.writeFileSync(file, JSON.stringify({ token: "left", opsRoot: w.ops, taskNo: "0042", task: "spartan/tasks/0042-x.md", codeRoot: w.code, pid: DEAD_PID, startedAt: "2026-01-01T00:00:00.000Z", round: full, ...over }));
  return lockText(w);
}

export function assertNoAgent(res) {
  assert.doesNotMatch(res.calls, /^(agent start|agent prompt|pane split|tab create)/m, res.out);
}
export function assertStop(res, says) {
  assert.equal(res.status, 2, res.out);
  assert.match(res.out, says);
}
export function assertRefused(res, says) {
  assertStop(res, says);
  assertNoAgent(res);
}

const scenarios = [];
export function runScenarios(what) {
  describe(what, { concurrency: 4 }, () => {
    for (const [name, body] of scenarios) test(name, body);
  });
}
export function scenario(name, body) {
  scenarios.push([name, async () => {
    const worlds = [];
    try {
      await body((opts) => {
        const w = world(opts);
        worlds.push(w);
        return w;
      });
    } finally {
      for (const w of worlds) {
        for (const child of w.running) {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            /* already gone */
          }
        }
        fs.rmSync(w.dir, { recursive: true, force: true });
      }
    }
  }]);
}

export const DONE = { handoff: REVIEW, next: "none", status: "completed" };
export const HX3_DONE = { handoff: "HX-003", next: "none", status: "completed" };
// One writable round on a producer the relay opens itself.
export const producerOf = (w) => agentNames("sp", w.code, "0042").for("implementer");
export const opening = (w, agent_status = "idle", over = {}) => listing([session(w, { name: producerOf(w), pane_id: "w1:p9", agent_status, ...over })]);
export const NOT_READY = failure("agent_not_ready", "agent needs attention");
export const TYPES = /^(?:agent prompt|agent send-keys|agent send-text|pane send-keys|pane send-text|pane run)\b/;
export const typed = (res) => res.calls.split("\n").filter((l) => TYPES.test(l));
export const notified = (res) => res.calls.split("\n").filter((l) => l.startsWith("notification show"));
// How often the new session's screen was read before anything was typed.
export const readsBefore = (w, res) => {
  const lines = res.calls.split("\n");
  const first = lines.findIndex((l) => TYPES.test(l));
  return lines.slice(0, first < 0 ? lines.length : first).filter((l) => l.startsWith(`agent read ${producerOf(w)} `)).length;
};
