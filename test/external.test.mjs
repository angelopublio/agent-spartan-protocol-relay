// Runs whose task lives outside the checkout, the run lock, and sessions that ask a question
// as they open, end to end: the real binary in temporary repositories against the stand-in for
// the `herdr` CLI in herdr-stand-in.mjs.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { agentNames, authorRole } from "../src/core/names.mjs";
import { ADDED, ADDED_TYPED, DIRECTORY, FOLDER, ORDINARY, QUESTIONS } from "./questions.mjs";
import {
  answer, assertRefused, assertStop, becomes, BIN, callsOf, captureNames, COUNTED, DIALOG, DONE,
  environment, failure, git, HANG, HX3_DONE, keep, leaveLock, listing, lockOf, lockText,
  NOT_READY, notified, opening, producerOf, PROMPTED_HANG, q, raw, readsBefore, relay,
  repository, REVIEW, roundOf, runScenarios, say, scenario, script, session, snapshotOf, start, status,
  taskText, TIMEOUT, typed, until, WRITABLE,
} from "./herdr-stand-in.mjs";

const ACTION = fileURLToPath(new URL("../adapters/herdr/actions/run-relay.mjs", import.meta.url));


scenario("a run in a linked worktree works there, and keeps the task and its captures in the other repository", async (make) => {
  const w = make();
  const worktree = path.join(w.dir, "elsewhere", "worktree");
  git(w.code, "worktree", "add", worktree);
  const res = await relay(w, { cwd: worktree, agents: [session(w, { checkout: worktree })], prompts: [":", becomes(w, DONE)] });
  assert.equal(res.status, 0, res.out);
  assert.match(res.calls, new RegExp(`^tab create .*--cwd ${worktree} `, "m"));
  assert.match(res.calls, new RegExp(`^agent start sp-\\w+-0042-reviewer-impl --kind claude .*--add-dir ${w.ops}`, "m"));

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

scenario("AGENTS.md and the setting that do not agree stop a run and a dry run before any agent is opened", async (make) => {
  const w = make();
  const local = path.join(w.code, "spartan", "tasks", "0042-x.md");
  fs.mkdirSync(path.dirname(local), { recursive: true });
  fs.writeFileSync(local, taskText()); // the checkout could answer, and must not
  const says = (value) => fs.writeFileSync(path.join(w.code, "AGENTS.md"), `# R\n\n## Spartan tasks\n\nStorage: ${value}\n`);
  const unset = () => spawnSync("git", ["-C", w.code, "config", "--local", "--unset-all", "spartan.opsRoot"]);
  const both = async (check) => {
    for (const args of [[], ["--dry-run"]]) {
      for (const task of [w.task, local]) {
        const res = await relay(w, { task, args });
        check(res);
        assert.equal(res.calls, ""); // the multiplexer is not even asked
      }
    }
  };
  says("repository");
  await both((res) => assertRefused(res, /the two disagree/));
  says("elsewhere");
  await both((res) => assertRefused(res, /it needs one line with one of two values/));
  says("external");
  git(w.code, "config", "--local", "spartan.opsRoot", path.join(w.code, "spartan"));
  await both((res) => assertRefused(res, /belongs to this same repository/));
  unset();
  await both((res) => assertRefused(res, /"Storage: external", and spartan\.opsRoot is not set/));

  git(w.code, "config", "--local", "spartan.opsRoot", w.ops);
  const away = await relay(w, { args: ["--dry-run"] });
  assert.equal(away.status, 0, away.out);
  unset();
  says("repository");
  const here = await relay(w, { args: ["--dry-run"], task: local });
  assert.equal(here.status, 0, here.out);
});

for (const [what, external] of [["another repository", true], ["the main checkout itself", false]]) {
  scenario(`a second run of one task from another worktree is refused when the tasks are in ${what}`, async (make) => {
    for (const mainFirst of [true, false]) {
      const w = make({ external, configured: true, task: WRITABLE });
      const worktree = path.join(w.dir, "worktree");
      git(w.code, "worktree", "add", worktree);
      const [first, second] = mainFirst ? [w.code, worktree] : [worktree, w.code];
      const agents = [session(w, { checkout: first }), session(w, { checkout: second, pane_id: "w1:p3" })];
      const run = start(w, { cwd: first, agents, prompts: [raw(PROMPTED_HANG)] });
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

  start(w, { prompts: [raw(PROMPTED_HANG)] });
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
  // An unnamed session is not taken for the producer, also when no other agent is there.
  for (const cwd of [other, w.code]) {
    const res = await relay(w, { agents: [session(w, { name: undefined, cwd })] });
    assertRefused(res, /no live implementer session can record the result of HX-002, and AGENTS\.md has no implementer row/);
    assert.doesNotMatch(res.calls, /agent rename/);
  }
  // Inside the checkout the session --producer names is adopted, and only then renamed.
  const res = await relay(w, { args: ["--producer", "w1:p2"], agents: [session(w, { name: undefined })], prompts: [":", becomes(w, DONE)] });
  assert.equal(res.status, 0, res.out);
  assert.match(res.calls, /agent rename w1:p2 sp-\w+-0042-implementer/);
});

scenario("a run that ended while its producer works is not followed by another prompt", async (make) => {
  for (const signal of ["SIGINT", "SIGTERM", "SIGKILL"]) {
    const w = make({ task: WRITABLE });
    const run = start(w, { prompts: [raw(PROMPTED_HANG)] });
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
    for (const [snapshots, says] of [
      ...["working", "blocked", "unknown"].map((s) => [[snapshotOf([session(w, { agent_status: s })])], new RegExp(`that agent is ${s}`)]),
      [[fails], /could not say what that agent is doing \(server_down/],
      [["printf '{}\\n'"], /could not say what that agent is doing/],
      // One idle reading is not enough.
      [[snapshotOf([session(w)]), snapshotOf([session(w, { agent_status: "working" })])], /that agent is working/],
    ]) {
      const res = await relay(w, { snapshots });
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
      [written, WRITABLE, /HX-003 was sent to agent sp-\w+-0042-implementer, pane w1:p2 .*still the outstanding handoff.*half done/],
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

  const lookup = await relay(w, { snapshots: [`printf '{"error":{"code":"server_down","message":"no server"}}\\n'; exit 1`] });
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
  const own = session(w, { name: agentNames("sp", w.code, "0042").old("producer") });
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
  assert.match((await relay(w, { args: ["--dry-run"] })).out, /lock: held by the checkout .*gone\); HX-002 is out with sp-\w+-0042-implementer in pane w1:p2/);
  assert.equal(lockText(w), left);
});

scenario("the name agent-name prints in a worktree is the one the run adopts there", async (make) => {
  const w = make();
  const worktree = path.join(w.dir, "worktree");
  git(w.code, "worktree", "add", worktree);
  const name = spawnSync(process.execPath, [BIN, "agent-name", w.task, "implementer"], { cwd: worktree, encoding: "utf8" }).stdout.trim();
  const res = await relay(w, { cwd: worktree, agents: [session(w, { checkout: worktree, name })], prompts: [":", becomes(w, DONE)] });
  assert.equal(res.status, 0, res.out);
  assert.ok(res.out.includes(`session ${name} (pane w1:p2) as the implementer`), res.out);
});

scenario("a host that cannot reach the other folder is refused by name", async (make) => {
  const w = make();
  for (const [task, says] of [
    [{ host: "Cursor" }, /Cursor as reviewer is not supported/],
    [{ ...WRITABLE, host: "Grok" }, /Grok as producer is not supported/],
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

// Binds roles to Grok in the checkout's own AGENTS.md.
function bindGrok(w, ...bindings) {
  const rows = bindings.map((b) => `| ${b} | Grok | personal | grok-model | high |\n`).join("");
  fs.writeFileSync(path.join(w.code, "AGENTS.md"), `# R\n\n## Agent hosts\n\n| Binding | Host | Client context | Model | Effort |\n| --- | --- | --- | --- | --- |\n${rows}`);
  git(w.code, "add", "AGENTS.md");
  git(w.code, "commit", "-m", "bind");
}
const launchOf = (res) => res.calls.match(/^agent start .*$/m)?.[0] || "";

scenario("Grok reviews from the checkout, read-only and with no folder argument, when the tasks are elsewhere", async (make) => {
  const w = make();
  bindGrok(w, "reviewer.implementation", "arbiter.implementation");
  const flags = "--sandbox read-only -m grok-model --reasoning-effort high";

  for (const role of ["reviewer", "arbiter"]) {
    fs.writeFileSync(w.task, taskText({ role, host: "Grok" }));
    const dry = await relay(w, { args: ["--dry-run"] });
    assert.equal(dry.status, 0, dry.out);
    assert.match(dry.out, new RegExp(`^.*launch: herdr agent start sp-\\w+-0042-${role}-impl --kind grok --pane <new> -- ${flags}$`, "m"));
  }

  // The same host is still not adopted as the producer.
  fs.writeFileSync(w.task, taskText({ host: "Grok" }));
  assertRefused(await relay(w, { agents: [session(w, { agent: "grok" })] }), /Grok as producer is not supported/);

  const res = await relay(w, { prompts: [":", becomes(w, DONE)] });
  assert.equal(res.status, 0, res.out);
  assert.match(res.calls, new RegExp(`^tab create .*--cwd ${w.code} `, "m"));
  assert.match(launchOf(res), /^agent start sp-\w+-0042-reviewer-impl --kind grok /);
  assert.equal(launchOf(res).split(" -- ")[1], flags);
  assert.deepEqual(captureNames(w), [COUNTED]);
  assert.equal(fs.readFileSync(path.join(w.captures, COUNTED), "utf8").trim(), answer("APPROVED").trim());
  const prompts = res.calls.split(/^(?=agent )/m).filter((c) => c.startsWith("agent prompt"));
  assert.equal(prompts.length, 2);
  assert.ok(prompts[1].startsWith(`agent prompt ${session(w).name} `), prompts[1]);
  assert.match(prompts[1], new RegExp(`output is in \`\\.spartan-relay/0042/${COUNTED}\``));
  assert.equal(git(w.code, "status", "--porcelain", "--ignored"), "");
});

// Adds a `## Spartan tasks` section with one line to the checkout's own AGENTS.md.
function limitLine(w, line) {
  fs.appendFileSync(path.join(w.code, "AGENTS.md"), `\n## Spartan tasks\n\n${line}\n`);
}
const PHASES = [["plan", "planning"], ["implementation", "implementation"]];

scenario("a dry run uses the line's limit, the option's or the default in both phases, and says which", async (make) => {
  for (const [line, args, limit, origin] of [
    ["Review cycles: 5", [], 5, "AGENTS.md"],
    ["Review cycles: 5", ["--max-cycles", "3"], 3, "--max-cycles"],
    ["Storage: external", [], 3, "default"],
  ]) {
    const w = make();
    limitLine(w, line);
    for (const [phase, type] of PHASES) {
      fs.writeFileSync(w.task, taskText({ type }));
      const res = await relay(w, { args: ["--dry-run", ...args] });
      assert.equal(res.status, 0, res.out);
      assert.ok(res.out.includes(` review limit: ${limit} per phase (${origin})\n`), res.out);
      assert.ok(res.out.includes(` ${phase} phase: review 1 of ${limit}; captured so far: none\n`), res.out);
    }
  }
});

scenario("a run stops at the limit the line gives, in both phases, and at the option's", async (make) => {
  const cases = [...PHASES.map(([phase, type]) => [phase, type, "Review cycles: 2", [], 2, "AGENTS.md"]), ["implementation", "implementation", "Review cycles: 5", ["--max-cycles", "2"], 2, "--max-cycles"]];
  for (const [phase, type, line, args, limit, origin] of cases) {
    const w = make({ task: { handoff: "HX-003", next: "HX-004", type } });
    limitLine(w, line);
    keep(w, `HX-002-${phase}-review.txt`);
    const res = await relay(w, { args, output: answer("CHANGES_REQUESTED"), agents: [session(w, { name: agentNames("sp", w.code, "0042").for(authorRole(phase)) })], prompts: [":", becomes(w, { handoff: "HX-004", next: "HX-006", type })] });
    assert.ok(res.out.includes(` review limit: ${limit} per phase (${origin})\n`), res.out);
    assert.ok(res.out.includes(` ${phase} phase: review 2 of ${limit}; captured so far: HX-002\n`), res.out);
    assertStop(res, new RegExp(`${phase} review limit \\(${limit}\\) reached: HX-002, HX-004 `));
    assert.equal(res.calls.match(/^agent start /gm).length, 1); // one more review, and no other
    assert.equal(lockText(w), null);
  }
});

scenario("the last review the line allows leads to the bound arbiter", async (make) => {
  const w = make({ task: { handoff: "HX-003", next: "HX-004" } });
  bindGrok(w, "arbiter.implementation");
  limitLine(w, "Review cycles: 2");
  keep(w, COUNTED);
  const res = await relay(w, {
    output: answer("CHANGES_REQUESTED"),
    prompts: [":", becomes(w, { handoff: "HX-004", next: "HX-005", role: "arbiter", host: "Grok" }), ":", becomes(w, { handoff: "HX-005", next: "none", status: "completed" })],
  });
  assert.equal(res.status, 0, res.out);
  assert.match(res.calls, /This was review 2 of 2 for the implementation phase and it did not approve\./);
  assert.match(res.calls, /^agent start sp-\w+-0042-arbiter-impl --kind grok /m);
  assert.deepEqual(captureNames(w), [COUNTED, "HX-004-implementation-review.txt", "HX-005-implementation-arbitration.txt"]);
});

scenario("a limit lowered to the captured reviews, or below them, stops the run before another one, also with an arbiter bound", async (make) => {
  for (const [limit, arbiter] of [[2, false], [2, true], [3, false], [3, true]]) {
    const w = make({ task: { handoff: "HX-007", next: "HX-008" } });
    if (arbiter) bindGrok(w, "arbiter.implementation");
    limitLine(w, `Review cycles: ${limit}`);
    const names = ["HX-002", "HX-004", "HX-006"].map((id) => `${id}-implementation-review.txt`);
    for (const name of names) keep(w, name, `${name}\n${answer("CHANGES_REQUESTED")}`);
    const res = await relay(w);
    assertRefused(res, new RegExp(`implementation review limit \\(${limit}\\) reached: HX-002, HX-004, HX-006 are captured`));
    assert.deepEqual(captureNames(w), names);
    for (const name of names) assert.equal(fs.readFileSync(path.join(w.captures, name), "utf8"), `${name}\n${answer("CHANGES_REQUESTED")}`);
    assert.equal(lockText(w), null);
  }
});

scenario("an arbiter whose turn has come still rules when the limit is lowered below the captured reviews", async (make) => {
  const w = make({ task: { handoff: "HX-004", next: "HX-005", role: "arbiter", host: "Grok" } });
  bindGrok(w, "arbiter.implementation");
  limitLine(w, "Review cycles: 1");
  const names = ["HX-002", "HX-004"].map((id) => `${id}-implementation-review.txt`);
  for (const name of names) keep(w, name);
  const res = await relay(w, { prompts: [":", becomes(w, { handoff: "HX-005", next: "none", status: "completed" })] });
  assert.equal(res.status, 0, res.out);
  assert.ok(res.out.includes(" review limit: 1 per phase (AGENTS.md)\n"), res.out);
  assert.deepEqual(captureNames(w), [...names, "HX-005-implementation-arbitration.txt"]);
});

scenario("a review limit that is not valid stops a run and a dry run before the multiplexer is asked", async (make) => {
  for (const line of ["Review cycles: three", "Review cycles: 3\nReview cycles: 3"]) {
    const w = make();
    limitLine(w, line);
    for (const args of [[], ["--dry-run"], ["--max-cycles", "2"], ["--dry-run", "--max-cycles", "2"]]) {
      const res = await relay(w, { args });
      assertRefused(res, /AGENTS\.md says "Review cycles: .*Write one line such as "Review cycles: 3"/);
      assert.equal(res.calls, "");
      assert.equal(lockText(w), null);
    }
  }
});

scenario("Grok's reviewer is read-only with nothing configured, and the repository's hosts.json replaces its flags", async (make) => {
  for (const [override, flags] of [[null, "--sandbox read-only"], [["--sandbox", "custom"], "--sandbox custom"]]) {
    const w = make({ external: false, task: { host: "Grok" } });
    if (override) {
      fs.mkdirSync(path.join(w.code, ".spartan-relay"), { recursive: true });
      fs.writeFileSync(path.join(w.code, ".spartan-relay", "hosts.json"), JSON.stringify({ Grok: { reviewer: override } }));
    }
    const res = await relay(w, { prompts: [":", becomes(w, DONE)] });
    assert.equal(res.status, 0, res.out);
    assert.match(launchOf(res), / --kind grok /);
    assert.equal(launchOf(res).split(" -- ")[1], flags);
  }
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

const SETTLED = 11; // readings a second apart that span the settling time

function assertWentOn(w, res, { questionReads, titles }) {
  assert.equal(res.status, 0, res.out);
  assert.equal(typed(res).length, 1, res.calls);
  assert.match(typed(res)[0], new RegExp(`^agent prompt ${producerOf(w)} `));
  // The prompt follows the last reading that showed a question, and the settling time after it.
  assert.ok(readsBefore(w, res) >= questionReads + SETTLED, `${readsBefore(w, res)} readings\n${res.calls}`);
  assert.equal(notified(res).length, titles.length, res.calls);
  titles.forEach((title, i) => {
    assert.ok(notified(res)[i].includes("pane w1:p9"), notified(res)[i]);
    assert.ok(notified(res)[i].includes(title), notified(res)[i]);
  });
  assert.doesNotMatch(res.out, /\/path\/to/); // the folder on the screen is not repeated
  assert.equal(lockText(w), null);
}

for (const [name, host, title] of [
  ["FOLDER", "Claude Code", "Trust this folder?"],
  ["ADDED", "Claude Code", "Adding a new directory:"],
  ["ADDED_TYPED", "Claude Code", "Adding a new directory:"],
  ["DIRECTORY", "Grok", "Do you trust the contents of this directory?"],
]) {
  scenario(`a run waits while ${host} asks a question as it opens (${name}), and then sends the round once`, async (make) => {
    const w = make({ external: false, task: { ...WRITABLE, host } });
    const question = QUESTIONS[name];
    const kind = host === "Grok" ? "grok" : "claude";
    const res = await relay(w, {
      agents: [],
      opened: [opening(w, "idle", { agent: kind })],
      screens: { [producerOf(w)]: [question, question, question, question, ORDINARY[kind]()] },
      prompts: [becomes(w, HX3_DONE)],
    });
    assertWentOn(w, res, { questionReads: 4, titles: [title] });
  });
}

scenario("a question that is drawn late, follows another one, or arrives as agent_not_ready is waited for too", async (make) => {
  const clear = ORDINARY.claude();
  const both = ["Trust this folder?", "Adding a new directory:"];
  for (const [what, screens, questionReads, titles, starts] of [
    ["late", [clear, clear, "", clear, clear, clear, clear, clear, ADDED, ADDED, clear], 10, [both[1]]],
    ["with clear readings between", [FOLDER, FOLDER, clear, clear, clear, ADDED, ADDED, clear], 7, both],
    ["with blank and failed readings between", [FOLDER, ...Array(12).fill(""), null, null, ADDED, clear], 16, both],
    ["redrawn once text was typed", [ADDED, ADDED_TYPED, "", ADDED, clear], 4, [both[1]]],
    ["first as agent_not_ready", [FOLDER, clear, ADDED, clear], 3, both, [NOT_READY]],
  ]) {
    const w = make({ task: WRITABLE });
    const opened = starts ? [opening(w, "blocked"), opening(w)] : [opening(w)];
    const res = await relay(w, { agents: [], opened, starts, screens: { [producerOf(w)]: screens }, prompts: [becomes(w, HX3_DONE)] });
    try {
      assertWentOn(w, res, { questionReads, titles });
    } catch (e) {
      e.message = `${what}: ${e.message}`;
      throw e;
    }
  }

  // herdr alone knows of a question: one the screen does not show is announced once.
  const w = make({ task: WRITABLE });
  const res = await relay(w, { agents: [], starts: [NOT_READY], opened: [opening(w, "unknown"), opening(w, "blocked"), opening(w)], screens: { [producerOf(w)]: clear }, prompts: [becomes(w, HX3_DONE)] });
  assertWentOn(w, res, { questionReads: 2, titles: ["waits for your answer"] });
});

scenario("a fresh reviewer is waited for as well", async (make) => {
  const w = make();
  const name = agentNames("sp", w.code, "0042").for("reviewer-implementation");
  const res = await relay(w, {
    opened: [listing([session(w), session(w, { name, pane_id: "w1:p9" })])],
    screens: { [name]: [ADDED, ORDINARY.claude()] },
    prompts: [":", becomes(w, DONE)],
  });
  assert.equal(res.status, 0, res.out);
  assert.equal(notified(res).length, 1);
  assert.equal(typed(res).length, 2);
});

scenario("a session that ends after its question stops the run with nothing sent and no lock", async (make) => {
  const other = (w) => listing([session(w, { name: "someone-else", pane_id: "w1:p5" })]);
  for (const [what, over, title] of [
    ["seen on the screen", (w) => ({ opened: [opening(w), opening(w), other(w)], screens: { [producerOf(w)]: [ADDED, ADDED, null] } }), 'asked "Adding a new directory:"'],
    ["reported as agent_not_ready", (w) => ({ starts: [NOT_READY], opened: [opening(w, "blocked"), other(w)], screens: { [producerOf(w)]: [null] } }), "waited for an answer"],
  ]) {
    const w = make({ task: WRITABLE });
    const res = await relay(w, { agents: [], ...over(w) });
    assertStop(res, /ended while it was opening/);
    assert.ok(res.out.includes(title) && res.out.includes("in pane w1:p9. Nothing was sent."), `${what}: ${res.out}`);
    assert.match(res.out, /trust the folder, and run the same command again\.$/m);
    assert.deepEqual(typed(res), []);
    assert.equal(lockText(w), null);
  }

  // One look that misses the session is not its end, and neither is any before a question.
  const w = make({ task: WRITABLE });
  const res = await relay(w, {
    agents: [],
    opened: [other(w), other(w), other(w), opening(w), other(w), opening(w)],
    screens: { [producerOf(w)]: [ORDINARY.claude(), ORDINARY.claude(), ORDINARY.claude(), ADDED, null, ADDED, ORDINARY.claude()] },
    prompts: [becomes(w, HX3_DONE)],
  });
  assertWentOn(w, res, { questionReads: 6, titles: ["Adding a new directory:"] });

  // herdr stops answering while the question is open.
  const lost = make({ task: WRITABLE });
  const down = await relay(lost, { agents: [], opened: [opening(lost), failure("server_down", "no server")], screens: { [producerOf(lost)]: ADDED } });
  assertStop(down, /server_down: no server\. Nothing was sent/);
  assert.deepEqual(typed(down), []);
  assert.equal(lockText(lost), null);
});

scenario("a signal while a question is open stops the run as in every other wait", async (make) => {
  const w = make({ task: WRITABLE });
  fs.writeFileSync(path.join(w.bin, "sleep"), `#!/bin/sh\n: > "$FAKE_HERDR/sleeping"\n${HANG}\n`, { mode: 0o755 });
  const run = start(w, { agents: [], opened: [opening(w)], screens: { [producerOf(w)]: ADDED } });
  await until("the wait", () => fs.existsSync(path.join(w.fake, "sleeping")));
  assert.notEqual(lockText(w), null);
  const ended = await run.stop("SIGINT");
  assert.equal(ended.code, 130, run.out);
  assert.equal(run.out.match(/⏹/g).length, 1, run.out);
  assert.doesNotMatch(run.out, /✋/);
  assert.deepEqual(typed({ calls: callsOf(w) }), []);
  assert.equal(lockText(w), null);
});

scenario("a screen that only quotes a question is prompted without a notification", async (make) => {
  const w = make({ external: false, task: WRITABLE });
  const res = await relay(w, { agents: [], opened: [opening(w)], screens: { [producerOf(w)]: ORDINARY.claude(FOLDER + ADDED + DIRECTORY) }, prompts: [becomes(w, HX3_DONE)] });
  assertWentOn(w, res, { questionReads: 0, titles: [] });
});

scenario("--no-pane-guard reads no screen while a session opens, and still waits for agent_not_ready", async (make) => {
  const args = ["--no-pane-guard"];
  let w = make({ external: false, task: WRITABLE });
  let res = await relay(w, { args, agents: [], opened: [opening(w)], screens: { [producerOf(w)]: ADDED }, prompts: [becomes(w, HX3_DONE)] });
  assert.equal(res.status, 0, res.out);
  assert.doesNotMatch(res.calls, /^agent read/m);
  assert.deepEqual(notified(res), []);

  w = make({ external: false, task: WRITABLE });
  res = await relay(w, { args, agents: [], starts: [NOT_READY], opened: [opening(w, "blocked"), opening(w, "blocked"), opening(w)], prompts: [becomes(w, HX3_DONE)] });
  assert.equal(res.status, 0, res.out);
  assert.doesNotMatch(res.calls, /^agent read/m);
  assert.equal(notified(res).length, 1);
  assert.ok(res.calls.slice(0, res.calls.indexOf("agent prompt")).match(/^api snapshot/gm).length >= 2 + SETTLED, res.calls);
});

scenario("a prompt that never started points at the pane first, and names a question that is open there", async (make) => {
  const stalled = raw(failure("agent_prompt_stalled", "no activity"));
  for (const external of [true, false]) {
    const w = make({ external, task: WRITABLE });
    const quiet = await relay(w, { prompts: [stalled], waits: [TIMEOUT], screens: { [session(w).name]: ORDINARY.claude() } });
    assertStop(quiet, /never started working on the prompt within 120 s\. Read pane w1:p2: a question may be open there, .*Only if the pane is idle and shows neither, check that "\/spartan" is how this host invokes Spartan/);
    if (external) assert.ok(quiet.out.includes(`invokes Spartan. The run lock ${lockOf(w)} stays in place`), quiet.out);
    else assert.match(quiet.out, /invokes Spartan$/m); // nothing follows, so nothing is added
    if (external) fs.rmSync(lockOf(w));

    // The question is drawn only after the relay has stopped looking for a dropped Enter.
    const held = `${"▄".repeat(40)}\n  [Pasted text #1 +6 lines]\n${"▀".repeat(40)}\n`;
    const asked = await relay(w, { prompts: [stalled], waits: [TIMEOUT], screens: { [session(w).name]: [ORDINARY.claude(), held, held, held, FOLDER] } });
    assertStop(asked, /HX-003's prompt went to .*that pane now has a choice open: "Trust this folder\?"/);
    assert.doesNotMatch(asked.out, /invokes Spartan/);
    assert.equal(asked.calls.match(/^agent send-keys/gm).length, 3);
    assert.equal(notified(asked).length, 1);
    if (external) assert.match(asked.out, /--no-pane-guard\. The run lock/);
  }
});

scenario("a disk without hard links stops the run before any agent opens", async (make) => {
  const w = make({ task: WRITABLE });
  const preload = path.join(w.dir, "no-links.cjs");
  fs.writeFileSync(preload, `require("node:fs").linkSync = () => { throw Object.assign(new Error("ENOTSUP: operation not supported on socket, link"), { code: "ENOTSUP" }); };\n`);
  w.env = { NODE_OPTIONS: `--require ${JSON.stringify(preload)}` };
  const res = await relay(w, { agents: [] });
  assertRefused(res, /its file system has no hard links \(ENOTSUP\), as on ExFAT and FAT disks/);
  assert.match(res.out, /Keep the repository that holds the operational root on a disk that has them/);
  assert.doesNotMatch(res.out, /not supported on socket/);
  assert.deepEqual(fs.readdirSync(path.dirname(lockOf(w))), []);
});

runScenarios("tasks kept outside the checkout, the run lock, and sessions that ask a question as they open");
