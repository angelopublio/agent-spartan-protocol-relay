// Runs whose task lives outside the checkout, and the run lock, end to end: the real binary in
// temporary repositories against a stand-in for the `herdr` CLI.
//
// The stand-in answers from files, so a test says what each agent looks like, and runs one
// shell fragment per prompt, which is what the prompted agent does. Its folder also holds a
// `sleep` that returns at once, so the settling time costs nothing. Each scenario has folders of
// its own, so several run at a time.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { lockPath } from "../src/core/lock.mjs";
import { agentNames } from "../src/core/names.mjs";

const BIN = fileURLToPath(new URL("../bin/spartan-relay.mjs", import.meta.url));
const ACTION = fileURLToPath(new URL("../adapters/herdr/actions/run-relay.mjs", import.meta.url));
const git = (dir, ...args) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const q = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;

const REVIEW = "HX-002";
const COUNTED = `${REVIEW}-implementation-review.txt`;
const HANG = "exec /bin/sleep 30";
const TIMEOUT = `printf '{"error":{"code":"timeout","message":"timed out"}}\\n'; exit 1`;
const answer = (verdict) => `The review.\nOne.\nTwo.\nThree.\nFour.\nSPARTAN-VERDICT: ${verdict}\n`;
const DIALOG = "Do you want to proceed?\n❯ 1. Yes\n  2. No\n";

// A task file whose outstanding handoff is `next`, or none.
function taskText({ handoff = "HX-001", next = REVIEW, role = "reviewer", host = "Claude Code", status = "active", number = "0042" } = {}) {
  const permission = ["reviewer", "arbiter"].includes(role) ? "read-only" : "writable";
  const head = `---\nstatus: ${status}\ntask_type: implementation\ncurrent_role: implementer\nnext_role: ${next === "none" ? "none" : role}\nhandoff_id: ${handoff}\nnext_handoff_id: ${next}\n---\n\n# Task\n\n## Next Handoff\n`;
  if (next === "none") return `${head}\nNone.\n`;
  return `${head}\n\`\`\`text\nRecommended execution (human decides):\n- Host: ${host}\n- Role: ${role}\n- Handoff: ${next}\n- Permission: ${permission}\n\`\`\`\n\n\`\`\`text\nOpen \`spartan/tasks/${number}-x.md\` (handoff ${next}).\n\nAct as ${role}. Do the round.\n\`\`\`\n`;
}
const WRITABLE = { handoff: REVIEW, next: "HX-003", role: "implementer" };

// One committed repository, made once and copied for every scenario that needs one.
const TEMPLATE = fs.mkdtempSync(path.join(os.tmpdir(), "spartan-relay-template-"));
after(() => fs.rmSync(TEMPLATE, { recursive: true, force: true }));
git(TEMPLATE, "init", "--template=");
fs.writeFileSync(path.join(TEMPLATE, ".gitignore"), ".spartan-relay/\nspartan/\n");
git(TEMPLATE, "add", ".gitignore");
git(TEMPLATE, "commit", "-m", "start");

function repository(dir) {
  fs.cpSync(TEMPLATE, dir, { recursive: true });
  return dir;
}

// One temporary folder: a code repository, a private repository with one folder per project,
// and the stand-in. `external` keeps the task in the private repository; otherwise it is in the
// checkout, with nothing configured unless `configured` names the checkout itself.
function world({ external = true, configured = external, task = {} } = {}) {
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
  fs.writeFileSync(path.join(w.bin, "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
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
case "$1 $2" in
  "agent list") series list ;;
  "agent get") series get ;;
  "agent wait") series wait ;;
  "agent prompt") : > "$F/prompted"; series prompt ;;
  "pane close") series close ;;
  "agent read")
    case "$*" in
      *recent-unwrapped*) cat "$F/output" ;;
      *) [ -f "$F/screen-$3" ] && cat "$F/screen-$3" ;;
    esac ;;
  "tab create") printf '{"result":{"root_pane":{"pane_id":"w1:p9"}}}\\n' ;;
  *) printf '{}\\n' ;;
esac
exit 0
`,
    { mode: 0o755 },
  );
  return w;
}

const say = (json) => `printf '%s\\n' ${q(JSON.stringify(json))}`;
const status = (agent_status) => say({ result: { agent: { agent_status } } });
const listing = (agents) => say({ result: { agents } });
const becomes = (w, spec) => {
  const file = path.join(w.dir, `task-${Math.random().toString(36).slice(2)}`);
  fs.writeFileSync(file, taskText(spec));
  return `cp ${q(file)} ${q(w.task)}`;
};
const session = (w, over = {}) => ({ name: agentNames("sp", over.checkout || w.code, "0042").for("owner"), pane_id: "w1:p2", agent: "claude", agent_status: "idle", workspace_id: "w1", cwd: over.checkout || w.code, ...over });

// A prompt is what the agent does before it reports that it is done; `raw` is the whole answer.
const raw = (text) => ({ raw: text });

// What the stand-in answers from now on. Every series starts again.
function script(w, { prompts = [], agents = null, lists = null, gets = [status("done")], waits = [], closes = [], output = answer("APPROVED"), screens = {} } = {}) {
  fs.rmSync(w.fake, { recursive: true, force: true });
  fs.mkdirSync(w.fake);
  const series = (name, entries) => entries.forEach((text, i) => fs.writeFileSync(path.join(w.fake, `${name}.${i + 1}`), `${text}\n`));
  series("prompt", prompts.map((p) => p.raw ?? `${p}\n${status("done")}`));
  series("list", lists || [listing(agents || [session(w)])]);
  series("get", gets);
  series("wait", waits);
  series("close", closes);
  fs.writeFileSync(path.join(w.fake, "output"), output);
  fs.writeFileSync(path.join(w.fake, "calls"), "");
  for (const [name, text] of Object.entries(screens)) fs.writeFileSync(path.join(w.fake, `screen-${name}`), text);
}

function environment(w, fake = w.fake) {
  const env = { ...process.env, PATH: `${w.bin}:${process.env.PATH}`, FAKE_HERDR: fake, HERDR_ENV: "1", HERDR_WORKSPACE_ID: "w1", XDG_CONFIG_HOME: w.dir };
  delete env.HERDR_PANE_ID;
  return env;
}

const callsOf = (w) => fs.readFileSync(path.join(w.fake, "calls"), "utf8");

async function relay(w, { cwd = w.code, task = w.task, args = [], ...behaviour } = {}) {
  script(w, behaviour);
  const child = spawn(process.execPath, [BIN, task, ...args], { cwd, env: environment(w), stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  const status = await new Promise((resolve) => child.on("close", resolve));
  return { status, out, calls: callsOf(w) };
}

// The binary in its own process group, so a signal reaches the child it is blocked in.
function start(w, { cwd = w.code, task = w.task, ...behaviour } = {}) {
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

async function until(what, ready) {
  for (let left = 30_000; left > 0; left -= 25) {
    if (ready()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const lockOf = (w, ops = w.ops) => lockPath(ops, "0042");
const lockText = (w) => (fs.existsSync(lockOf(w)) ? fs.readFileSync(lockOf(w), "utf8") : null);
const roundOf = (w) => JSON.parse(lockText(w)).round;
const captureNames = (w) => (fs.existsSync(w.captures) ? fs.readdirSync(w.captures).sort() : []);
const keep = (w, name, text = answer("CHANGES_REQUESTED")) => {
  fs.mkdirSync(w.captures, { recursive: true });
  fs.writeFileSync(path.join(w.captures, name), text);
};
const DEAD_PID = spawnSync(process.execPath, ["-e", ""]).pid;

// The lock a run of this checkout left behind with a round out.
function leaveLock(w, round, over = {}) {
  const file = lockOf(w);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const full = round && { role: null, readOnly: false, persists: false, capture: null, agent: session(w).name, pane: "w1:p2", ...round };
  fs.writeFileSync(file, JSON.stringify({ token: "left", opsRoot: w.ops, taskNo: "0042", task: "spartan/tasks/0042-x.md", codeRoot: w.code, pid: DEAD_PID, startedAt: "2026-01-01T00:00:00.000Z", round: full, ...over }));
  return lockText(w);
}

function assertNoAgent(res) {
  assert.doesNotMatch(res.calls, /^(agent start|agent prompt|pane split|tab create)/m, res.out);
}
function assertStop(res, says) {
  assert.equal(res.status, 2, res.out);
  assert.match(res.out, says);
}
function assertRefused(res, says) {
  assertStop(res, says);
  assertNoAgent(res);
}

const scenarios = [];
function scenario(name, body) {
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

const DONE = { handoff: REVIEW, next: "none", status: "completed" };

scenario("a run in a linked worktree works there, and keeps the task and its captures in the other repository", async (make) => {
  const w = make();
  const worktree = path.join(w.dir, "elsewhere", "worktree");
  git(w.code, "worktree", "add", worktree);
  const res = await relay(w, { cwd: worktree, agents: [session(w, { checkout: worktree })], prompts: [":", becomes(w, DONE)] });
  assert.equal(res.status, 0, res.out);
  assert.match(res.calls, new RegExp(`^tab create .*--cwd ${worktree} `, "m"));
  assert.match(res.calls, new RegExp(`^agent start sp-\\w+-0042-reviewer --kind claude .*--add-dir ${w.ops}`, "m"));

  const prompts = res.calls.split(/^(?=agent )/m).filter((c) => c.startsWith("agent prompt"));
  assert.equal(prompts.length, 2);
  for (const p of prompts) assert.ok(p.includes(`Paths under \`spartan/\` and \`.spartan-relay/\` are relative to the operational root: \`${w.ops}\`.`), p);
  assert.match(prompts[0], /SPARTAN-VERDICT: followed by that verdict\. --wait/); // still the last thing the reviewer reads
  assert.match(prompts[1], new RegExp(`output is in \`\\.spartan-relay/0042/${COUNTED}\``));

  assert.deepEqual(captureNames(w), [COUNTED]);
  assert.ok(res.out.includes(`captured in ${path.join(w.captures, COUNTED)}`), res.out);
  assert.equal(git(worktree, "status", "--porcelain", "--ignored"), "");
  assert.equal(git(w.code, "status", "--porcelain", "--ignored"), "");
  assert.equal(lockText(w), null);
});

scenario("every root that is not valid stops the run before any agent is opened", async (make) => {
  const w = make();
  const set = (value) => git(w.code, "config", "--local", "spartan.opsRoot", value);
  const plain = path.join(w.dir, "plain");
  fs.mkdirSync(plain);
  const tasks = path.dirname(w.task);
  const nested = path.join(tasks, "old", "0042-x.md");
  const elsewhere = path.join(w.dir, "private", "spartan", "tasks", "0042-x.md");
  const outside = path.join(w.dir, "0043-out.md");
  for (const file of [nested, elsewhere, outside]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, taskText());
  }
  fs.symlinkSync(outside, path.join(tasks, "0043-link.md"));

  assertRefused(await relay(w, { task: nested }), /is not directly under/);
  assertRefused(await relay(w, { task: elsewhere }), /is not directly under/);
  assertRefused(await relay(w, { task: path.join(tasks, "0043-link.md") }), /is not directly under/);

  // The checkout holds the same task, and is still never used in the setting's place.
  const local = path.join(w.code, "spartan", "tasks", "0042-x.md");
  fs.mkdirSync(path.dirname(local), { recursive: true });
  fs.writeFileSync(local, taskText());
  for (const [value, says] of [[path.join(w.dir, "absent"), /not an existing folder/], [plain, /not inside a Git work tree/], ["../private/project", /not an absolute path/]]) {
    set(value);
    for (const task of [w.task, local]) assertRefused(await relay(w, { task }), says);
  }
  set(w.ops);
  git(w.code, "config", "--local", "--add", "spartan.opsRoot", w.code);
  assertRefused(await relay(w), /has 2 values/);

  git(w.code, "config", "--local", "--unset-all", "spartan.opsRoot");
  assertRefused(await relay(w), /belongs to the Git repository .*private, not to .*code/);
  fs.rmSync(path.dirname(local), { recursive: true });
  const sub = path.join(w.code, "sub", "spartan", "tasks", "0042-x.md");
  fs.mkdirSync(path.dirname(sub), { recursive: true });
  fs.writeFileSync(sub, taskText());
  assertRefused(await relay(w, { task: sub }), /has no spartan\/tasks\/ and spartan\.opsRoot is not set/);

  // A setting that reaches the folder through a link works.
  const link = path.join(w.dir, "link");
  fs.symlinkSync(w.ops, link);
  set(link);
  const linked = await relay(w, { prompts: [":", becomes(w, DONE)], task: path.join(link, "spartan", "tasks", "0042-x.md") });
  assert.equal(linked.status, 0, linked.out);
});

for (const [what, external] of [["another repository", true], ["the main checkout itself", false]]) {
  scenario(`a second run of one task from another worktree is refused when the tasks are in ${what}`, async (make) => {
    for (const mainFirst of [true, false]) {
      const w = make({ external, configured: true, task: WRITABLE });
      const worktree = path.join(w.dir, "worktree");
      git(w.code, "worktree", "add", worktree);
      const [first, second] = mainFirst ? [w.code, worktree] : [worktree, w.code];
      const agents = [session(w, { checkout: first }), session(w, { checkout: second, pane_id: "w1:p3" })];
      const run = start(w, { cwd: first, agents, prompts: [raw(HANG)] });
      await until("the first run's prompt", () => fs.existsSync(path.join(w.fake, "prompted")));
      const before = lockText(w);
      const res = await relay(w, { cwd: second, agents });
      assertRefused(res, /locked by a run from another checkout/);
      assert.ok(res.out.includes(`${first} (process ${run.child.pid}`), res.out);
      assert.ok(res.out.includes(`delete ${lockOf(w)}`), res.out);
      assert.equal(lockText(w), before);

      // A run from the same checkout is refused too while the first one lives.
      assertRefused(await relay(w, { cwd: first, agents }), /locked by another run from this checkout/);
      await run.stop("SIGKILL");
      // And the other checkout is refused even once that process is gone.
      assertRefused(await relay(w, { cwd: second, agents }), /locked by a run from another checkout.*no longer running/);
    }
  });
}

scenario("two projects in one repository run the same task number without touching each other", async (make) => {
  const w = make({ task: WRITABLE });
  keep(w, COUNTED);
  const code = repository(path.join(w.dir, "code-b"));
  const ops = path.join(w.dir, "private", "project-b");
  const b = { ...w, code, ops, fake: path.join(w.dir, "fake-b"), task: path.join(ops, "spartan", "tasks", "0042-x.md"), captures: path.join(ops, ".spartan-relay", "0042") };
  fs.mkdirSync(path.dirname(b.task), { recursive: true });
  fs.writeFileSync(b.task, taskText());
  git(code, "config", "--local", "spartan.opsRoot", ops);

  start(w, { prompts: [raw(HANG)] });
  await until("the first project's prompt", () => fs.existsSync(path.join(w.fake, "prompted")));
  const held = lockText(w);
  const res = await relay(b, { prompts: [":", becomes(b, DONE)] });
  assert.equal(res.status, 0, res.out);
  assert.match(res.out, /review 1 of 3; captured so far: none/);
  assert.deepEqual(captureNames(b), [COUNTED]);
  assert.equal(fs.readFileSync(path.join(w.captures, COUNTED), "utf8"), answer("CHANGES_REQUESTED"));
  assert.equal(lockText(w), held);
});

for (const external of [true, false]) {
  scenario(`a read-only round that changes anything stops the run (${external ? "tasks elsewhere" : "nothing configured"})`, async (make) => {
    for (const [act, says, prepare] of [
      [(w) => `echo x >> ${q(w.task)}`, /changed the task file; inspect pane/],
      [(w) => `echo x > ${q(path.join(w.captures, "HX-009-implementation-review.txt"))}`, /changed the task's captures; inspect pane/],
      [(w) => `rm ${q(path.join(w.captures, "HX-001-plan-review.txt"))}`, /changed the task's captures; inspect pane/],
      // The links stay as they are; only what they lead to changes, where Git does not look.
      [(w) => `echo x >> ${q(path.join(w.linked, "note.txt"))}`, /changed the task's captures; inspect pane/, (w) => fs.symlinkSync(path.join(w.linked, "note.txt"), path.join(w.captures, "note.txt"))],
      [(w) => `echo x >> ${q(path.join(w.linked, "note.txt"))}`, /changed the task's captures; inspect pane/, (w) => fs.symlinkSync(w.linked, path.join(w.captures, "notes"))],
      [(w) => `git -C ${q(w.code)} -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m x >/dev/null`, /changed the commit HEAD points to; inspect pane/],
      [(w) => `echo x > ${q(path.join(w.code, "new"))}`, /changed the working tree; inspect pane w1:p9 and git status/],
      [(w) => `echo x > ${q(path.join(w.code, "new"))}; echo x >> ${q(w.task)}`, /changed the working tree and the task file; inspect pane/],
    ]) {
      const w = make({ external });
      keep(w, "HX-001-plan-review.txt");
      w.linked = path.join(w.ops, "spartan", "notes"); // git-ignored
      fs.mkdirSync(w.linked);
      fs.writeFileSync(path.join(w.linked, "note.txt"), "as it was\n");
      prepare?.(w);
      const res = await relay(w, { prompts: [act(w)] });
      assertStop(res, says);
      assert.equal(captureNames(w).includes(COUNTED), false);
      assert.equal(lockText(w), null); // the agent settled, so the round is over
    }
  });
}

scenario("a restart keeps the review count, read from the operational root alone", async (make) => {
  const w = make({ task: { handoff: "HX-005", next: "HX-006" } });
  keep(w, "HX-002-implementation-review.txt");
  keep(w, "HX-004-implementation-review.txt");
  const decoys = path.join(w.code, ".spartan-relay", "0042");
  fs.mkdirSync(decoys, { recursive: true });
  for (const id of ["HX-001", "HX-003", "HX-006"]) fs.writeFileSync(path.join(decoys, `${id}-implementation-review.txt`), answer("APPROVED"));

  const third = await relay(w, { output: answer("CHANGES_REQUESTED"), prompts: [":", becomes(w, { handoff: "HX-006", next: "HX-008" })] });
  assert.match(third.out, /implementation phase: review 3 of 3; captured so far: HX-002, HX-004/);
  assertStop(third, /implementation review limit \(3\) reached: HX-002, HX-004, HX-006/);
  assert.ok(third.out.includes(`the record is ${w.captures}`), third.out);
  assert.equal(lockText(w), null);
});

scenario("an adopted producer has to work in this checkout, however it is found", async (make) => {
  const w = make();
  const other = repository(path.join(w.dir, "other"));
  const nested = repository(path.join(w.code, "nested"));
  const ways = [
    ["by name", {}, []],
    ["by --producer", { name: "mine" }, ["--producer", "mine"]],
    ["by --producer, unnamed", { name: undefined }, ["--producer", "w1:p2"]],
    ["as the only other agent", { name: undefined }, []],
  ];
  for (const [way, over, args] of ways) {
    for (const [where, says] of [
      [{ cwd: other }, /works in .*other/],
      [{ cwd: nested }, /works in .*nested/],
      [{ cwd: w.code, foreground_cwd: other }, /works in .*other/],
      [{ cwd: undefined }, /reports no working directory/],
    ]) {
      const res = await relay(w, { args, agents: [session(w, { ...over, ...where })] });
      assertRefused(res, says);
      assert.doesNotMatch(res.calls, /agent rename/, way);
      assert.equal(lockText(w), null);
    }
  }
  // Inside the checkout the same session is adopted, and only then renamed.
  const res = await relay(w, { agents: [session(w, { name: undefined })], prompts: [":", becomes(w, DONE)] });
  assert.equal(res.status, 0, res.out);
  assert.match(res.calls, /agent rename w1:p2 sp-\w+-0042-owner/);
});

scenario("a run that ended while its producer works is not followed by another prompt", async (make) => {
  for (const signal of ["SIGINT", "SIGTERM", "SIGKILL"]) {
    const w = make({ task: WRITABLE });
    const run = start(w, { prompts: [raw(HANG)] });
    await until("the prompt", () => fs.existsSync(path.join(w.fake, "prompted")));
    const ended = await run.stop(signal);
    assert.deepEqual(roundOf(w), { id: "HX-003", role: "implementer", readOnly: false, persists: false, capture: null, agent: session(w).name, pane: "w1:p2" });
    if (signal !== "SIGKILL") {
      assert.equal(ended.code, 130, run.out);
      assert.ok(run.out.includes(`The run lock ${lockOf(w)} stays in place`), run.out);
      assert.equal(run.out.split(lockOf(w)).length, 2, run.out); // said once
    }
    const left = lockText(w);
    const fails = `printf '{"error":{"code":"server_down","message":"no server"}}\\n'; exit 1`;
    for (const [lists, says] of [
      ...["working", "blocked", "unknown"].map((s) => [[listing([session(w, { agent_status: s })])], new RegExp(`that agent is ${s}`)]),
      [[fails], /could not say what that agent is doing \(server_down/],
      [["printf '{}\\n'"], /could not say what that agent is doing/],
      // One idle reading is not enough.
      [[listing([session(w)]), listing([session(w, { agent_status: "working" })])], /that agent is working/],
    ]) {
      const res = await relay(w, { lists });
      assertRefused(res, says);
      assert.ok(res.out.includes(`HX-003 was sent to ${session(w).name} in pane w1:p2`), res.out);
      assert.equal(lockText(w), left);
    }
  }
});

scenario("once the agent is gone or settled, the task file decides what an abandoned round means", async (make) => {
  const w = make();
  const persists = { id: REVIEW, persists: true, capture: `.spartan-relay/0042/${COUNTED}` };
  const written = { id: "HX-003" };
  const read = { id: REVIEW, readOnly: true, agent: "sp-reviewer", pane: "w1:p9" };
  for (const [state, agents] of [["gone", []], ["settled", null]]) {
    const agent = (round) => (agents ? { agents: [session(w, { name: "other", pane_id: "w1:p5" })] } : { agents: [session(w), { ...session(w), name: round.agent || session(w).name, pane_id: round.pane || "w1:p2" }] });
    for (const [round, task, says] of [
      [written, WRITABLE, /HX-003 was sent to agent sp-\w+-0042-owner, pane w1:p2 .*still the outstanding handoff.*half done/],
      [written, { ...WRITABLE, status: "blocked" }, /still the outstanding handoff/],
      [persists, {}, /HX-002 was being recorded .*still the outstanding handoff.*The verdict is captured in .*HX-002-implementation-review\.txt/],
      [read, { handoff: REVIEW, next: "HX-003" }, /HX-002 was a read-only round .*must not advance a task/],
      [read, { handoff: "HX-001", next: "none", status: "blocked" }, /must not advance a task/],
      [written, { handoff: "HX-001", next: REVIEW }, /neither proposes HX-003 nor records it as done/],
    ]) {
      fs.writeFileSync(w.task, taskText(task));
      const left = leaveLock(w, round);
      const res = await relay(w, agent(round));
      assertRefused(res, says);
      assert.ok(res.out.includes(`delete ${lockOf(w)}`), res.out);
      assert.equal(lockText(w), left, state);
    }

    // The writable round advanced the task: the run continues with what is next.
    fs.writeFileSync(w.task, taskText({ handoff: "HX-003", next: "HX-004" }));
    leaveLock(w, written);
    const next = await relay(w, { ...agent(written), agents: [session(w)], prompts: [":", becomes(w, { handoff: "HX-004", next: "none", status: "completed" })] });
    assert.equal(next.status, 0, next.out);
    assert.match(next.out, /took over the lock/);
    assert.equal(lockText(w), null);
    fs.rmSync(w.captures, { recursive: true });

    // Or ended it: the run takes the lock over only to report that and remove it.
    fs.writeFileSync(w.task, taskText({ handoff: "HX-003", next: "none", status: "completed" }));
    leaveLock(w, written);
    assert.equal((await relay(w, agent(written))).status, 0);
    assert.equal(lockText(w), null);

    // The read-only round left no capture: it runs again, in the same place of the budget.
    fs.writeFileSync(w.task, taskText({ handoff: "HX-003", next: "HX-004" }));
    keep(w, COUNTED);
    leaveLock(w, { ...read, id: "HX-004" });
    const again = await relay(w, { agents: [session(w)], prompts: [":", becomes(w, { handoff: "HX-004", next: "none", status: "completed" })] });
    assert.equal(again.status, 0, again.out);
    assert.match(again.out, /review 2 of 3; captured so far: HX-002/);
    fs.rmSync(w.captures, { recursive: true });

    // It did leave one: taken over, then stopped at the recorded verdict.
    fs.writeFileSync(w.task, taskText());
    keep(w, COUNTED);
    leaveLock(w, read);
    assertRefused(await relay(w, agent(read)), /already has a captured verdict/);
    assert.equal(lockText(w), null);
    fs.rmSync(w.captures, { recursive: true });
  }

  // Deleting the lock by hand is the confirmation: the round is dispatched again.
  fs.writeFileSync(w.task, taskText(WRITABLE));
  leaveLock(w, written);
  assertRefused(await relay(w), /still the outstanding handoff/);
  fs.rmSync(lockOf(w));
  const redone = await relay(w, { prompts: [becomes(w, { handoff: "HX-003", next: "none", status: "completed" })] });
  assert.equal(redone.status, 0, redone.out);
  assert.match(redone.calls, /^agent prompt/m);

  // A lock with no round out is taken over without asking about any agent.
  fs.writeFileSync(w.task, taskText(WRITABLE));
  leaveLock(w, null);
  assert.equal((await relay(w, { prompts: [becomes(w, { handoff: "HX-003", next: "none", status: "completed" })] })).status, 0);
});

for (const external of [true, false]) {
  scenario(`a captured verdict is never overwritten (${external ? "tasks elsewhere" : "nothing configured"})`, async (make) => {
    const shown = (w) => path.join(external ? w.captures : ".spartan-relay/0042", COUNTED);
    const unrecorded = (w) => `The verdict is already captured in ${shown(w)}, so the next run stops there`;
    const stopsThenRuns = async (w) => {
      const bytes = fs.readFileSync(path.join(w.captures, COUNTED), "utf8");
      const res = await relay(w);
      assertRefused(res, /HX-002 already has a captured verdict/);
      assert.ok(res.out.includes(shown(w)), res.out);
      assertRefused(await relay(w, { args: ["--dry-run"] }), /HX-002 already has a captured verdict/);
      assert.equal(fs.readFileSync(path.join(w.captures, COUNTED), "utf8"), bytes);
      assert.equal(lockText(w), null);
      fs.renameSync(path.join(w.captures, COUNTED), path.join(w.captures, "set-aside.txt"));
      const again = await relay(w, { prompts: [":", becomes(w, DONE)] });
      assert.equal(again.status, 0, again.out);
      assert.match(again.out, /review 1 of 3/);
    };

    // Stopped after the capture, while the reviewer's pane is being closed.
    let w = make({ external });
    let run = start(w, { prompts: [":"], closes: [`: > "$F/closing"; ${HANG}`] });
    await until("the pane close", () => fs.existsSync(path.join(w.fake, "closing")));
    assert.equal((await run.stop("SIGINT")).code, 130, run.out);
    assert.match(run.out, /⏹ stopped by SIGINT: the relay stopped between rounds/);
    assert.ok(run.out.includes(unrecorded(w)), run.out);
    await stopsThenRuns(w);

    // Stopped while the producer records it.
    w = make({ external });
    run = start(w, { prompts: [":", raw(`: > "$F/persisting"; ${HANG}`)] });
    await until("the persist prompt", () => fs.existsSync(path.join(w.fake, "persisting")));
    await run.stop("SIGTERM");
    assert.match(run.out, /⏹ .*is running the round that persists it/);
    assert.ok(run.out.includes(unrecorded(w)), run.out);
    if (external) {
      assert.deepEqual([roundOf(w).persists, roundOf(w).capture], [true, `.spartan-relay/0042/${COUNTED}`]);
      assertRefused(await relay(w), /HX-002 was being recorded/);
      fs.rmSync(lockOf(w));
    }
    await stopsThenRuns(w);

    // Refused before the persist prompt was typed: the refusal says what a rerun meets.
    w = make({ external });
    const refused = await relay(w, { prompts: [":"], screens: { [session(w).name]: DIALOG } });
    assertStop(refused, /HX-002 was not sent/);
    assert.ok(refused.out.includes(unrecorded(w)), refused.out);
    await stopsThenRuns(w);

    // The producer finished without recording it.
    w = make({ external });
    const ignored = await relay(w, { prompts: [":", ":"] });
    assertStop(ignored, /did not adopt HX-002/);
    assert.ok(ignored.out.includes(unrecorded(w)), ignored.out);

    // A name from before the phase was part of it counts as well.
    w = make({ external });
    keep(w, "HX-002-review.txt");
    assertRefused(await relay(w), /already has a captured verdict in .*HX-002-review\.txt/);
  });
}

scenario("a BLOCKED round does not count, so nothing says a rerun stops at it, and a second one is kept beside it", async (make) => {
  const w = make({ external: false });
  const first = await relay(w, { output: answer("BLOCKED"), prompts: [":", raw(TIMEOUT)] });
  assertStop(first, /did not finish within 60 min/);
  assert.doesNotMatch(first.out, /already captured/);
  const kept = path.join(w.captures, "HX-002-implementation-review.blocked-on-host.txt");
  const bytes = fs.readFileSync(kept, "utf8");

  const second = await relay(w, { output: `Again.\n${answer("BLOCKED")}`, prompts: [":", becomes(w, { handoff: REVIEW, next: "none", status: "blocked" })] });
  assertStop(second, /HX-002 returned BLOCKED/);
  assert.match(second.out, /review 1 of 3; captured so far: none/);
  assert.match(second.out, /round is in \.spartan-relay\/0042\/HX-002-implementation-review\.blocked-on-host\.2\.txt/);
  assert.equal(fs.readFileSync(kept, "utf8"), bytes);
  assert.equal(captureNames(w).length, 2);
});

scenario("with nothing configured no lock is written, and a rerun after a round that did not come back dispatches again", async (make) => {
  const w = make({ external: false, task: WRITABLE });
  const res = await relay(w, { prompts: [raw(TIMEOUT)] });
  assertStop(res, /did not finish within 60 min; its pane w1:p2 is left open$/m);
  assert.equal(fs.existsSync(path.join(w.code, ".git", "spartan-relay")), false);
  const again = await relay(w, { task: "spartan/tasks/0042-x.md", prompts: [becomes(w, { handoff: "HX-003", next: "none", status: "completed" })] });
  assert.equal(again.status, 0, again.out);
  assert.doesNotMatch(again.calls, /operational root|--add-dir/);
});

scenario("the lock goes when no round is out, and stays when one may be", async (make) => {
  const w = make({ task: WRITABLE });
  const name = session(w).name;
  const locked = (res) => assert.ok(res.out.includes(`The run lock ${lockOf(w)} stays in place`), res.out);

  assertStop(await relay(w, { screens: { [name]: DIALOG } }), /HX-003 was not sent/);
  assert.equal(lockText(w), null);

  const lookup = await relay(w, { lists: [`printf '{"error":{"code":"server_down","message":"no server"}}\\n'; exit 1`] });
  assert.notEqual(lookup.status, 0);
  assert.equal(lockText(w), null);

  assertStop(await relay(w, { prompts: [":"] }), /finished but HX-003 is still the outstanding handoff/);
  assert.equal(lockText(w), null);

  const slow = await relay(w, { prompts: [raw(TIMEOUT)] });
  assertStop(slow, /did not finish within 60 min/);
  locked(slow);
  assert.equal(roundOf(w).id, "HX-003");
  fs.rmSync(lockOf(w));

  fs.writeFileSync(path.join(w.dir, "dialog"), DIALOG);
  const typed = await relay(w, { prompts: [`cp ${q(path.join(w.dir, "dialog"))} "$F/screen-${name}"`] });
  assertStop(typed, /that pane now has a choice open/);
  locked(typed);
  assert.equal(roundOf(w).id, "HX-003");
  fs.rmSync(lockOf(w));

  // A signal while the finished task's producer pane is being closed.
  const own = session(w, { name: agentNames("sp", w.code, "0042").for("producer") });
  const run = start(w, { agents: [own], prompts: [becomes(w, { handoff: "HX-003", next: "none", status: "completed" })], closes: [`: > "$F/closing"; ${HANG}`] });
  await until("the pane close", () => fs.existsSync(path.join(w.fake, "closing")));
  assert.notEqual(lockText(w), null);
  assert.equal((await run.stop("SIGINT")).code, 130, run.out);
  assert.equal(lockText(w), null);
});

scenario("after a human answers, a locked run waits for the finish to hold", async (make) => {
  const w = make({ task: WRITABLE });
  const blocked = raw(status("blocked"));
  const record = `cp ${q(lockOf(w))} "$F/lock-at-wait"`;

  // Idle, then working again, then out of time.
  const slow = await relay(w, { prompts: [blocked], waits: [`${record}; printf '{}\\n'`, `${record}; ${TIMEOUT}`], gets: [status("working")] });
  assertStop(slow, /did not finish within 60 min/);
  assert.match(slow.out, /is working again; waiting/);
  assert.ok(slow.out.includes(`The run lock ${lockOf(w)} stays in place`), slow.out);
  assert.equal(JSON.parse(fs.readFileSync(path.join(w.fake, "lock-at-wait"), "utf8")).round.id, "HX-003");
  assert.equal(roundOf(w).id, "HX-003");
  fs.rmSync(lockOf(w));

  // Blocked a second time, then idle for the whole settling time.
  const done = await relay(w, { prompts: [blocked], gets: [status("blocked"), status("idle")] });
  assertStop(done, /finished but HX-003 is still the outstanding handoff/);
  assert.equal(done.calls.match(/^agent wait/gm).length, 2);
  assert.equal(lockText(w), null);

  // Without the setting the first idle reading still ends the round.
  const plain = make({ external: false, task: WRITABLE });
  const today = await relay(plain, { prompts: [blocked] });
  assertStop(today, /finished but HX-003 is still the outstanding handoff/);
  assert.equal(today.calls.match(/^agent wait/gm).length, 1);
  assert.doesNotMatch(today.calls, /^agent get/m);
});

scenario("a dry run shows both roots and the access flag, reports a held lock and takes none", async (make) => {
  const w = make();
  const dry = await relay(w, { args: ["--dry-run"] });
  assert.equal(dry.status, 0, dry.out);
  assert.ok(dry.out.includes(`agents work in ${w.code}; the task and its captures are in ${w.ops}`), dry.out);
  assert.match(dry.out, /lock: free/);
  assert.match(dry.out, new RegExp(`launch: .*--add-dir ${w.ops}`));
  assert.match(dry.out, /relative to the operational root/);
  assert.equal(dry.calls, "");
  assert.equal(lockText(w), null);

  const left = leaveLock(w, { id: REVIEW, readOnly: true });
  assert.match((await relay(w, { args: ["--dry-run"] })).out, /lock: held by the checkout .*gone\); HX-002 is out with sp-\w+-0042-owner in pane w1:p2/);
  assert.equal(lockText(w), left);
});

scenario("the name agent-name prints in a worktree is the one the run adopts there", async (make) => {
  const w = make();
  const worktree = path.join(w.dir, "worktree");
  git(w.code, "worktree", "add", worktree);
  const name = spawnSync(process.execPath, [BIN, "agent-name", w.task, "owner"], { cwd: worktree, encoding: "utf8" }).stdout.trim();
  const res = await relay(w, { cwd: worktree, agents: [session(w, { checkout: worktree, name })], prompts: [":", becomes(w, DONE)] });
  assert.equal(res.status, 0, res.out);
  assert.ok(res.out.includes(`session ${name} (pane w1:p2) as the producer`), res.out);
});

scenario("a host that cannot reach the other folder is refused by name", async (make) => {
  const w = make();
  for (const [task, says] of [
    [{ host: "Cursor" }, /Cursor as reviewer is not supported/],
    [{ host: "Grok" }, /Grok as reviewer is not supported/],
    [{ ...WRITABLE, host: "Codex" }, /Codex as producer is not supported/],
    [{ ...WRITABLE, host: "Cursor" }, /Cursor as producer is not supported/],
  ]) {
    fs.writeFileSync(w.task, taskText(task));
    assertRefused(await relay(w), says);
    assertRefused(await relay(w, { args: ["--dry-run"] }), says);
    assert.equal(lockText(w), null);
  }
  // A session of such a host is not adopted either, and a read-only Codex needs no flag.
  fs.writeFileSync(w.task, taskText({ host: "Codex" }));
  assertRefused(await relay(w, { agents: [session(w, { agent: "codex" })] }), /Codex as producer is not supported/);
  const res = await relay(w, { prompts: [":", becomes(w, DONE)] });
  assert.equal(res.status, 0, res.out);
  assert.match(res.calls, /^agent start .*--kind codex/m);
  assert.doesNotMatch(res.calls, /--add-dir/);
});

scenario("the herdr action runs the task it finds in the operational root", async (make) => {
  const act = (w) => {
    script(w);
    fs.writeFileSync(path.join(w.bin, "spartan-relay"), `#!/bin/sh\nexec ${q(process.execPath)} ${q(BIN)} "$@"\n`, { mode: 0o755 });
    const context = JSON.stringify({ focused_pane_cwd: w.code, focused_pane_id: "w1:p1", tab_id: "t1" });
    fs.writeFileSync(path.join(w.bin, "herdr-action"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "$FAKE_HERDR/calls"\ncase "$1 $2" in "pane split") printf '{"result":{"pane":{"pane_id":"w1:p4"}}}' ;; *) printf '{}' ;; esac\n`, { mode: 0o755 });
    const res = spawnSync(process.execPath, [ACTION], { cwd: w.dir, encoding: "utf8", env: { ...environment(w), HERDR_BIN_PATH: path.join(w.bin, "herdr-action"), HERDR_PLUGIN_CONTEXT_JSON: context } });
    return { status: res.status, out: `${res.stdout}${res.stderr}`, calls: callsOf(w) };
  };
  const w = make();
  const away = act(w);
  assert.equal(away.status, 0, away.out);
  assert.ok(away.calls.includes(`pane run w1:p4 cd '${w.code}' && spartan-relay '${w.task}'`), away.calls);

  git(w.code, "config", "--local", "spartan.opsRoot", path.join(w.dir, "absent"));
  const invalid = act(w);
  assert.equal(invalid.status, 1);
  assert.match(invalid.out, /not an existing folder/);
  assert.doesNotMatch(invalid.calls, /pane run/);

  const local = make({ external: false });
  assert.match(act(local).calls, /&& spartan-relay 'spartan\/tasks\/0042-x\.md'/);
});

describe("tasks kept outside the checkout, and the run lock", { concurrency: 4 }, () => {
  for (const [name, body] of scenarios) test(name, body);
});
