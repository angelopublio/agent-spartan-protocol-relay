// Which session each round goes to, end to end: the names and titles of the sessions the relay
// opens, the panes it uses again, the sessions it finds, sets aside, replaces and closes, and
// what it confirms before it types, renames or closes anything. The real binary runs in
// temporary repositories against the stand-in for the `herdr` CLI in herdr-stand-in.mjs.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { agentNames } from "../src/core/names.mjs";
import {
  BIN, COUNTED, DONE, HX3_DONE, REVIEW, TIMEOUT, WRITABLE, answer, assertRefused, assertStop,
  becomes, captureNames, failure, git, keep, leaveLock, lockText, q, raw, relay, repository,
  roundOf, runScenarios, say, scenario, session, status, taskText,
} from "./herdr-stand-in.mjs";

const PHASES = [["plan", "planning", "planner"], ["implementation", "implementation", "implementer"]];
const MODELS = { planner: "claude-opus-5-6", implementer: "claude-opus-5-6", reviewer: "claude-sonnet-5-6", arbiter: "claude-haiku-5-5" };

// Binds roles to Claude Code, each with a model of its own, or to the host `hosts` names.
function bind(w, roles = ["planner", "reviewer.plan", "arbiter.plan", "implementer", "reviewer.implementation", "arbiter.implementation"], hosts = {}) {
  const rows = roles.map((r) => `| ${r} | ${hosts[r] || "Claude Code"} | personal | ${hosts[r] ? "gpt-6.1-terra" : MODELS[r.split(".")[0]]} | high |\n`).join("");
  fs.writeFileSync(path.join(w.code, "AGENTS.md"), `# R\n\n## Agent hosts\n\n| Binding | Host | Client context | Model | Effort |\n| --- | --- | --- | --- | --- |\n${rows}`);
  git(w.code, "add", "AGENTS.md");
  git(w.code, "commit", "-m", "bind");
}

const names = (w) => agentNames("sp", w.code, "0042");
const lines = (res, start) => res.calls.split("\n").filter((l) => l.startsWith(start));
const started = (res) => lines(res, "agent start ").map((l) => l.split(" ")[2]);
const promptedNames = (res) => lines(res, "agent prompt ").map((l) => l.split(" ")[2]);
const closed = (res) => lines(res, "pane close ").map((l) => l.split(" ")[2]);
const renamed = (res) => lines(res, "agent rename ");
const says = (verdict) => `printf '%s' ${q(answer(verdict))} > "$F/output"`;
const FAILS = `printf 'fail server_down "no server"\\n' > "$F/snapshot.1"`; // no answer from here on
const DOWN = 'fail server_down "no server"'; // one call that fails
const NO_LIST = "printf '{}\\n'; exit 0"; // an answer that says nothing
const STALLED = failure("agent_prompt_stalled", "no activity");
const HELD = `${"▄".repeat(40)}\n  [Pasted text #1 +6 lines]\n${"▀".repeat(40)}\n`;
const COCKPIT = { pane_id: "w1:p1", label: "cockpit" };
const MARKED = (title, over = {}) => ({ pane_id: "w1:p5", label: title, host: "claude-code", title, ...over });

function assertDone(res) {
  assert.equal(res.status, 0, res.out);
}
// Nothing typed into the pane or its session, and neither of them renamed, marked or closed.
function assertUntouched(res, pane, ...held) {
  assert.doesNotMatch(res.calls, new RegExp(`^(agent rename|pane rename|pane close|pane report-metadata) ${pane}\\b`, "m"), res.out);
  for (const name of held) assert.doesNotMatch(res.calls, new RegExp(`^agent (prompt|send-keys) ${name}( |$)`, "m"), res.out);
}
function assertNothingOpened(res) {
  assert.doesNotMatch(res.calls, /^(agent start|pane split|tab create|pane rename)/m, res.out);
}
// A case of a loop says which one it was when it fails.
async function each(cases, body) {
  for (const [what, ...rest] of cases) {
    try {
      await body(...rest);
    } catch (e) {
      e.message = `${what}: ${e.message}`;
      throw e;
    }
  }
}

for (const [where, here] of [["beside the relay's pane", "w1:p1"], ["in a tab of their own", null]]) {
  scenario(`every role's session has its name and its pane the title, opened ${where}`, async (make) => {
    const w = make({ task: { handoff: "HX-001", next: "HX-002", role: "planner", type: "planning" } });
    bind(w);
    w.here = here;
    const to = (handoff, next, role, type) => becomes(w, { handoff, next, role, type });
    const res = await relay(w, {
      args: ["--max-cycles", "1"],
      agents: [],
      panes: here ? [{ pane_id: here, label: "relay", width: 8000 }] : [],
      prompts: [
        to("HX-002", "HX-003", "reviewer", "planning"),
        says("CHANGES_REQUESTED"),
        to("HX-003", "HX-004", "arbiter", "planning"),
        says("APPROVED"),
        to("HX-004", "HX-005", "implementer", "implementation"),
        to("HX-005", "HX-006", "reviewer", "implementation"),
        says("CHANGES_REQUESTED"),
        to("HX-006", "HX-007", "arbiter", "implementation"),
        says("APPROVED"),
        becomes(w, { handoff: "HX-007", next: "none", status: "completed" }),
      ],
    });
    assertDone(res);
    const n = names(w);
    const roles = ["planner", "reviewer-plan", "arbiter-plan", "implementer", "reviewer-implementation", "arbiter-implementation"];
    assert.deepEqual(started(res), roles.map((r) => n.for(r)));
    const titles = ["planner (claude opus)", "reviewer plan (claude sonnet)", "arbiter plan (claude haiku)", "implementer (claude opus)", "reviewer implementation (claude sonnet)", "arbiter implementation (claude haiku)"];
    const panes = lines(res, "agent start ").map((l) => l.match(/--pane (\S+)/)[1]);
    assert.deepEqual(lines(res, "pane rename "), titles.map((t, i) => `pane rename ${panes[i]} ${t}`));
    assert.deepEqual(lines(res, "pane report-metadata "), titles.map((t, i) => `pane report-metadata ${panes[i]} --source spartan-relay --token spartan-relay-host=claude-code --token spartan-relay-title=${t}`));
    assert.equal(lines(res, "tab create").length > 0, !here, res.calls);
    // Every verdict went to the phase's own author, and the relay's own sessions are all closed.
    const [planner, implementer] = [n.for("planner"), n.for("implementer")];
    assert.deepEqual(promptedNames(res), [planner, n.for("reviewer-plan"), planner, n.for("arbiter-plan"), planner, implementer, n.for("reviewer-implementation"), implementer, n.for("arbiter-implementation"), implementer]);
    assert.deepEqual([...closed(res)].sort(), [...panes].sort());
    assert.deepEqual(renamed(res), []);
  });
}

scenario("a verdict with no live author goes to a new session of the author's role, and the cockpit is left alone", async (make) => {
  for (const [phase, type, author] of PHASES) {
    await each([
      ["an unnamed cockpit", () => undefined, COCKPIT],
      ["a cockpit an earlier version named", (w) => names(w).old("owner"), { ...COCKPIT, label: "Cockpit" }],
      ["the relay's own pane, with no title", (w) => names(w).old("owner"), { pane_id: "w1:p1", width: 8000 }, "w1:p1"],
    ], async (nameOf, pane, here) => {
      const w = make({ task: { type } });
      bind(w);
      w.here = here;
      const name = nameOf(w);
      const res = await relay(w, { agents: [session(w, { name, pane_id: "w1:p1" })], panes: [pane], prompts: [":", becomes(w, DONE)] });
      assertDone(res);
      const [mine, reviewer] = [names(w).for(author), names(w).for(`reviewer-${phase}`)];
      assert.deepEqual(started(res), [mine, reviewer]);
      assert.match(lines(res, "agent start ")[0], new RegExp(`--kind claude .*--permission-mode acceptEdits --add-dir ${w.ops} --model claude-opus-5-6 --effort high$`));
      // The author gets one prompt, the one that records the verdict.
      assert.deepEqual(promptedNames(res), [reviewer, mine]);
      assert.match(res.calls, new RegExp(`^agent prompt ${mine} /spartan [^\\n]*HX-002\\)\\.\\n\\nA technically read-only reviewer round consumed HX-002 and returned APPROVED`, "m"));
      assertUntouched(res, "w1:p1", name || "w1:p1");
      assert.deepEqual(captureNames(w), [`HX-002-${phase}-review.txt`]);
    });
  }
});

scenario("an author that goes during the review is replaced, and one without a row stops the run before the review", async (make) => {
  let w = make();
  bind(w);
  const gone = await relay(w, { prompts: ["gone w1:p2", becomes(w, DONE)] });
  assertDone(gone);
  const [implementer, reviewer] = [names(w).for("implementer"), names(w).for("reviewer-implementation")];
  assert.deepEqual(started(gone), [reviewer, implementer]);
  assert.deepEqual(promptedNames(gone), [reviewer, implementer]);
  assert.match(gone.calls, new RegExp(`^agent prompt ${implementer} [^]*A technically read-only reviewer round`, "m"));

  // The same with no row to open it from: the stop names the verdict it leaves behind.
  w = make();
  bind(w, ["planner", "reviewer.implementation"]);
  const stuck = await relay(w, { prompts: ["gone w1:p2"] });
  assertStop(stuck, /AGENTS\.md has no implementer row/);
  assert.ok(stuck.out.includes(`The verdict is already captured in ${path.join(w.captures, COUNTED)}`), stuck.out);
  assert.equal(lockText(w), null);

  w = make();
  bind(w, ["planner", "reviewer.implementation"]);
  assertRefused(await relay(w, { agents: [] }), /no live implementer session .*no implementer row .*--producer <name\|pane>/);
});

scenario("--producer may name the cockpit's pane", async (make) => {
  const w = make();
  bind(w);
  const res = await relay(w, { args: ["--producer", "w1:p1"], agents: [session(w, { name: undefined, pane_id: "w1:p1" })], panes: [COCKPIT], prompts: [":", becomes(w, DONE)] });
  assertDone(res);
  const [mine, reviewer] = [names(w).for("implementer"), names(w).for("reviewer-implementation")];
  assert.deepEqual(renamed(res), [`agent rename w1:p1 ${mine}`]);
  assert.deepEqual(promptedNames(res), [reviewer, mine]);
  assert.match(res.out, /your Claude Code session \S+ stays open in pane w1:p1/);
  assert.equal(closed(res).includes("w1:p1"), false);
});

for (const [where, here, tab] of [["beside the relay's pane", "w1:p1", "t1"], ["in the task's tab", null, "t9"]]) {
  scenario(`a pane the relay left free is used again for the same host and retitled, ${where}`, async (make) => {
    const old = "planner (claude sonnet)";
    const title = "implementer (claude opus)";
    const free = MARKED(old, { tab });
    await each([
      ["free", free, true],
      ["no marks", { ...free, host: "", title: "" }],
      ["retitled by hand", { ...free, label: "mine" }],
      ["another host", { ...free, host: "codex" }],
      ["a title of an earlier version", { ...free, label: "sp-claude-code", host: "", title: "" }],
      ["an agent in it", free, false, "agent"],
      ["not at its prompt", { ...free, prompt: "no" }],
      ["another folder", { ...free, cwd: "/elsewhere" }],
    ], async (pane, reused = false, busy = null) => {
      const w = make({ task: WRITABLE });
      bind(w);
      w.here = here;
      const res = await relay(w, {
        agents: busy ? [session(w, { name: "other", pane_id: "w1:p5" })] : [],
        panes: [{ ...pane, width: 100 }, { pane_id: "w1:p1", label: "relay", width: 400 }],
        prompts: [becomes(w, HX3_DONE)],
      });
      assertDone(res);
      const at = lines(res, "agent start ")[0].match(/--pane (\S+)/)[1];
      assert.equal(at === "w1:p5", reused, res.calls);
      assert.deepEqual(lines(res, "pane rename "), [`pane rename ${at} ${title}`]);
      assert.deepEqual(lines(res, "pane report-metadata "), [`pane report-metadata ${at} --source spartan-relay --token spartan-relay-host=claude-code --token spartan-relay-title=${title}`]);
      assert.equal(lines(res, "pane split ").length, reused ? 0 : 1);
      if (!reused) assertUntouched(res, "w1:p5", "other");
    });
  });
}

scenario("a run goes on from a lock and sessions that an earlier version named", async (make) => {
  // A writer's round came back and the task moved on to a review: the session records it.
  await each([
    ["owner", "old", "owner", false],
    ["producer", "old", "producer", true],
    ["owner without the hash", "legacy", "owner", false],
    ["producer without the hash", "legacy", "producer", true],
  ], async (way, word, closes) => {
    const w = make({ task: { handoff: "HX-003", next: "HX-004" } });
    bind(w);
    const name = names(w)[way](word);
    leaveLock(w, { id: "HX-003", agent: name });
    const res = await relay(w, { agents: [session(w, { name })], prompts: [":", becomes(w, { handoff: "HX-004", next: "none", status: "completed" })] });
    assertDone(res);
    assert.match(res.out, /took over the lock/);
    assert.deepEqual(promptedNames(res), [names(w).for("reviewer-implementation"), name]);
    assert.deepEqual(renamed(res), []);
    assert.equal(closed(res).includes("w1:p2"), closes);
    assert.match(res.out, closes ? /continuing with the relay's Claude Code/ : /continuing with your Claude Code/);
    assert.equal(lockText(w), null);
  });

  // A read-only round came back unread: its session is closed and the round is repeated.
  await each([["reviewer", "reviewer"], ["arbiter", "arbiter"]], async (word) => {
    for (const way of ["old", "legacy"]) {
      const w = make({ task: { role: word } });
      bind(w);
      const name = names(w)[way](word);
      leaveLock(w, { id: REVIEW, readOnly: true, agent: name, pane: "w1:p7" });
      const res = await relay(w, { agents: [session(w), session(w, { name, pane_id: "w1:p7" })], prompts: [":", becomes(w, DONE)] });
      assertDone(res);
      assert.equal(closed(res)[0], "w1:p7");
      assert.deepEqual(started(res), [names(w).for(`${word}-implementation`)]);
    }
  });

  // A name without the hash says nothing of a session that works elsewhere.
  const w = make();
  bind(w);
  const other = repository(path.join(w.dir, "other"));
  const away = ["owner", "producer", "reviewer"].map((word, i) => session(w, { name: names(w).legacy(word), pane_id: `w1:p${i + 5}`, cwd: other }));
  const res = await relay(w, { agents: away, prompts: [":", becomes(w, DONE)] });
  assertDone(res);
  for (const a of away) assertUntouched(res, a.pane_id, a.name);
});

scenario("agent-name prints the name a run uses for each role, and refuses the words of earlier versions", async (make) => {
  const w = make();
  const cli = (role) => spawnSync(process.execPath, [BIN, "agent-name", "0042", role], { cwd: w.code, encoding: "utf8" });
  for (const role of ["planner", "reviewer-plan", "arbiter-plan", "implementer", "reviewer-implementation", "arbiter-implementation"]) assert.equal(cli(role).stdout, `${names(w).for(role)}\n`);
  for (const [word, use] of [["owner", "planner"], ["producer", "implementer"], ["reviewer", "reviewer-implementation"], ["arbiter", "arbiter-plan"]]) {
    const res = cli(word);
    assert.equal(res.status, 2);
    assert.match(`${res.stdout}${res.stderr}`, new RegExp(`${word} is not an agent role any more; use .*${use}`));
  }
});

scenario("only the relay's own author session is closed, and a mark on its pane does not make it that", async (make) => {
  const mine = (w) => names(w).for("implementer");
  const inMarked = (w, over = {}) => ({ agents: [session(w, { name: mine(w), pane_id: "w1:p5", ...over })], panes: [MARKED("implementer (claude opus)")] });
  await each([
    ["found by its name in a marked pane", (w) => inMarked(w), false],
    ["given with --producer in a marked pane", (w) => ({ ...inMarked(w), args: ["--producer", "w1:p5"] }), false],
    ["given with --producer in its own pane", (w) => ({ agents: [session(w, { name: "mine", pane_id: "w1:p5" })], args: ["--producer", "mine"] }), false],
    ["given with --producer under an earlier producer name", (w) => ({ agents: [session(w, { name: names(w).old("producer"), pane_id: "w1:p5" })], args: ["--producer", "w1:p5"] }), false],
    ["found under an earlier producer name", (w) => ({ agents: [session(w, { name: names(w).old("producer"), pane_id: "w1:p5" })] }), true],
  ], async (given, closes) => {
    // The task completes.
    let w = make({ task: WRITABLE });
    bind(w);
    let res = await relay(w, { ...given(w), prompts: [becomes(w, HX3_DONE)] });
    assertDone(res);
    assert.deepEqual(started(res), []);
    assert.deepEqual(closed(res), closes ? ["w1:p5"] : []);

    // The next round needs another role.
    w = make({ task: WRITABLE });
    bind(w);
    res = await relay(w, { ...given(w), prompts: [becomes(w, { handoff: "HX-003", next: "HX-004", role: "planner", type: "planning" }), becomes(w, { handoff: "HX-004", next: "none", status: "completed" })] });
    assertDone(res);
    assert.deepEqual(started(res), [names(w).for("planner")]);
    assert.equal(closed(res).includes("w1:p5"), closes);
    if (!closes) assert.match(res.out, /is not the planner HX-004 needs; it stays open in pane w1:p5/);
  });
});

scenario("a pane the run opened is closed only while it holds that session or none", async (make) => {
  const completes = async (at = {}) => {
    const w = make({ task: WRITABLE });
    bind(w);
    const res = await relay(w, { agents: [], at, prompts: [becomes(w, HX3_DONE)] });
    assertDone(res);
    return res;
  };
  const plain = await completes();
  assert.deepEqual(closed(plain), ["w1:p9"]);
  assert.match(plain.out, /the task is complete, so implementer \S+'s pane w1:p9 is closed/);
  const last = `api-snapshot.${lines(plain, "api snapshot").length}`; // the look right before the close
  await each([
    ["another session", "put w1:p9 mine", /pane w1:p9 of \S+ stays open: it now holds mine/],
    ["an unnamed session", 'put w1:p9 ""', /stays open: it now holds an unnamed agent/],
    ["no answer", FAILS, /stays open: herdr could not say what is in it \(server_down/],
  ], async (does, why) => {
    const res = await completes({ [last]: does });
    assert.deepEqual(closed(res), []);
    assert.match(res.out, why);
    assert.doesNotMatch(res.out, /is closed/);
  });
  assert.deepEqual(closed(await completes({ [last]: "gone w1:p9" })), ["w1:p9"]);
});

scenario("a pane herdr does not close is not said to be closed, and one that is gone already is", async (make) => {
  await each([["refused", failure("server_down", "no server"), false], ["gone already", failure("pane_not_found", "no such pane"), true]], async (closing, gone) => {
    let w = make({ task: WRITABLE });
    bind(w);
    let res = await relay(w, { agents: [], closes: [closing], prompts: [becomes(w, HX3_DONE)] });
    assertDone(res);
    assert.deepEqual(closed(res), ["w1:p9"]);
    assert.equal(/pane w1:p9 is closed/.test(res.out), gone, res.out);
    assert.equal(/pane w1:p9 of \S+ is still open: herdr could not close it \(server_down/.test(res.out), !gone, res.out);

    // A reviewer an earlier run left open.
    w = make();
    bind(w);
    const left = session(w, { name: names(w).for("reviewer-implementation"), pane_id: "w1:p5" });
    res = await relay(w, { agents: [session(w), left], panes: [MARKED("reviewer implementation (claude sonnet)")], closes: [closing] });
    assertStop(res, /is still live in pane w1:p5/); // the stand-in keeps it listed either way
    assert.equal(/closed the reviewer left open by an earlier run/.test(res.out), gone, res.out);
  });
});

scenario("a failed start gives the relay nothing in that pane", async (make) => {
  const TITLE = "implementer (claude opus)";
  const NOT_YET = failure("agent_pane_busy", "the shell is not at its prompt");
  const run = async (behaviour, says) => {
    const w = make({ task: WRITABLE });
    bind(w);
    const res = await relay(w, { agents: [], ...behaviour(w) });
    if (says) {
      assertStop(res, says);
      assert.equal(lockText(w), null);
    } else assertDone(res);
    return res;
  };
  // The human's session is there before the second try, also under the name the relay wanted.
  await each([["the expected name", (w) => names(w).for("implementer")], ["another name", () => "mine"]], async (nameOf) => {
    const res = await run((w) => ({ starts: [`put w1:p9 ${nameOf(w)}; ${NOT_YET}`] }), /could not start claude as \S+: agent_pane_busy: .*Pane w1:p9 was left as it is, because it now holds \S+/);
    assert.deepEqual([started(res).length, closed(res)], [1, []]);
  });
  // The same once no try is left, where herdr says the name is taken.
  const taken = await run((w) => ({ starts: [`put w1:p9 ${names(w).for("implementer")}; ${failure("agent_name_taken", "the name is taken")}`] }), /agent_name_taken: .*Pane w1:p9 was left as it is/);
  assert.deepEqual(closed(taken), []);
  // The pane is not known to be free any more.
  await each([
    ["retitled", `retitle w1:p9 mine; ${NOT_YET}`, new RegExp(`Pane w1:p9 was left as it is, because it is no longer titled "${TITLE.replace(/[()]/g, "\\$&")}"`)],
    ["no answer", `${FAILS}; ${NOT_YET}`, /was left as it is, because herdr could not say what is in it \(server_down/],
    ["gone", `rm -f "$F/panes/w1:p9"; ${NOT_YET}`, /was left as it is, because herdr does not list it any more/],
  ], async (does, says) => {
    const res = await run(() => ({ starts: [does] }), says);
    assert.deepEqual([started(res).length, closed(res)], [1, []]);
  });
  // A shell that is only slow gets its next try, also in a pane herdr did not title.
  await each([["titled", {}], ["not titled", { "pane-rename.1": DOWN }]], async (at) => {
    const res = await run((w) => ({ at, starts: [NOT_YET, "printf '{}\\n'"], prompts: [becomes(w, HX3_DONE)] }));
    assert.deepEqual([started(res).length, closed(res)], [2, ["w1:p9"]]);
  });
});

scenario("a pane that cannot be opened ends the run in a stop, which names a captured verdict", async (make) => {
  await each([["the panes beside the relay's", "pane-layout", "w1:p1"], ["a split", "pane-split", "w1:p1"], ["the tabs", "tab-list"], ["a tab", "tab-create"]], async (call, here) => {
    for (const captured of [false, true]) {
      const w = make({ task: captured ? {} : WRITABLE });
      bind(w);
      w.here = here;
      // The reviewer's own pane is the first one opened, and the author goes while it works.
      const res = await relay(w, {
        agents: captured ? [session(w)] : [],
        panes: here ? [{ pane_id: here, label: "relay", width: 8000 }] : [],
        at: { [`${call}.${captured ? 2 : 1}`]: DOWN },
        prompts: ["gone w1:p2"],
      });
      assertStop(res, /could not open a pane for \S+-implementer: server_down: no server\. No session was started/);
      assert.equal(res.out.includes(`The verdict is already captured in ${path.join(w.captures, COUNTED)}`), captured, res.out);
      assert.equal(started(res).includes(names(w).for("implementer")), false);
      assert.equal(lockText(w), null);
    }
  });
});

scenario("without an answer about the panes no pane is split, the cockpit's least of all", async (make) => {
  for (const here of ["w1:p1", null]) {
    for (const [from, answers] of [[1, DOWN], [1, NO_LIST], [3, DOWN]]) { // from the start, and when a pane is chosen
      const w = make({ task: WRITABLE });
      bind(w);
      w.here = here;
      const res = await relay(w, { agents: [], panes: [{ pane_id: "w1:p1", label: "relay" }, { pane_id: "w1:p3", label: "cockpit", width: 400 }], at: { [`api-snapshot.${from}`]: `printf '%s\\n' ${q(answers)} > "$F/snapshot.1"` } });
      assertRefused(res, /herdr could not list the panes and agents: .*Nothing was sent/);
      assertNothingOpened(res);
    }
  }
});

// Changes what is in a pane at the last moment that can still count: in the look right before the
// n-th call that starts with `call`, which herdr answers only when it is asked again. A run without
// the change says which look that is, and the answer runs the scenario with one.
async function lastLook(given, call, n = 1) {
  const plain = await relay(...given());
  let looks = 0;
  let seen = 0;
  for (const line of plain.calls.split("\n")) {
    if (line.startsWith("api snapshot")) looks++;
    if (line.startsWith(call) && ++seen === n) break;
  }
  assert.equal(seen, n, `${call} is not reached\n${plain.calls}`);
  return (does) => relay(...given({ [`api-snapshot.${looks}`]: DOWN, [`api-snapshot.${looks + 1}`]: does }));
}
const ENTERS = (pane) => ["another session is in it", `put ${pane} mine`];
const RETITLED = (pane, title = "mine") => [`its title is "${title}"`, `retitle ${pane} ${title}`];

for (const [titled, at] of [["", {}], [", also when it could not be titled", { "pane-rename.1": DOWN }]]) {
  scenario(`a new pane is started in and closed only while it is empty and has the title the relay knows${titled}`, async (make) => {
    const NOT_YET = failure("agent_pane_busy", "the shell is not at its prompt");
    const TAKEN = failure("agent_name_taken", "the name is taken");
    await each([
      ["the first try", "agent start", 1, [TAKEN], 0],
      ["the second try", "agent start", 2, [NOT_YET, TAKEN], 1],
      ["the closing", "pane close", 1, [TAKEN], 1],
    ], async (call, n, starts, tries) => {
      const changed = await lastLook((more = {}) => {
        const w = make({ task: WRITABLE });
        bind(w);
        return [w, { agents: [], starts, at: { ...at, ...more } }];
      }, call, n);
      await each([ENTERS("w1:p9"), RETITLED("w1:p9"), RETITLED("w1:p9", "cockpit")], async (does) => {
        const res = await changed(does);
        assertStop(res, /could not start claude as \S+implementer.*\. Pane w1:p9 was left as it is, because it (now holds mine|is no longer titled|is now titled)/);
        assert.deepEqual([started(res).length, closed(res)], [tries, []]);
      });
    });
  });
}

scenario("a new pane is titled and marked only while it is the relay's", async (make) => {
  for (const [call, titles] of [["pane rename", 0], ["pane report-metadata", 1]]) {
    const changed = await lastLook((at = {}) => {
      const w = make({ task: WRITABLE });
      bind(w);
      return [w, { agents: [], at, prompts: [becomes(w, HX3_DONE)] }];
    }, call);
    await each([ENTERS("w1:p9"), RETITLED("w1:p9")], async (does) => {
      const res = await changed(does);
      assertStop(res, /could not start claude as \S+\. Pane w1:p9 was left as it is/);
      assert.deepEqual([lines(res, "pane rename").length, lines(res, "pane report-metadata"), started(res), closed(res)], [titles, [], [], []]);
    });
  }
  // Changed while it is being marked, which is the last thing before the first try.
  await each([ENTERS("w1:p9"), RETITLED("w1:p9")], async (does) => {
    const w = make({ task: WRITABLE });
    bind(w);
    const res = await relay(w, { agents: [], at: { "pane-report-metadata.1": does } });
    assertStop(res, /could not start claude as \S+\. Pane w1:p9 was left as it is/);
    assert.deepEqual([started(res), closed(res)], [[], []]);
  });
});

for (const [where, here, tab] of [["beside the relay's pane", "w1:p1", "t1"], ["in the task's tab", null, "t9"]]) {
  scenario(`a free pane that is not free any more is passed over, and the choice goes on, ${where}`, async (make) => {
    const title = "planner (claude opus)";
    const given = (at = {}) => {
      const w = make({ task: WRITABLE });
      bind(w);
      w.here = here;
      const free = (pane_id, width) => MARKED(title, { pane_id, tab, width });
      return [w, { agents: [], at, panes: [free("w1:p5", 100), free("w1:p6", 90), { pane_id: "w1:p1", label: "relay" }], prompts: [becomes(w, HX3_DONE)] }];
    };
    const goesOn = (res) => {
      assertDone(res);
      assert.match(lines(res, "agent start ")[0], / --pane w1:p6 /);
      assertUntouched(res, "w1:p5", "mine");
    };
    const asked = here ? "pane-layout.1" : "tab-list.1";
    const changed = await lastLook(given, "pane rename");
    for (const [what, does] of [ENTERS("w1:p5"), RETITLED("w1:p5"), RETITLED("w1:p5", "cockpit")]) {
      await each([
        [`${what}, before the choice`, () => relay(...given({ [asked]: does }))],
        [`${what}, while its shell is looked at`, () => relay(...given({ "pane-process-info.1": does }))],
        [`${what}, right before it gets its title`, () => changed(does)],
      ], async (run) => goesOn(await run()));
    }
  });
}

scenario("a session is renamed or closed only as the last look before it says, also when that look is repeated", async (make) => {
  // A session set aside is replaced in its pane, or the pane becomes the cockpit's.
  let changed = await lastLook((at = {}) => {
    const w = make({ external: false, task: { handoff: "HX-001", next: "HX-002", role: "planner", type: "planning", current: "planner" } });
    bind(w);
    return [w, { at, agents: [session(w, { name: names(w).for("planner"), agent: "codex" })], prompts: [becomes(w, DONE)] }];
  }, "agent rename");
  await each([["replaced", "put w1:p2 mine", true], ["protected", "retitle w1:p2 cockpit", false]], async (does, goesOn) => {
    const res = await changed(does);
    if (goesOn) assertDone(res); // the name went with its session
    else assertRefused(res, /pane w1:p2 is yours and holds the name/);
    assertUntouched(res, "w1:p2", "mine");
  });

  // A reviewer an earlier run left open.
  changed = await lastLook((at = {}) => {
    const w = make();
    bind(w);
    return [w, { at, agents: [session(w), session(w, { name: names(w).for("reviewer-plan"), pane_id: "w1:p5" })], panes: [MARKED("reviewer plan (claude sonnet)")], prompts: [":", becomes(w, DONE)] }];
  }, "pane close");
  await each([
    [...ENTERS("w1:p5"), null],
    [...RETITLED("w1:p5"), /a live session named \S+ is in pane w1:p5, .*may be yours/],
    [...RETITLED("w1:p5", "cockpit"), /a live session named \S+ is in pane w1:p5, .*may be yours/],
  ], async (does, stops) => {
    const res = await changed(does);
    if (stops) assertRefused(res, stops);
    else assertDone(res);
    assertUntouched(res, "w1:p5", "mine");
  });

  // The session --producer names is replaced by another one.
  changed = await lastLook((at = {}) => {
    const w = make({ task: WRITABLE });
    bind(w);
    return [w, { at, args: ["--producer", "w1:p2"], agents: [session(w, { name: undefined })], prompts: [becomes(w, HX3_DONE)] }];
  }, "agent rename");
  const res = await changed("put w1:p2 mine");
  assertRefused(res, /that pane now holds mine/);
  assertUntouched(res, "w1:p2", "mine");
});

// A writable round of a role that is neither the planner's nor the implementer's.
const CHECK = { handoff: "HX-002", next: "HX-003", role: "verifier" };
const TO_REVIEW = { handoff: "HX-003", next: "HX-004", current: "verifier" };
const HX4_DONE = { handoff: "HX-004", next: "none", status: "completed" };

scenario("a writable round of another role has a session of its own, and the author's stays as it is", async (make) => {
  // The human's author, found by its name; it records the next review.
  let w = make({ task: CHECK });
  bind(w);
  let [implementer, reviewer, aux] = [names(w).for("implementer"), names(w).for("reviewer-implementation"), names(w).for("verifier")];
  assert.match(aux, /^sp-\w{4}-0042-aux$/);
  let res = await relay(w, { agents: [session(w)], prompts: [becomes(w, TO_REVIEW), ":", becomes(w, HX4_DONE)] });
  assertDone(res);
  assert.deepEqual([started(res), promptedNames(res)], [[aux, reviewer], [aux, reviewer, implementer]]);
  assert.match(lines(res, "agent start ")[0], /--permission-mode acceptEdits/);
  assert.equal(lines(res, "pane rename ")[0], "pane rename w1:p9 verifier (claude)"); // no row, so the handoff's host
  assert.ok(res.calls.indexOf("pane close w1:p9") < res.calls.indexOf(`agent start ${reviewer}`), res.calls);
  assertUntouched(res, "w1:p2");

  // The relay's own author, with a row for the other role.
  w = make({ task: { handoff: "HX-001", next: "HX-002", role: "implementer" } });
  bind(w, ["implementer", "reviewer.implementation", "verifier"], { verifier: "Claude Code" });
  [implementer, reviewer, aux] = [names(w).for("implementer"), names(w).for("reviewer-implementation"), names(w).for("verifier")];
  res = await relay(w, { agents: [], prompts: [becomes(w, CHECK), becomes(w, TO_REVIEW), ":", becomes(w, HX4_DONE)] });
  assertDone(res);
  assert.deepEqual([started(res), promptedNames(res)], [[implementer, aux, reviewer], [implementer, aux, reviewer, implementer]]);
  assert.match(lines(res, "agent start ")[1], /--model gpt-6\.1-terra --effort high$/);
  assert.equal(lines(res, "pane rename ")[1], "pane rename w1:p10 verifier (claude terra)");
  assert.deepEqual(closed(res).filter((p) => p === "w1:p9" || p === "w1:p10").slice(0, 1), ["w1:p10"]);
  assert.equal(closed(res).at(-1), "w1:p9");

  // --producer waits for the first round that is the author's.
  w = make({ task: CHECK });
  bind(w);
  res = await relay(w, { args: ["--producer", "mine"], agents: [session(w, { name: "mine" })], prompts: [becomes(w, TO_REVIEW), ":", becomes(w, HX4_DONE)] });
  assertDone(res);
  assert.deepEqual(promptedNames(res), [names(w).for("verifier"), names(w).for("reviewer-implementation"), "mine"]);
  assertUntouched(res, "w1:p2");
});

scenario("the session of another role's round is closed or left like a reviewer's, and never becomes the author's", async (make) => {
  // It does not advance the task, so it stays open, and a rerun closes it and opens another.
  let w = make({ task: CHECK });
  bind(w);
  let aux = names(w).for("verifier");
  let res = await relay(w, { agents: [session(w)], prompts: [":"] });
  assertStop(res, /verifier finished but HX-003 is still the outstanding handoff; read its pane w1:p9/);
  assert.deepEqual([closed(res), lockText(w)], [[], null]);
  const left = (at) => ({ agents: [session(at), session(at, { name: names(at).for("verifier"), pane_id: "w1:p5" })], panes: [MARKED("verifier (claude)")] });
  res = await relay(w, { ...left(w), prompts: [becomes(w, HX3_DONE)] });
  assertDone(res);
  assert.equal(closed(res)[0], "w1:p5");
  assert.deepEqual([started(res), promptedNames(res)], [[aux], [aux]]);

  // In a pane that is not the relay's it may be the human's.
  w = make({ task: CHECK });
  bind(w);
  res = await relay(w, { ...left(w), panes: [] });
  assertRefused(res, /a live session named \S+-aux is in pane w1:p5, .*may be yours and no verifier was opened/);

  // A later author's round and a review leave it alone.
  for (const task of [WRITABLE, {}]) {
    w = make({ task });
    bind(w);
    aux = names(w).for("verifier");
    res = await relay(w, { ...left(w), agents: left(w).agents.slice(1), prompts: task === WRITABLE ? [becomes(w, HX3_DONE)] : [":", becomes(w, DONE)] });
    assertDone(res);
    assert.equal(started(res)[0], names(w).for("implementer"));
    assertUntouched(res, "w1:p5", aux);
    // Not even --producer makes it the author's.
    w = make({ task });
    bind(w);
    assertRefused(await relay(w, { ...left(w), args: ["--producer", "w1:p5"] }), /--producer w1:p5 names \S+-aux, which did a round of another role/);
  }
});

scenario("--producer refuses the session of another role's round from any task, and no other name that ends like it", async (make) => {
  await each([
    ["another task", (w) => agentNames("sp", w.code, "0041").for("verifier")],
    ["another checkout", () => agentNames("sp", "/another/checkout", "0042").for("verifier")],
  ], async (nameOf) => {
    for (const by of ["name", "pane"]) {
      const w = make({ task: WRITABLE });
      bind(w);
      const name = nameOf(w);
      const target = by === "name" ? name : "w1:p5";
      const res = await relay(w, { args: ["--producer", target], agents: [session(w, { name, pane_id: "w1:p5" })], prompts: [becomes(w, HX3_DONE)] });
      assertRefused(res, new RegExp(`--producer ${target} names ${name}, which did a round of another role`));
      assertNothingOpened(res);
      assertUntouched(res, "w1:p5", name);
    }
  });
  for (const target of ["my-aux", "w1:p5"]) {
    const w = make({ task: WRITABLE });
    bind(w);
    const res = await relay(w, { args: ["--producer", target], agents: [session(w, { name: "my-aux", pane_id: "w1:p5" })], prompts: [becomes(w, HX3_DONE)] });
    assertDone(res);
    assert.deepEqual([promptedNames(res), renamed(res), started(res), closed(res)], [["my-aux"], [], [], []]);
  }
});

scenario("a session that could not be started has its pane closed, unless another one is in it", async (make) => {
  await each([["empty", ":", ["w1:p9"]], ["named", "put w1:p9 mine", []], ["unnamed", 'put w1:p9 ""', []]], async (does, closes) => {
    const w = make({ task: WRITABLE });
    bind(w);
    const res = await relay(w, { agents: [], starts: [`${does}; ${failure("start_failed", "no")}`] });
    assertStop(res, /could not start claude as/);
    assert.deepEqual(closed(res), closes);
    assert.equal(lockText(w), null);
  });
});

scenario("a protected pane stops the run where its session is in the way, and nothing is done to it", async (make) => {
  let w;
  let res;
  // It holds the very name the new session needs.
  for (const label of ["cockpit", "RELAY"]) {
    await each([["an implementer", "implementer", WRITABLE, true], ["a reviewer", "reviewer-implementation", {}, false]], async (role, task, offers) => {
      w = make({ task });
      bind(w);
      const name = names(w).for(role);
      const agents = [session(w, { name, pane_id: "w1:p1" }), ...(offers ? [] : [session(w)])];
      res = await relay(w, { agents, panes: [{ ...COCKPIT, label }] });
      assertStop(res, new RegExp(`pane w1:p1 is yours and holds the name ${name}.*herdr agent rename w1:p1 --clear`));
      assert.equal(res.out.includes("--producer w1:p1"), offers, res.out);
      assertNothingOpened(res);
      assertUntouched(res, "w1:p1", name);
    });
  }

  // An earlier version's reviewer name there is in nobody's way.
  w = make();
  bind(w);
  const name = names(w).old("reviewer");
  res = await relay(w, { agents: [session(w), session(w, { name, pane_id: "w1:p1" })], panes: [COCKPIT], prompts: [":", becomes(w, DONE)] });
  assertDone(res);
  assertUntouched(res, "w1:p1", name);
});

scenario("a round goes to the live session of the role it needs", async (make) => {
  const implementer = (w) => names(w).for("implementer");
  const PLANNED = { ...WRITABLE, current: "planner" };
  // Right after the plan was approved, the implementer is used and nothing else happens.
  await each([
    ["by its name", (w) => ({ agents: [session(w)] }), []],
    ["by --producer, unnamed", (w) => ({ args: ["--producer", "w1:p2"], agents: [session(w, { name: undefined })] }), ["w1:p2"]],
  ], async (given, named) => {
    const w = make({ task: PLANNED });
    bind(w);
    const res = await relay(w, { ...given(w), prompts: [becomes(w, HX3_DONE)] });
    assertDone(res);
    assertNothingOpened(res);
    assert.deepEqual(closed(res), []);
    assert.deepEqual(renamed(res), named.map((p) => `agent rename ${p} ${implementer(w)}`));
    assert.deepEqual(promptedNames(res), [implementer(w)]);
  });

  // The role changes during the run while a session of the new role is live.
  const PLANNING = { handoff: "HX-001", next: "HX-002", role: "planner", type: "planning", current: "planner" };
  const HANDS_OVER = { handoff: "HX-002", next: "HX-003", role: "implementer", current: "planner" };
  let w = make({ task: PLANNING });
  bind(w);
  let res = await relay(w, { agents: [session(w, { name: names(w).for("planner") }), session(w, { pane_id: "w1:p3" })], prompts: [becomes(w, HANDS_OVER), becomes(w, HX3_DONE)] });
  assertDone(res);
  assertNothingOpened(res);
  assert.deepEqual([promptedNames(res), closed(res), renamed(res)], [[names(w).for("planner"), implementer(w)], [], []]);

  // An earlier version's planner that was set aside is not picked again.
  w = make({ task: PLANNING });
  bind(w);
  const owner = names(w).old("owner");
  res = await relay(w, { agents: [session(w, { name: owner })], prompts: [becomes(w, HANDS_OVER), becomes(w, { handoff: "HX-003", next: "HX-004" }), ":", becomes(w, { handoff: "HX-004", next: "none", status: "completed" })] });
  assertDone(res);
  assert.deepEqual(promptedNames(res), [owner, implementer(w), names(w).for("reviewer-implementation"), implementer(w)]);
  assert.deepEqual(renamed(res), []);
  assert.equal(closed(res).includes("w1:p2"), false);

  // A current name wins over an earlier one, and a named --producer session over both.
  const three = (at) => [session(at), session(at, { name: names(at).old("owner"), pane_id: "w1:p3" }), session(at, { name: "mine", pane_id: "w1:p4" })];
  await each([["the current name", [], implementer], ["--producer", ["--producer", "mine"], () => "mine"]], async (args, wins) => {
    w = make({ task: WRITABLE });
    bind(w);
    res = await relay(w, { args, agents: three(w), prompts: [becomes(w, HX3_DONE)] });
    assertDone(res);
    assert.deepEqual([promptedNames(res), closed(res), renamed(res), started(res)], [[wins(w)], [], [], []]);
  });

  // An unnamed one needs the name another session has.
  w = make({ task: WRITABLE });
  bind(w);
  res = await relay(w, { args: ["--producer", "w1:p4"], agents: [session(w), session(w, { name: undefined, pane_id: "w1:p4" })] });
  assertRefused(res, /in pane w1:p4 has no name and needs \S+, but the session in pane w1:p2 has that name\. .*Nothing was opened or renamed/);
  assert.deepEqual(renamed(res), []);
});

scenario("an unnamed --producer session is named only while it is still there and the name is free", async (make) => {
  await each([
    ["replaced by a named one", () => "put w1:p2 someone", /that pane now holds someone/],
    ["gone", () => "gone w1:p2", /that pane now holds no agent/],
    ["replaced on another host", () => `put w1:p2 ""; load w1:p2; save w1:p2 "" "$(printf '%s' "$REST" | sed 's/claude/codex/')"`, /that pane now holds an unnamed agent/],
    ["the name was taken", (w) => `put w1:p6 ${names(w).for("implementer")}`, /the session in pane w1:p6 has that name/],
    ["no answer", () => FAILS, /herdr could not say what is in that pane/],
  ], async (does, why) => {
    const w = make({ task: WRITABLE });
    bind(w);
    const res = await relay(w, { args: ["--producer", "w1:p2"], agents: [session(w, { name: undefined })], at: { "api-snapshot.2": does(w) } });
    assertRefused(res, why);
    assert.deepEqual(renamed(res), []);
  });
});

scenario("a session that has gone before its round is replaced once, and the new holder of its name is judged afresh", async (make) => {
  const cockpit = (w) => session(w, { name: undefined, pane_id: "w1:p1" });
  const other = (w) => session(w, { name: undefined, pane_id: "w1:p6" });
  const twice = { "api-snapshot.2": "gone w1:p2" }; // found by the first look, missing at the second

  let w = make({ task: WRITABLE });
  bind(w);
  let res = await relay(w, { at: twice, prompts: [becomes(w, HX3_DONE)] });
  assertDone(res);
  assert.deepEqual([started(res), promptedNames(res)], [[names(w).for("implementer")], [names(w).for("implementer")]]);

  // Gone again before the prompt: the run stops with nothing sent.
  const total = lines(res, "api snapshot").length; // the last three are the look before the prompt, after it, and before the close
  w = make({ task: WRITABLE });
  bind(w);
  res = await relay(w, { at: { ...twice, [`api-snapshot.${total - 2}`]: "gone w1:p9" } });
  assertStop(res, /HX-003 was not sent: \S+ is no longer in pane w1:p9, which now holds no agent/);
  assert.deepEqual([promptedNames(res), started(res).length, lockText(w)], [[], 1, null]);

  // Its name is in the cockpit's pane now. An earlier name is in nobody's way; the current one is.
  await each([["an earlier name", (at) => names(at).old("owner"), true], ["the current name", (at) => names(at).for("implementer"), false]], async (nameOf, goesOn) => {
    w = make({ task: WRITABLE });
    bind(w);
    const name = nameOf(w);
    res = await relay(w, { agents: [session(w, { name }), cockpit(w)], panes: [COCKPIT], at: { "api-snapshot.2": `move ${name} w1:p1` }, prompts: [becomes(w, HX3_DONE)] });
    if (goesOn) assertDone(res);
    else assertRefused(res, /pane w1:p1 is yours and holds the name/);
    assert.deepEqual(promptedNames(res), goesOn ? [names(w).for("implementer")] : []);
    assertUntouched(res, "w1:p1", name);
  });

  // An unprotected session took the name while the review ran: it records the verdict, and stays.
  await each([["the current name", (at) => names(at).for("implementer")], ["an earlier producer name", (at) => names(at).old("producer")]], async (nameOf) => {
    w = make();
    bind(w);
    const name = nameOf(w);
    res = await relay(w, { agents: [session(w), other(w)], prompts: [`gone w1:p2; move ${name} w1:p6`, becomes(w, DONE)] });
    assertDone(res);
    assert.deepEqual(promptedNames(res), [names(w).for("reviewer-implementation"), name]);
    assert.match(res.out, /the live Claude Code session \S+ stays open in pane w1:p6/);
    assertUntouched(res, "w1:p6");
  });
});

scenario("a session set aside gives up its name only when a new session needs that name", async (make) => {
  const PLAN = { handoff: "HX-001", next: "HX-002", role: "planner", type: "planning", current: "planner" };
  const planner = (w) => names(w).for("planner");
  const setUp = () => {
    const w = make({ external: false, task: PLAN });
    bind(w);
    return [w, { agents: [session(w, { name: planner(w), agent: "codex" }), session(w, { name: undefined, pane_id: "w1:p6" })], prompts: [becomes(w, DONE)] }];
  };
  let [w, given] = setUp();
  let res = await relay(w, given);
  assertDone(res);
  assert.deepEqual(renamed(res), ["agent rename w1:p2 --clear"]);
  assert.ok(res.calls.indexOf("agent rename") < res.calls.indexOf("agent start"), res.calls);
  assert.deepEqual([started(res), closed(res)], [[planner(w)], ["w1:p9"]]);
  assert.match(res.out, /the session in pane w1:p2 stays open and gives up the name/);

  // The new session needs another name.
  w = make({ external: false, task: PLAN });
  bind(w);
  res = await relay(w, { args: ["--producer", "w1:p2"], agents: [session(w, { agent: "codex" })], prompts: [becomes(w, DONE)] });
  assertDone(res);
  assert.deepEqual([renamed(res), started(res)], [[], [planner(w)]]);

  // The one set aside has gone, and its name is somewhere else; or nobody can tell.
  await each([
    ["moved before the names are looked at", 2, (at) => `move ${planner(at)} w1:p6`, /is still live in pane w1:p6, so the new planner session was not opened/],
    ["moved right before the clearing", 3, (at) => `move ${planner(at)} w1:p6`, /is still live in pane w1:p6/],
    ["no answer", 3, () => FAILS, /could not take the name \S+ from the session in pane w1:p2: server_down/],
  ], async (call, does, why) => {
    [w, given] = setUp();
    res = await relay(w, { ...given, at: { [`api-snapshot.${call}`]: does(w) } });
    assertRefused(res, why);
    assert.deepEqual([renamed(res), closed(res)], [[], []]);
  });
});

scenario("a session set aside keeps its name in a pane that is protected by now, unless --producer gave it", async (make) => {
  const PLAN = { handoff: "HX-001", next: "HX-002", role: "planner", type: "planning", current: "planner" };
  // Retitled once it was found: before the names are looked at, and right before the clearing.
  for (const call of ["api-snapshot.2", "api-snapshot.3"]) {
    for (const given of [false, true]) {
      const w = make({ external: false, task: PLAN });
      bind(w);
      const name = names(w).for("planner");
      const res = await relay(w, { args: given ? ["--producer", "w1:p2"] : [], agents: [session(w, { name, agent: "codex" })], at: { [call]: "retitle w1:p2 cockpit" }, prompts: [becomes(w, DONE)] });
      if (given) {
        assertDone(res);
        assert.deepEqual([renamed(res), started(res), closed(res)], [["agent rename w1:p2 --clear"], [name], ["w1:p9"]]);
      } else {
        assertRefused(res, new RegExp(`pane w1:p2 is yours and holds the name ${name}, .*nothing was opened`));
        assertUntouched(res, "w1:p2", name);
      }
    }
  }
});

scenario("each session left open is judged again right before it is closed", async (make) => {
  await each([
    ["the pane has another title", (w) => names(w).for("reviewer-implementation"), "retitle w1:p6 mine"],
    ["the pane is the cockpit's", (w) => names(w).old("reviewer"), "retitle w1:p6 cockpit"],
  ], async (nameOf, does) => {
    const w = make();
    bind(w);
    const [first, second] = [names(w).for("reviewer-plan"), nameOf(w)];
    const title = "reviewer plan (claude sonnet)";
    const res = await relay(w, {
      agents: [session(w), session(w, { name: first, pane_id: "w1:p5" }), session(w, { name: second, pane_id: "w1:p6" })],
      panes: [MARKED(title), MARKED(title, { pane_id: "w1:p6" })],
      at: { "pane-close.1": does },
    });
    assertRefused(res, new RegExp(`a live session named ${second} is in pane w1:p6, .*somebody retitled, so it may be yours`));
    assert.deepEqual(closed(res), ["w1:p5"]);
    assertUntouched(res, "w1:p6", second);
  });
});

scenario("a reviewer or an arbiter left open is closed only when it is the relay's", async (make) => {
  for (const word of ["reviewer", "arbiter"]) {
    const left = (w, name, over = {}) => [session(w), session(w, { name, pane_id: "w1:p5", ...over })];
    const current = (phase) => (w) => names(w).for(`${word}-${phase}`);
    const title = `${word} implementation (claude opus)`;
    await each([
      ["an earlier name", (w) => names(w).old(word), {}],
      ["this phase's name, marked", current("implementation"), MARKED(title)],
      ["the other phase's name, marked", current("plan"), MARKED(title)],
    ], async (nameOf, pane) => {
      const w = make({ task: { role: word } });
      bind(w);
      const res = await relay(w, { agents: left(w, nameOf(w)), panes: [{ pane_id: "w1:p5", ...pane }], prompts: [":", becomes(w, DONE)] });
      assertDone(res);
      assert.equal(closed(res)[0], "w1:p5");
      assert.deepEqual(started(res), [current("implementation")(w)]);
    });
    await each([
      ["no marks", current("implementation"), {}],
      ["the other phase's, no marks", current("plan"), {}],
      ["retitled by hand", current("implementation"), MARKED(title, { label: "mine" })],
    ], async (nameOf, pane) => {
      const w = make({ task: { role: word } });
      bind(w);
      const res = await relay(w, { agents: left(w, nameOf(w)), panes: [{ pane_id: "w1:p5", ...pane }] });
      assertRefused(res, new RegExp(`a live session named ${nameOf(w)} is in pane w1:p5, .*so it may be yours and no ${word} was opened\\. Close that session, or .*rename w1:p5 --clear`));
      assertUntouched(res, "w1:p5", nameOf(w));
    });
  }
});

scenario("a --producer session with a reviewer's name is no leftover, in use or set aside", async (make) => {
  const exact = (w) => names(w).for("reviewer-implementation");
  const inPane = (w, name) => ({ args: ["--producer", "w1:p5"], agents: [session(w, { name, pane_id: "w1:p5" })], panes: [MARKED("reviewer plan (claude opus)")] });
  await each([["an earlier name", (w) => names(w).old("reviewer")], ["a current name", (w) => names(w).for("reviewer-plan")]], async (nameOf) => {
    // In use as the author while the reviewer opens.
    let w = make();
    bind(w);
    let res = await relay(w, { ...inPane(w, nameOf(w)), prompts: [":", becomes(w, DONE)] });
    assertDone(res);
    assert.deepEqual(promptedNames(res), [exact(w), nameOf(w)]);
    assertUntouched(res, "w1:p5");

    // Set aside, because the review is about another role's work.
    w = make({ task: { handoff: "HX-001", next: "HX-002", role: "planner", type: "planning" } });
    bind(w);
    res = await relay(w, { ...inPane(w, nameOf(w)), prompts: [becomes(w, { handoff: "HX-002", next: "HX-003" }), ":", becomes(w, HX3_DONE)] });
    assertDone(res);
    assert.deepEqual(started(res), [names(w).for("implementer"), exact(w)]);
    assertUntouched(res, "w1:p5");
  });

  // It holds the very name the reviewer needs: in use, the run stops; set aside, it gives it up.
  let w = make();
  bind(w);
  let res = await relay(w, inPane(w, exact(w)));
  assertRefused(res, /has the name the new reviewer-implementation session needs, so nothing was opened\. .*rename w1:p5 --clear` and run the same command again with --producer w1:p5/);
  assertUntouched(res, "w1:p5", exact(w));

  w = make({ task: { handoff: "HX-001", next: "HX-002", role: "planner", type: "planning" } });
  bind(w);
  res = await relay(w, { ...inPane(w, exact(w)), prompts: [becomes(w, { handoff: "HX-002", next: "HX-003" }), ":", becomes(w, HX3_DONE)] });
  assertDone(res);
  assert.deepEqual(renamed(res), ["agent rename w1:p5 --clear"]);
  assert.equal(closed(res).includes("w1:p5"), false);
  assert.ok(res.calls.indexOf("agent rename w1:p5 --clear") < res.calls.indexOf(`agent start ${exact(w)}`), res.calls);
});

// The two sessions a round can be out with. `name` moves to the cockpit's pane or goes.
const OUT = [
  ["an implementer", WRITABLE, (w) => names(w).for("implementer"), "w1:p2"],
  ["a reviewer", {}, (w) => names(w).for("reviewer-implementation"), "w1:p9"],
];
const GUARDS = [["", []], [", with --no-pane-guard", ["--no-pane-guard"]]];

for (const [who, task, nameOf, pane] of OUT) {
  scenario(`${who} whose name moves to a protected pane gets no key and no second prompt, and its round does not count`, async (make) => {
    for (const [, args] of GUARDS) {
      const run = async (behaviour, over = {}) => {
        const w = make({ task });
        bind(w);
        const name = nameOf(w);
        const res = await relay(w, { args, agents: [session(w), session(w, { name: undefined, pane_id: "w1:p1" })], panes: [COCKPIT], ...behaviour(w, name) });
        assertStop(res, over.says);
        assert.equal(lines(res, "agent prompt ").length, 1, res.calls);
        assert.deepEqual(lines(res, "agent send-keys"), []);
        assertUntouched(res, "w1:p1");
        assert.deepEqual(captureNames(w), []);
        if (over.kept) {
          assert.equal(roundOf(w).agent, name);
          assert.match(res.out, /The run lock .* stays in place/);
        } else assert.equal(lockText(w), null);
        return res;
      };
      const moved = new RegExp(`prompt went to \\S+, and \\S+ is no longer in pane ${pane}, .*so whether that round ran is unknown`);
      // After a prompt that stalled, before the missing Enter.
      await run((w, name) => ({ prompts: [raw(`printf '%s' ${q(HELD)} > "$F/screen-${name}"; move ${name} w1:p1; ${STALLED}`)], waits: [TIMEOUT] }), { kept: true, says: moved });
      // Between a prompt that was blocked and its repeat.
      await run((w, name) => ({ prompts: [raw(failure("agent_blocked", "blocked"))], waits: [`move ${name} w1:p1; printf '{}\\n'`] }), { kept: false, says: /HX-00\d was not sent: \S+ is no longer in pane/ });
      // The round comes back, and the session that did it has gone.
      await run((w, name) => ({ prompts: [`move ${name} w1:p1`] }), { kept: true, says: moved });
      await run(() => ({ prompts: [`gone ${pane}`] }), { kept: true, says: /which now holds no agent, so whether that round ran is unknown/ });
      // herdr's own calls about it fail.
      await run(() => ({ prompts: [raw(STALLED)], waits: [`gone ${pane}; ${failure("agent_not_found", "no agent")}`] }), { kept: true, says: moved });
      await run(() => ({ prompts: [raw(STALLED)], waits: [failure("server_down", "no server")] }), { kept: true, says: /herdr could not follow \S+ in pane \S+ during HX-00\d: server_down/ });
      await run(() => ({ prompts: [":"], gets: [failure("server_down", "no server")] }), { kept: true, says: /herdr could not follow/ });
    }
  });
}

scenario("a reviewer whose name moves while its output is read leaves no capture", async (make) => {
  for (const [, args] of GUARDS) {
    await each([["at the first read", "output.1", answer("APPROVED")], ["at the second read", "output.2", "SPARTAN-VERDICT: APPROVED\n"]], async (call, output) => {
      const w = make();
      bind(w);
      const name = names(w).for("reviewer-implementation");
      const res = await relay(w, { args, agents: [session(w), session(w, { name: undefined, pane_id: "w1:p1" })], panes: [COCKPIT], output, at: { [call]: `move ${name} w1:p1` }, prompts: [":"] });
      assertStop(res, /HX-002's prompt went to \S+, and \S+ is no longer in pane w1:p9/);
      assert.deepEqual(captureNames(w), []);
      assert.equal(roundOf(w).id, REVIEW);
      assert.deepEqual(promptedNames(res), [name]);
      assertUntouched(res, "w1:p1");
    });
  }
});

scenario("a check that fails is tried again, and stops the run when it keeps failing", async (make) => {
  const once = "fail server_down 'no server'";
  for (const [, args] of GUARDS) {
    const run = async (behaviour, task = WRITABLE) => {
      const w = make({ task });
      bind(w);
      return [w, await relay(w, { args, ...behaviour(w) })];
    };
    // Three failures in a row, and then an answer: before the prompt and once the round is back.
    let [w, res] = await run((at) => ({ at: { "api-snapshot.3": once, "api-snapshot.4": once, "api-snapshot.5": once, "api-snapshot.7": once }, prompts: [becomes(at, HX3_DONE)] }));
    assertDone(res);
    assert.equal(lines(res, "agent prompt ").length, 1);

    // It never answers again. Before the prompt nothing is sent, wherever the check stood.
    for (const [call, why] of [["api-snapshot.1", /could not list the panes and agents/], ["api-snapshot.2", /could not say whether \S+ is still in pane w1:p2/], ["api-snapshot.3", /HX-003 was not sent: herdr could not say whether/]]) {
      [w, res] = await run(() => ({ at: { [call]: FAILS } }));
      assertRefused(res, why);
      assert.equal(lockText(w), null);
    }
    // After it the round stays recorded and nothing is closed.
    [w, res] = await run(() => ({ prompts: [FAILS] }));
    assertStop(res, /HX-003's prompt went to \S+, and herdr could not say whether/);
    assert.deepEqual([roundOf(w).id, closed(res)], ["HX-003", []]);

    // Once a verdict is captured, the stop names it, and the author is not typed into.
    [w, res] = await run(() => ({ at: { "pane-close.1": FAILS }, prompts: [":"] }), {});
    assertStop(res, /could not say whether \S+ is still in pane w1:p2/);
    assert.ok(res.out.includes(`The verdict is already captured in ${path.join(w.captures, COUNTED)}`), res.out);
    assert.equal(lines(res, "agent prompt ").length, 1);
  }

  // An answer that holds no list is not an empty one, so no second session opens.
  for (const answers of [NO_LIST, say({ result: { snapshot: { panes: [] } } }), say({ result: { snapshot: { agents: [] } } })]) {
    const w = make({ task: WRITABLE });
    bind(w);
    const res = await relay(w, { snapshots: [answers] });
    assertRefused(res, /herdr could not list the panes and agents: .*returned no lists/);
    assert.equal(lines(res, "api snapshot").length, 4);
  }
});

scenario("a dry run renames, marks, opens, starts and closes nothing", async (make) => {
  for (const [task, args, name] of [[WRITABLE, ["--producer", "w1:p2"], "implementer"], [{}, [], "reviewer-impl"]]) {
    const w = make({ task });
    bind(w);
    const res = await relay(w, { args: ["--dry-run", ...args], agents: [session(w, { name: undefined }), session(w, { name: names(w).old("reviewer"), pane_id: "w1:p3" })], panes: [MARKED("implementer (claude opus)")] });
    assertDone(res);
    assert.equal(res.calls, "");
    assert.match(res.out, new RegExp(`launch: herdr agent start sp-\\w+-0042-${name} `));
  }
});

runScenarios("which session each round goes to, and what is confirmed before anything is done to it");
