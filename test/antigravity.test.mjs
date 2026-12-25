// Antigravity CLI: what its sessions are started with, which copy of the skill they read, and the
// checks before a session is started: that a read-only one is really read-only, and that agy accepts
// the arguments of a writable one.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { test } from "node:test";
import { judgePermissions, launchRefusal, onlyInit, permissionRefusal, sameAgy } from "../src/core/agy-permissions.mjs";
import { modelArgs } from "../src/core/bindings.mjs";
import { AGY_DENY } from "../src/core/hosts.mjs";
import { StoppedBySignal } from "../src/core/interrupt.mjs";
import { COMMAND, HEADER, IDLE, held } from "./agy-screens.mjs";
import {
  BIN, COUNTED, DENIED, DONE, HX3_DONE, INIT, REVIEW, RULES, SAVED, WRITABLE, answer, argvOf, assertRefused, assertStop, becomes, captureNames,
  checkOf, failure, git, listed, lockText, notified, permissions, producerOf, q, relay, runScenarios, saveIn, scenario, session, taskText, typed,
} from "./herdr-stand-in.mjs";

const MODEL = "gemini-4-neon";
const ALL = ["planner", "reviewer.plan", "arbiter.plan", "implementer", "reviewer.implementation", "arbiter.implementation"];
function bind(w, roles = ALL, { host = "Antigravity", effort = "high" } = {}) {
  const rows = roles.map((r) => `| ${r} | ${host} | personal | ${MODEL} | ${effort} |\n`).join("");
  fs.writeFileSync(path.join(w.code, "AGENTS.md"), `# R\n\n## Agent hosts\n\n| Binding | Host | Client context | Model | Effort |\n| --- | --- | --- | --- | --- |\n${rows}`);
  git(w.code, "add", "AGENTS.md");
  git(w.code, "commit", "-m", "bind");
}
function hosts(w, value) {
  const file = path.join(w.code, ".spartan-relay", "hosts.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
  return file;
}
const allow = (skill) => `"allow":["read_file(${JSON.stringify(skill).slice(1, -1)})"]`;
const reviewerSettings = (skill) => `{"toolPermission":"proceed-in-sandbox","altScreenMode":"never","showFeedbackSurvey":false,"disableSlashCommands":false,"agentViewOnStart":false,"hideActiveItems":false,"permissions":{${allow(skill)},"deny":["write_file(*)","mcp(*)","read_url(*)","execute_url(*)","download_url(*)"]}}`;
const producerSettings = (skill) => `{"toolPermission":"proceed-in-sandbox","showFeedbackSurvey":false,"hideActiveItems":false,"permissions":{${allow(skill)}}}`;
const flags = (w, { mode, effort = "high" }) => [
  ...(mode === "reviewer" ? ["--no-server"] : []), "--mode", mode === "reviewer" ? "plan" : "accept-edits", "--sandbox", "--settings", (mode === "reviewer" ? reviewerSettings : producerSettings)(w.skill),
  ...(w.ops === w.code ? [] : ["--add-dir", w.ops]), "--model", MODEL, ...(effort ? ["--effort", effort] : []),
];
// What each check gives agy: the session's own arguments, and its own before or after them.
const LIST = ["-p", "/permissions", "--output-format", "json"];
const EMPTY = ["--input-format", "stream-json", "--output-format", "stream-json", "-p", ""];
// The arguments of a printed launch line, as a shell reads them back.
function printed(res) {
  const line = res.out.match(/launch: herdr agent start \S+ --kind agy --pane <new> -- (.*)/)[1];
  return execFileSync("/bin/sh", ["-c", `printf '%s\\0' ${line}`], { encoding: "utf8" }).split("\0").slice(0, -1);
}
const lines = (res, start) => res.calls.split("\n").filter((l) => l.startsWith(start));
// What was typed into a session. The question to a new pane's shell is not.
const sent = (res) => typed(res).filter((l) => !l.startsWith("pane run "));
const checks = (res) => lines(res, "agy ").length;
const author = (w) => [session(w)]; // a live Claude Code implementer that records the verdict
const review = (w, over = {}) => ({ agents: author(w), screen: IDLE, prompts: [":", becomes(w, DONE)], ...over });
const file = (w, name, text) => {
  fs.writeFileSync(path.join(w.dir, name), text);
  return q(path.join(w.dir, name));
};

test("modelArgs gives agy its model and effort, with max as xhigh", () => {
  assert.deepEqual(modelArgs("agy", { model: MODEL, effort: "high" }), ["--model", MODEL, "--effort", "high"]);
  assert.deepEqual(modelArgs("agy", { model: MODEL, effort: "max" }), ["--model", MODEL, "--effort", "xhigh"]);
  assert.deepEqual(modelArgs("agy", { model: MODEL, effort: "none" }), ["--model", MODEL]);
  assert.deepEqual(modelArgs("agy", null), []);
});

scenario("the dry run prints what each session is started with, and a shell reads it back unchanged", async (make) => {
  for (const external of [true, false]) {
    for (const [role, mode] of [["reviewer", "reviewer"], ["arbiter", "reviewer"], ["implementer", "producer"]]) {
      const task = mode === "producer" ? WRITABLE : { role };
      const w = make({ agy: true, external, task });
      bind(w, [role === "implementer" ? role : `${role}.implementation`]);
      const dry = await relay(w, { args: ["--dry-run"] });
      assert.equal(dry.status, 0, dry.out);
      assert.equal(dry.calls, "");
      assert.deepEqual(printed(dry), flags(w, { mode }));
      const res = await relay(w, mode === "producer" ? { agents: [], screen: IDLE, prompts: [becomes(w, HX3_DONE)] } : review(w));
      assert.equal(res.status, 0, res.out);
      assert.deepEqual(argvOf(w), flags(w, { mode }));
      if (mode === "producer") assert.equal(checks(res), 1);
      else {
        assert.deepEqual(captureNames(w), [role === "arbiter" ? "HX-002-implementation-arbitration.txt" : COUNTED]);
      }
      const args = mode === "producer" ? [...argvOf(w), ...EMPTY] : [...LIST, ...argvOf(w)];
      for (let n = 1; n <= checks(res); n++) assert.deepEqual(checkOf(w, n), { cwd: w.code, home: w.home, args, stdin: "" });
    }
  }
});

scenario("no capture of an Antigravity round names the account", async (make) => {
  for (const [body, name] of [[answer("APPROVED"), COUNTED], [answer("BLOCKED"), "HX-002-implementation-review.blocked-on-host.txt"], ["SPARTAN-VERDICT: APPROVED\n", "HX-002-implementation-review.not-captured.txt"]]) {
    const w = make({ agy: true });
    bind(w, ["reviewer.implementation"]);
    await relay(w, review(w, { output: `${HEADER}${"─".repeat(60)}\n> ${body}` }));
    assert.deepEqual(captureNames(w), [name]);
    const kept = fs.readFileSync(path.join(w.captures, name), "utf8");
    assert.match(kept, /SPARTAN-VERDICT: (?:APPROVED|BLOCKED)/);
    assert.doesNotMatch(kept, /someone|example\.invalid/);
  }
});

scenario("the skill is read from its real folder, whatever characters its path has", async (make) => {
  const w = make({ agy: true });
  bind(w, ["reviewer.implementation"]);
  const real = path.join(w.dir, `a "b" it's $c`);
  fs.renameSync(w.skill, real);
  fs.symlinkSync(real, w.skill);
  w.skill = real;
  const dry = await relay(w, { args: ["--dry-run"] });
  assert.deepEqual(printed(dry), flags(w, { mode: "reviewer" }));
  const res = await relay(w, review(w));
  assert.equal(res.status, 0, res.out);
  assert.deepEqual(argvOf(w), printed(dry));
});

// `doctor` and `setup` in the same world, with nothing of this machine in reach.
function cli(w, ...args) {
  const run = path.join(w.dir, "clean");
  fs.mkdirSync(run, { recursive: true });
  fs.writeFileSync(path.join(run, "herdr"), '#!/bin/sh\ncase "$1" in --version) echo "herdr 0.9.3" ;; *) echo \'{"result":{"plugins":[{"plugin_id":"spartan-relay","version":"1"}]}}\' ;; esac\n', { mode: 0o755 });
  for (const name of ["npx", "npm"]) fs.writeFileSync(path.join(run, name), `#!/bin/sh\necho "${name} $*" >> ${q(path.join(w.dir, "installed"))}\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(run, "spartan-relay"), "#!/bin/sh\n", { mode: 0o755 });
  fs.writeFileSync(path.join(run, "agy"), `#!/bin/sh\necho started >> ${q(path.join(w.dir, "agy-ran"))}\n`, { mode: 0o755 });
  const res = spawnSync(process.execPath, [BIN, ...args], { cwd: w.code, encoding: "utf8", env: { HOME: w.home, XDG_CONFIG_HOME: w.dir, PATH: `${run}:/usr/bin:/bin`, HERDR_ENV: "1" } });
  assert.equal(fs.existsSync(path.join(w.dir, "agy-ran")), false, "agy was started");
  return `${res.stdout}${res.stderr}`;
}

const COMPLETE = "---\nname: spartan\n---\nRead [a](references/a.md).\n";
function put(folder, { complete = true, name = "spartan" } = {}) {
  const dir = path.join(folder, name);
  fs.mkdirSync(path.join(dir, "references"), { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), COMPLETE);
  if (complete) fs.writeFileSync(path.join(dir, "references", "a.md"), "a\n");
  return dir;
}

scenario("the launch, doctor and setup agree about the copy of the skill that agy loads", async (make) => {
  const folders = (w) => [
    path.join(w.home, ".gemini", "antigravity-cli", "skills"),
    path.join(w.home, ".gemini", "skills"),
    path.join(w.code, ".agents", "skills"),
    path.join(w.home, ".gemini", "config", "skills"),
    path.join(w.home, ".agents", "skills"),
  ];
  // Each case puts copies somewhere and says which one is used, or why there is none.
  const cases = [
    ["only in the configuration folder", (d) => [put(d[3])], { used: 0, mark: "✔" }],
    ["the order of the five", (d) => [put(d[4]), put(d[3]), put(d[2]), put(d[1])], { used: 3, mark: "✔" }],
    ["the first folder before the workspace", (d) => [put(d[2]), put(d[0])], { used: 1, mark: "✔" }],
    ["the workspace before the configuration folder", (d) => [put(d[3]), put(d[2])], { used: 1, mark: "✔" }],
    ["in both of the first two", (d) => [put(d[0]), put(d[1])], { stop: /is in both .* it is not known which one Antigravity loads/, mark: "✖" }],
    ["an incomplete one above a complete one", (d) => [put(d[3], { complete: false }), put(d[4])], { used: 0, mark: "✖", names: true }],
    ["nested deeper", (d) => [put(path.join(d[4], "synced"))], { stop: /Antigravity has no spartan skill, so no session was opened/, mark: "✖", installs: true }],
    ["nowhere", () => [], { stop: /Antigravity has no spartan skill, so no session was opened/, mark: "✖", installs: true }],
  ];
  for (const [what, place, { used = null, stop = null, mark, names = false, installs = false }] of cases) {
    const w = make({ agy: true });
    bind(w, ["implementer", "reviewer.implementation"]);
    fs.rmSync(w.skill, { recursive: true });
    const made = place(folders(w));
    git(w.code, "add", "-A");
    if (git(w.code, "status", "--porcelain")) git(w.code, "commit", "-m", "skill");
    const before = made.map((dir) => fs.readdirSync(path.dirname(path.dirname(dir)), { recursive: true }));

    // The launch, for a review and for a writable round.
    for (const task of [{}, WRITABLE]) {
      fs.writeFileSync(w.task, taskText(task));
      const res = await relay(w, task === WRITABLE ? { agents: [], screen: IDLE, prompts: [becomes(w, HX3_DONE)] } : review(w));
      if (stop) assertRefused(res, stop);
      else {
        assert.equal(res.status, 0, `${what}: ${res.out}`);
        w.skill = made[used];
        assert.deepEqual(argvOf(w), flags(w, { mode: task === WRITABLE ? "producer" : "reviewer" }), what);
      }
      fs.rmSync(w.captures, { recursive: true, force: true });
    }
    if (stop) fs.writeFileSync(w.task, taskText({}));
    if (stop) assertRefused(await relay(w, { args: ["--dry-run"] }), stop);

    const row = (out) => out.split("\n").find((l) => /skill spartan\b(?!-).*Antigravity/.test(l)) || "";
    const doctor = cli(w, "doctor");
    assert.ok(row(doctor).startsWith(mark), `${what}: ${doctor}`);
    if (names) assert.ok(row(doctor).includes(`${made[used]} (Antigravity) is not usable`), doctor);
    if (made.length === 2 && stop) for (const dir of made) assert.ok(doctor.includes(dir), doctor);

    const setup = cli(w, "setup", "--yes");
    const installed = fs.existsSync(path.join(w.dir, "installed")) ? fs.readFileSync(path.join(w.dir, "installed"), "utf8") : "";
    assert.equal(/--skill spartan -g/.test(installed), installs, `${what}: ${setup}`);
    assert.ok(row(setup).startsWith(mark), setup); // the doctor it ends with
    made.forEach((dir, i) => assert.deepEqual(fs.readdirSync(path.dirname(path.dirname(dir)), { recursive: true }), before[i], what));
  }
});

scenario("a producer override may leave the skill out, and a reviewer override is refused", async (make) => {
  let w = make({ agy: true, task: WRITABLE });
  bind(w, ["implementer"]);
  hosts(w, { Antigravity: { producer: ["--mode", "accept-edits"] } });
  fs.rmSync(w.skill, { recursive: true });
  let res = await relay(w, { agents: [], screen: IDLE, prompts: [becomes(w, HX3_DONE)] });
  assert.equal(res.status, 0, res.out);
  assert.deepEqual(argvOf(w), ["--mode", "accept-edits", "--add-dir", w.ops, "--model", MODEL, "--effort", "high"]);

  for (const [name, value] of [["Antigravity", { reviewer: ["--mode", "auto"] }], ["Mine", { kind: "agy", reviewer: [] }]]) {
    w = make({ agy: true, task: { host: name } });
    const at = hosts(w, { [name]: value });
    for (const args of [[], ["--dry-run"]]) {
      res = await relay(w, { args });
      assertRefused(res, new RegExp(`host "${name}" may not set "reviewer"`));
      assert.ok(res.out.includes(at), res.out);
    }
  }

  // Neither may a producer override bring a prompt of its own.
  for (const own of ["-p", "--p", "--print", "-print=secret", "--prompt", "--prompt=secret", "-i", "--i=secret", "--prompt-interactive", "-prompt-interactive=secret", "--"]) {
    w = make({ agy: true, task: WRITABLE });
    bind(w, ["implementer"]);
    const at = hosts(w, { Antigravity: { producer: ["--mode", "accept-edits", own, "secret"] } });
    for (const args of [[], ["--dry-run"]]) {
      res = await relay(w, { args, agents: [] });
      assertRefused(res, /host "Antigravity" may not have a prompt in "producer"/);
      assert.ok(res.out.includes(at) && res.out.includes(`\`${own.split("=")[0]}\``), res.out);
      assert.equal(checks(res), 0);
      noSecret(res);
    }
  }

  // A second host of that kind has the fixed list.
  w = make({ agy: true, task: { host: "Mine" } });
  bind(w, ["reviewer.implementation"], { host: "Mine" });
  hosts(w, { Mine: { kind: "agy", token: "/spartan" } });
  res = await relay(w, review(w));
  assert.equal(res.status, 0, res.out);
  assert.deepEqual(argvOf(w), flags(w, { mode: "reviewer" }));
  assert.ok(checks(res) >= 3);
});

scenario("a live agy producer is adopted with the tasks elsewhere", async (make) => {
  const w = make({ agy: true });
  bind(w, ["implementer", "reviewer.implementation"]);
  const res = await relay(w, { agents: [session(w, { agent: "agy" })], screen: IDLE, prompts: [":", becomes(w, DONE)] });
  assert.equal(res.status, 0, res.out);
  assert.match(res.out, /continuing with .* Antigravity session/);
  assert.equal(lines(res, "agent start ").length, 1);
});

test("only a session with its five deny rules and nothing but reading allowed passes", () => {
  assert.deepEqual(AGY_DENY, DENIED);
  const scopes = (over = {}) => ["project", "shared", "global"].map((scope) => ({ scope, ...(scope === "global" ? { deny: DENIED } : {}), ...over[scope] }));
  const judge = (over) => judgePermissions(permissions(scopes(over)));
  assert.equal(judgePermissions(RULES), null);
  assert.equal(judgePermissions(RULES.replace("{", '{"num_turns":0,')), null);
  assert.equal(judge({ project: { allow: ["read_file(*)"], ask: ["command(*)", "whatever(x)"] }, shared: { allow: [], ask: [], deny: ["command(rm)"] } }), null);

  for (const scope of ["project", "shared", "global"]) {
    for (const action of ["command", "unsandboxed", "write_file", "mcp", "read_url", "execute_url", "download_url"]) {
      const why = judge({ [scope]: { allow: ["read_file(/a)", `${action}(made-up secret)`], deny: [...DENIED, `${action}(*)`] } });
      assert.ok(why.includes(`\`${action}(…)\` in \`${scope}\``), why);
      assert.match(why, /`\/permissions` in agy and remove it/);
      assert.doesNotMatch(why, /secret/);
    }
    const unknown = judge({ [scope]: { allow: ["secret_action(x)"] } });
    assert.ok(unknown.includes(`an unknown action in \`${scope}\``), unknown);
    assert.doesNotMatch(unknown, /secret/);
  }
  for (const rule of DENIED) assert.ok(judge({ global: { deny: DENIED.filter((r) => r !== rule) } }).includes(`\`${rule}\` is not denied`));

  const good = scopes();
  for (const text of [
    "", "secret", "{\"secret", "null", "[]", "{}", JSON.stringify({ command: { data: {} } }),
    JSON.stringify({ status: "SUCCESS", response: "secret", num_turns: 1, usage: { total_tokens: 13000 } }), // a turn
    ...[1, "0", null].map((turns) => RULES.replace("{", `{"num_turns":${JSON.stringify(turns)},`)), // the rules, and a turn
    RULES.replace("{", '{"command":{},'), // a key twice, at the top and further down
    RULES.replace('"permissions":', '"permissions":[],"permissions":'),
    permissions(good.slice(1)), // a scope is missing
    permissions([...good, { scope: "project" }]),
    permissions([good[0], good[0], good[2]]), // one is there twice
    permissions([good[0], { scope: "secret" }, good[2]]),
    permissions([good[0], {}, good[2]]),
    permissions([good[0], null, good[2]]),
    permissions([good[0], { scope: "shared", secret: [] }, good[2]]), // an unknown list
    permissions([good[0], { scope: "shared", allow: "read_file(a)" }, good[2]]),
    ...["allow", "ask", "deny"].flatMap((list) => [1, null, ["read_file(a)"], "secret", "secret(", "(secret)", "read_file()", "secret()", "read_file(a) secret"].map((rule) => permissions([good[0], { scope: "shared", [list]: [rule] }, good[2]]))),
  ]) {
    const why = judgePermissions(text);
    assert.match(why, /^agy did not list its permission rules in the form the relay knows\. Start agy once/, text);
    assert.doesNotMatch(why, /secret/);
  }
});

// A read-only session of the `agy` in this folder, which is its home folder and its checkout too.
function sessionOf(dir, { binding = null } = {}) {
  const env = { HOME: dir, PATH: `${dir}:/usr/bin:/bin` };
  const file = path.join(dir, "agy");
  if (!fs.existsSync(file)) return { file, args: ["--x"], cwd: dir, env, binding };
  const same = sameAgy({ home: dir, cwd: dir, file, fish: "", moving: 0 }, { h: { env }, repo: dir, readOnly: true });
  assert.equal(same.why, undefined);
  return { ...same, args: ["--x"], binding };
}

const WRONG_PAIR = `echo 'error: invalid model selection (--model "secret"): secret' >&2; exit 1`;
const PAIR = { model: "no-such-model", effort: "max" };
const NEUTRAL = (pair, opening) => `agy could not validate the launch arguments${pair}. ${opening ? "No session was started. " : ""}Check the available combinations with \`agy models\`, or start agy once to see the error`;
test("an agy that fails, hangs or cannot be started is refused without saying why it failed", () => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "spartan-relay-agy-")));
  const system = Object.getOwnPropertyDescriptor(process, "platform");
  try {
    Object.defineProperty(process, "platform", { ...system, value: "darwin" });
    saveIn(path.join(dir, ".gemini"), SAVED);
    const agy = path.join(dir, "agy");
    const ask = (check, does, { binding = null, ...rest } = {}) => {
      // It answers all but what the case is about: the rules, or the arguments of a writable session.
      const others = `case "$*" in --version) echo 1.6.4; exit ;; "-p /hooks "*) printf '%s' ${q(listed("hooks"))}; exit ;; "-p /agents "*) printf '%s' ${q(listed("agents"))}; exit ;; esac`;
      if (does) fs.writeFileSync(agy, `#!/bin/sh\n${others}\n${does}\n`, { mode: 0o755 });
      else fs.rmSync(agy, { force: true });
      return check(sessionOf(dir, { binding }), rest);
    };
    assert.equal(ask(permissionRefusal, `[ "$*" = "-p /permissions --output-format json --x" ] && printf '%s' ${q(RULES)}`), null);
    assert.equal(ask(launchRefusal, `[ "$*" = "--x --input-format stream-json --output-format stream-json -p " ] && [ -z "$(cat)" ] && printf '%s\\n' ${q(INIT)}`), null);

    for (const does of [WRONG_PAIR, "echo secret; exit 1", "echo secret >&2; exit 2", "kill -9 $$"]) {
      assert.equal(ask(launchRefusal, does), NEUTRAL("", true));
      assert.equal(ask(permissionRefusal, does, { opening: true }), NEUTRAL("", true));
      assert.equal(ask(permissionRefusal, does), NEUTRAL("", false)); // the session is open by then
      for (const [effort, says] of [["max", ", effort `max` (sent as `xhigh`)"], ["low", ", effort `low`"], ["none", ""]]) {
        assert.equal(ask(launchRefusal, does, { binding: { ...PAIR, effort } }), NEUTRAL(` for model \`no-such-model\`${says}`, true));
      }
    }
    for (const limitMs of [300, -5]) {
      assert.match(ask(launchRefusal, "exec /bin/sleep 20", { limitMs, binding: PAIR }), /^agy did not answer in time\. No session was started\. When it is signed out, agy opens a sign-in page/);
      const why = ask(permissionRefusal, "exec /bin/sleep 20", { limitMs, binding: PAIR });
      assert.match(why, /^agy did not answer in time\. When it is signed out, agy opens a sign-in page in the browser\. Start agy once and sign in/);
      assert.doesNotMatch(why, /model|effort/);
    }
    for (const check of [launchRefusal, permissionRefusal]) for (const signal of ["INT", "TERM"]) assert.throws(() => ask(check, `kill -${signal} $$`), StoppedBySignal);
    assert.match(ask(launchRefusal, null, { binding: PAIR }), /^agy could not be started\. No session was started\. /);
    // With no time left nothing is started, so it is not even seen that there is no agy.
    for (const limitMs of [0, -5]) assert.match(ask(launchRefusal, null, { limitMs }), /^agy did not answer in time\. /);
  } finally {
    Object.defineProperty(process, "platform", system);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the time of the check is looked at once more when all of it has been read", (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "spartan-relay-agy-")));
  const system = Object.getOwnPropertyDescriptor(process, "platform");
  try {
    Object.defineProperty(process, "platform", { ...system, value: "darwin" });
    saveIn(path.join(dir, ".gemini"), SAVED);
    fs.writeFileSync(path.join(dir, "agy"), `#!/bin/sh\ncase "$*" in --version) echo 1.6.4 ;; "-p /hooks "*) printf '%s' ${q(listed("hooks"))} ;; "-p /agents "*) printf '%s' ${q(listed("agents"))} ;; *) printf '%s' ${q(RULES)} ;; esac\n`, { mode: 0o755 });
    const session = sessionOf(dir);
    // The clock moves on while the last file is closed. The time of day does not say so.
    let [closed, last, late] = [0, Infinity, 0];
    const { closeSync } = fs;
    const now = performance.now.bind(performance);
    t.mock.method(performance, "now", () => now() + late);
    t.mock.method(fs, "closeSync", (fd) => {
      closeSync(fd);
      if (++closed === last) late = 31_000;
    });
    assert.equal(permissionRefusal(session), null);
    [closed, last] = [0, closed];
    assert.equal(permissionRefusal(session), "agy's saved settings could not be looked at in time. Run the same command again");
    assert.equal(closed, last);
  } finally {
    Object.defineProperty(process, "platform", system);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// What agy may print with exit 0 that does not show that it took the arguments.
const NOT_INIT = {
  "no output": "",
  "an empty line": "\n",
  "not JSON": "made-up-secret\n",
  "broken JSON": '{"event":"init"\n',
  "not an object": '["init"]\n',
  null: "null\n",
  "no init": '{"event":"secret"}\n',
  "init in another key": '{"type":"init"}\n',
  "init twice": `${INIT}\n${INIT}\n`,
  "a step after it": `${INIT}\n{"event":"step_update","step_update":{}}\n`,
  "a result after it": `${INIT}\n{"event":"result","result":{}}\n`,
  "a result alone": '{"event":"result","result":{}}\n',
  "an unknown event after it": `${INIT}\n{"event":"secret"}\n`,
  "other text after it": `${INIT}\nmade-up-secret\n`,
  "other text before it": `made-up-secret\n${INIT}\n`,
  "an empty line after it": `${INIT}\n\n`,
};
test("only one init event and nothing else shows that agy took the arguments", () => {
  for (const text of [INIT, `${INIT}\n`, `${INIT}\r\n`]) assert.equal(onlyInit(text), true);
  for (const [what, text] of Object.entries(NOT_INIT)) assert.equal(onlyInit(text), false, what);
});

const BAD = permissions([{ scope: "project", allow: ["command(made-up-secret)"] }, { scope: "shared" }, { scope: "global", deny: DENIED }]);
const ROLES = [["reviewer", "reviewer.implementation"], ["arbiter", "arbiter.implementation"]];
const nothingKept = (w) => {
  assert.deepEqual(captureNames(w), []);
  assert.equal(lockText(w), null);
};
const noSecret = (res) => assert.doesNotMatch(`${res.out}${notified(res).join("\n")}`, /secret/);

scenario("a refusal before the session starts opens none and closes the empty pane", async (make) => {
  for (const [role, binding] of ROLES) {
    for (const [what, over, says] of [
      ["a rule", { rules: BAD }, /a permission rule that allows `command\(…\)` in `project`/],
      ["an error", { at: { "agy.1": "echo made-up-secret >&2; exit 3" } }, /agy could not validate the launch arguments for model `gemini-4-neon`, effort `high`\. No session was started\. Check the available combinations with `agy models`/],
      ["broken JSON", { rules: '{"made-up-secret' }, /in the form the relay knows/],
    ]) {
      for (const args of [[], ["--no-pane-guard"]]) {
        const w = make({ agy: true, task: { role } });
        bind(w, [binding]);
        const res = await relay(w, review(w, { ...over, args }));
        assertStop(res, says);
        assert.match(res.out, what === "an error" ? /No session was started\. / : /no agy session was started as sp-/);
        assert.deepEqual([lines(res, "agent start ").length, sent(res).length, lines(res, "pane close ")], [0, 0, ["pane close w1:p9"]], what);
        nothingKept(w);
        noSecret(res);
      }
    }
  }
});

scenario("a session is checked before its prompt, before the second try, and when the round is back", async (make) => {
  for (const [role, binding] of ROLES) {
    for (const args of [[], ["--no-pane-guard"]]) {
      const start = (over) => {
        const w = make({ agy: true, task: { role } });
        bind(w, [binding]);
        return [w, relay(w, review(w, { args, ...over(w, `rules ${file(w, "bad", BAD)}`) }))];
      };
      // Saved while the session opens and asks something.
      let [w, res] = start((_, save) => ({ starts: [`${save}; ${failure("agent_not_ready", "asks")}`] }));
      res = await res;
      assertStop(res, /HX-002 was not sent to \S+, whose pane w1:p9 is left open: .*`command\(…\)` in `project`/);
      assert.deepEqual([sent(res), lines(res, "pane close ")], [[], []]);
      nothingKept(w);
      noSecret(res);

      // Saved while the relay waits for the human after a refused first try.
      [w, res] = start((_, save) => ({ prompts: [{ raw: failure("agent_blocked", "asks") }], waits: [`${save}; printf '{}\\n'`] }));
      res = await res;
      assertStop(res, /HX-002 was not sent to/);
      assert.deepEqual([lines(res, "agent prompt ").length, lines(res, "pane close ")], [1, []]);
      nothingKept(w);

      // Saved during the round.
      [w, res] = start((_, save) => ({ prompts: [save] }));
      res = await res;
      assertStop(res, /round of HX-002 is back in pane w1:p9, which is left open, but agy has a permission rule/);
      assert.match(res.out, /nothing was captured or counted/);
      assert.deepEqual([lines(res, "agent prompt ").length, lines(res, "pane close ")], [1, []]);
      nothingKept(w);
      noSecret(res);

      // The comparison of what a read-only round may not change stands beside it.
      [w, res] = start((at, save) => ({ prompts: [`${save}; echo x > ${q(path.join(at.code, "new"))}`] }));
      res = await res;
      assertStop(res, /changed the working tree; .*Also, agy has a permission rule/);
      nothingKept(w);
    }
  }
});

const STALLED = { raw: failure("agent_prompt_stalled", "no activity") };
// The prompt the relay sends in these worlds, as it reaches the host.
const promptOf = (w, role) => `/spartan Open \`spartan/tasks/0042-x.md\` (handoff ${REVIEW}).\n\nAct as ${role}. Do the round.\n\nPaths under \`spartan/\` and \`.spartan-relay/\` are relative to the operational root: \`${w.ops}\`.\n\nEnd your response with one final line that reads SPARTAN-VERDICT: followed by that verdict.`;
const WAITS = failure("timeout", "timed out");

scenario("a dropped Enter is pressed only after a check, and only while the box still holds the whole prompt", async (make) => {
  for (const [role, binding] of ROLES) {
    for (const args of [[], ["--no-pane-guard"]]) {
      const start = async (over) => {
        const w = make({ agy: true, task: { role } });
        bind(w, [binding]);
        const full = held(promptOf(w, role));
        const name = `sp-${session(w).name.split("-")[1]}-0042-${role}-impl`;
        // What the session shows: idle until its prompt was sent, then the full box.
        const shows = (screen) => `printf '%s' ${q(screen)} > "$F/screen-${name}"`;
        const { prompts = [], ...rest } = over({ w, full, shows, save: `rules ${file(w, "bad", BAD)}` });
        return [w, await relay(w, review(w, { args, prompts: [{ raw: `${shows(full)}; ${STALLED.raw}` }, ...prompts], ...rest }))];
      };
      const keys = (res) => lines(res, "agent send-keys ");

      let [w, res] = await start(({ w: at, shows }) => ({ at: { "agent-send-keys.1": shows(IDLE) }, prompts: [becomes(at, DONE)] }));
      assert.equal(res.status, 0, res.out);
      assert.equal(keys(res).length, 1);
      const order = res.calls.split("\n").filter((l) => /^(agy|agent read \S+-impl --source recent |agent send-keys|agent prompt \S+-impl)/.test(l)).map((l) => l.split(" ").slice(0, 2).join(" "));
      const key = order.indexOf("agent send-keys");
      assert.deepEqual(order.slice(key - 3, key + 1), ["agent read", "agy -p", "agent read", "agent send-keys"]);
      assert.deepEqual(captureNames(w).length, 1);

      // A rule is saved while the prompt sits in the box: the third check is the one before the Enter.
      [w, res] = await start(({ save }) => ({ at: { "agy.3": save } }));
      assertStop(res, /HX-002's prompt is still unsent in the input box of \S+ \(pane w1:p9\), and it must not be sent: agy has a permission rule/);
      assert.deepEqual([keys(res), lines(res, "pane close ")], [[], []]);
      assert.deepEqual(captureNames(w), []);
      noSecret(res);

      // The round's time ends during that check: what it found is still what the message says.
      [w, res] = await start(({ save }) => ({ at: { "agy.3": `${save}; pass 36000` } }));
      assertStop(res, /it must not be sent: agy has a permission rule/);
      assert.deepEqual(keys(res), []);

      // A question opens while that check runs.
      [w, res] = await start(({ shows }) => ({ at: { "agy.3": shows(COMMAND) }, waits: Array(30).fill(WAITS) }));
      assert.equal(res.status, 2, res.out);
      assert.deepEqual(keys(res), []);
    }
  }
});

scenario("every new session opens in a new pane, whose shell has to run the same agy", async (make) => {
  // A free pane of the same host is not used again, by a reviewer or by a producer.
  const free = { pane_id: "w1:p5", label: "left", host: "antigravity", title: "left", width: 100, tab: "t9" };
  let w = make({ agy: true });
  bind(w);
  let res = await relay(w, review(w, { panes: [free] }));
  assert.equal(res.status, 0, res.out);
  assert.match(lines(res, "agent start ")[0], / --pane w1:p9 /);
  w = make({ agy: true, task: WRITABLE });
  bind(w);
  res = await relay(w, { agents: [], panes: [free], screen: IDLE, prompts: [becomes(w, HX3_DONE)] });
  assert.equal(res.status, 0, res.out);
  assert.match(lines(res, "agent start ")[0], / --pane w1:p9 /);

  const other = "/made-up-secret";
  for (const [does, says] of [
    [`HOME=${other}`, /has another home folder than the relay/],
    ["cd /", /is in another folder than the checkout/],
    ['mkdir "$F/other"; cp "$(command -v agy)" "$F/other/agy"; PATH="$F/other:$PATH"', /runs another agy than the relay, or an alias or a function/],
    ["agy() { :; }", /runs another agy than the relay, or an alias or a function/],
    [`alias agy='${other}'`, /runs another agy than the relay, or an alias or a function/],
    ["FISH_VERSION=4", /is fish/],
    ["exit 0", /did not say which agy it runs/],
  ]) {
    for (const [role, binding] of [...ROLES, ["implementer", "implementer"]]) {
      w = make({ agy: true, task: role === "implementer" ? WRITABLE : { role } });
      bind(w, [binding]);
      res = await relay(w, { ...review(w, { at: { "pane-run.1": does } }), ...(role === "implementer" ? { agents: [] } : {}) });
      assertStop(res, says);
      assert.deepEqual([checks(res), lines(res, "agent start ").length, lines(res, "pane close ")], [0, 0, ["pane close w1:p9"]], does);
      noSecret(res);
      nothingKept(w);
    }
  }
  // The pane gets the host's own variables, and the check has them too.
  w = make({ agy: true });
  bind(w, ["reviewer.implementation"]);
  hosts(w, { Antigravity: { env: { HOME: path.join(w.dir, "elsewhere") } } });
  fs.cpSync(w.home, path.join(w.dir, "elsewhere"), { recursive: true });
  w.skill = path.join(w.dir, "elsewhere", ".agents", "skills", "spartan");
  res = await relay(w, review(w, { at: { "pane-run.1": `HOME=${q(path.join(w.dir, "elsewhere"))}` } }));
  assert.equal(res.status, 0, res.out);
  assert.equal(checkOf(w).home, path.join(w.dir, "elsewhere"));
  assert.deepEqual(argvOf(w), flags(w, { mode: "reviewer" }));
});

// The writable rounds for which the relay opens a session: the task, and the rows it needs.
const VERIFIER = { ...WRITABLE, role: "verifier" };
const PLANNER = { ...WRITABLE, role: "planner", type: "planning", current: "planner" };
const WRITERS = [["an implementer", WRITABLE, ["implementer"]], ["a planner", PLANNER, ["planner"]], ["a verifier", VERIFIER, ["implementer", "verifier"]], ["the session that records a review", {}, ["implementer", "reviewer.implementation"]]];
const TOUCHED = ["agent start ", "agent prompt ", "agent send-keys "];

scenario("a writable session is started only when agy accepts its arguments", async (make) => {
  const neutral = /✋ .*agy could not validate the launch arguments for model `gemini-4-neon`, effort `max` \(sent as `xhigh`\)\. No session was started\. Check the available combinations with `agy models`, or start agy once to see the error\.\s*$/;
  const refusedBy = async (what, task, roles, does, args = []) => {
    const w = make({ agy: true, task });
    bind(w, roles, { effort: "max" });
    const res = await relay(w, { args, agents: [], screen: IDLE, at: { "agy.1": does } });
    assertStop(res, neutral);
    assert.deepEqual([checks(res), ...TOUCHED.map((call) => lines(res, call).length), lines(res, "pane close ")], [1, 0, 0, 0, ["pane close w1:p9"]], what);
    noSecret(res);
    nothingKept(w);
  };
  for (const [who, task, roles] of WRITERS) {
    for (const args of [[], ["--no-pane-guard"]]) await refusedBy(who, task, roles, WRONG_PAIR, args);
  }
  for (const does of ["echo secret >&2; exit 1", "kill -9 $$", `printf '%s\\n' ${q(INIT)}; exit 1`]) await refusedBy(does, WRITABLE, ["implementer"], does);
  for (const what of ["no output", "not JSON", "a result after it"]) await refusedBy(what, WRITABLE, ["implementer"], `printf '%s' ${q(NOT_INIT[what])}; exit 0`);
});

scenario("a writable session is started with the arguments that were checked, and not checked again", async (make) => {
  for (const [who, task, roles] of WRITERS) {
    const w = make({ agy: true, task });
    bind(w, roles, { effort: "max" });
    const res = await relay(w, { agents: [], screen: IDLE, prompts: [becomes(w, task === PLANNER ? { ...HX3_DONE, type: "planning", current: "planner" } : HX3_DONE)], rules: BAD });
    // A saved rule stops the review that follows, never the writable session.
    const writable = lines(res, "agent start ").length;
    assert.ok(writable >= 1, `${who}: ${res.out}`);
    assert.deepEqual(checkOf(w, 1).args, [...argvOf(w, 1), ...EMPTY], who);
    assert.equal(checkOf(w, 1).stdin, "");
    if (task !== WRITERS[3][1]) {
      assert.equal(res.status, 0, `${who}: ${res.out}`);
      assert.deepEqual([checks(res), writable, lines(res, "pane run ").length], [1, 1, 1], who);
    }
  }
  // An override that switches slash commands off or asks for other formats: the check still wins.
  const own = ["--mode", "accept-edits", "--disable-slash-commands", "--settings", '{"disableSlashCommands":true}', "--input-format", "text", "--output-format", "json"];
  let w = make({ agy: true, task: WRITABLE });
  bind(w, ["implementer"]);
  hosts(w, { Antigravity: { producer: own } });
  let res = await relay(w, { agents: [], screen: IDLE, prompts: [becomes(w, HX3_DONE)] });
  assert.equal(res.status, 0, res.out);
  assert.deepEqual(argvOf(w).slice(0, own.length), own);
  assert.deepEqual(checkOf(w), { cwd: w.code, home: w.home, args: [...argvOf(w), ...EMPTY], stdin: "" });
  // Without a row the message names no pair.
  w = make({ agy: true, task: { ...WRITABLE, host: "Antigravity" } });
  res = await relay(w, { agents: [], screen: IDLE, at: { "agy.1": WRONG_PAIR } });
  assertStop(res, /agy could not validate the launch arguments\. No session was started\. /);
  // A session that is already live is not asked about: it keeps the model it was started with.
  w = make({ agy: true, task: { ...WRITABLE, host: "Antigravity" } });
  bind(w, ["implementer"]);
  res = await relay(w, { agents: [session(w, { agent: "agy", name: producerOf(w) })], screen: IDLE, at: { "agy.1": WRONG_PAIR }, prompts: [becomes(w, HX3_DONE)] });
  assert.equal(res.status, 0, res.out);
  assert.match(res.out, /continuing with .* it keeps the model it was started with/);
  assert.deepEqual([checks(res), lines(res, "pane run ")], [0, []]);
});

scenario("neither check runs for another host, a dry run or doctor", async (make) => {
  for (const task of [{}, WRITABLE]) {
    let w = make({ agy: true, task });
    const res = await relay(w, task === WRITABLE ? { agents: [], prompts: [becomes(w, HX3_DONE)] } : { prompts: [":", becomes(w, DONE)] });
    assert.equal(res.status, 0, res.out);
    assert.deepEqual([checks(res), lines(res, "pane run ")], [0, []]);
    w = make({ agy: true, task });
    bind(w);
    for (const args of [["--dry-run"], ["--dry-run", "--no-pane-guard"]]) assert.equal(checks(await relay(w, { args, rules: BAD })), 0);
    cli(w, "doctor"); // which fails when agy is started
  }
});

runScenarios("Antigravity: launch arguments, the skill and the checks before a session");
