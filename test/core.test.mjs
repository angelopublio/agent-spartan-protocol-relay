import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Stop } from "../src/core/errors.mjs";
import { DEFAULT_HOSTS, accessArgs, resolveHost, hostForKind, shellQuote, withToken } from "../src/core/hosts.mjs";
import { parseBindings, bindingFor, modelArgs } from "../src/core/bindings.mjs";
import { parseTask, nextAction, lastVerdict, captureBodyLines, capturedTheResponse, MIN_CAPTURE_BODY_LINES } from "../src/core/task.mjs";
import { abandonedRound, afterReview, changedParts, folderFingerprint, persistPrompt, blockedStop } from "../src/core/relay.mjs";
import { rerunNotes, stopMessage } from "../src/core/interrupt.mjs";
import { reviewHistory, reviewCycle, readHistory, captureName, lostCaptureName, blockedCaptureName, countsFor, numberedName, recordedCapture } from "../src/core/history.mjs";
import { agentNames, authorRole, paneTitle, repoHash, sessionRole, taskNumber, requireRole, REPO_HASH_LENGTH, NAME_ROLES } from "../src/core/names.mjs";
import { parseArgs, parseAgentNameArgs } from "../src/cli.mjs";
import { choosePaneSplit, MIN_AGENT_COLS } from "../src/adapters/herdr/adapter.mjs";

const AGENTS = `# Repository

## Agent hosts

| Binding | Host | Client context | Model | Effort |
| --- | --- | --- | --- | --- |
| planner | Claude Code | personal | claude-opus-5 | high |
| reviewer.plan | Codex | personal | gpt-6.1-terra | medium |
| implementer | Cursor | personal | cursor-grok-4.6-high-fast | none |
| arbiter.implementation | Claude Code | personal | claude-opus-5 | high |

## Next section
`;

function task({ status = "active", role = "reviewer", id = "HX-003", permission = "read-only", host = "Codex", type = "implementation", promptId = id, promptRole = role } = {}) {
  return `---
status: ${status}
task_type: ${type}
next_role: ${role}
next_handoff_id: ${id}
handoff_id: HX-002
---

# Task

## Next Handoff

\`\`\`text
Recommended execution (human decides):
- Host: ${host}
- Role: ${role}
- Handoff: ${id}
- Permission: ${permission}
\`\`\`

\`\`\`text
Open \`spartan/tasks/0001-x.md\` (handoff ${promptId}).

Act as ${promptRole}. Review the implementation as a whole.
\`\`\`
`;
}

test("parseBindings reads the Agent hosts table", () => {
  const b = parseBindings(AGENTS);
  assert.equal(b.planner.host, "Claude Code");
  assert.equal(b["reviewer.plan"].effort, "medium");
  assert.equal(b.implementer.effort, "none");
});

test("parseBindings returns null without the section and rejects a bad effort", () => {
  assert.equal(parseBindings("# Nothing here\n"), null);
  assert.throws(() => parseBindings(AGENTS.replace("| medium |", "| extreme |")), Stop);
});

test("bindingFor maps roles, reviewers and arbiters", () => {
  const b = parseBindings(AGENTS);
  assert.equal(bindingFor(b, { role: "planner", readOnly: false, reviewKind: "plan" }).binding, "planner");
  assert.equal(bindingFor(b, { role: "reviewer", readOnly: true, reviewKind: "plan" }).binding, "reviewer.plan");
  assert.equal(bindingFor(b, { role: "arbiter", readOnly: true, reviewKind: "implementation" }).binding, "arbiter.implementation");
  assert.equal(bindingFor(b, { role: "reviewer", readOnly: true, reviewKind: "implementation" }), null);
});

test("modelArgs translates model and effort per client", () => {
  assert.deepEqual(modelArgs("claude", { model: "m", effort: "high" }), ["--model", "m", "--effort", "high"]);
  assert.deepEqual(modelArgs("codex", { model: "m", effort: "max" }), ["-c", 'model="m"', "-c", 'model_reasoning_effort="xhigh"']);
  assert.deepEqual(modelArgs("cursor", { model: "x-high-fast", effort: "none" }), ["--model", "x-high-fast"]);
  assert.deepEqual(modelArgs("cursor", { model: "x", effort: "low" }), ["--model", "x[effort=low]"]);
  assert.throws(() => modelArgs("cursor", { model: "x-high", effort: "low" }), Stop);
  assert.deepEqual(modelArgs("claude", null), []);
});

test("resolveHost matches names and aliases, longest first", () => {
  assert.equal(resolveHost(DEFAULT_HOSTS, "Codex (bound by AGENTS.md)"), "Codex");
  assert.equal(resolveHost(DEFAULT_HOSTS, "Grok Build"), "Grok");
  assert.throws(() => resolveHost(DEFAULT_HOSTS, "Unknown"), Stop);
  assert.equal(hostForKind(DEFAULT_HOSTS, "cursor"), "Cursor");
});

test("withToken prefixes the host's Spartan invocation", () => {
  assert.match(withToken(DEFAULT_HOSTS, "Codex", "Open x"), /^\$spartan Open x/);
  assert.match(withToken({ H: { token: "" } }, "H", "Open x"), /^Use the spartan skill/);
});

test("nextAction returns a consistent read-only review", () => {
  const a = nextAction(parseTask(task()));
  assert.equal(a.id, "HX-003");
  assert.equal(a.readOnly, true);
  assert.equal(a.reviewKind, "implementation");
});

test("nextAction stops on completion, human-operator and disagreements", () => {
  assert.throws(() => nextAction(parseTask(task({ status: "completed" }))), (e) => e instanceof Stop && e.ok);
  assert.throws(() => nextAction(parseTask(task({ role: "human-operator", promptRole: "human-operator" }))), /human-operator/);
  assert.throws(() => nextAction(parseTask(task({ promptId: "HX-009" }))), /disagree/);
  assert.throws(() => nextAction(parseTask(task({ id: "H1-001" }))), /not a Spartan handoff identifier/);
  for (const bad of ["HX-000", "HX-1", "HX-01", "HX-0001", "HX-0999"]) assert.throws(() => nextAction(parseTask(task({ id: bad }))), /not a Spartan handoff identifier/);
  for (const good of ["HX-001", "HX-999", "HX-1000", "HX-1234"]) assert.equal(nextAction(parseTask(task({ id: good }))).id, good);
  assert.throws(() => nextAction(parseTask(task({ promptRole: "implementer" }))), /roles disagree/);
  assert.throws(() => nextAction(parseTask(task({ permission: "maybe" }))), /Permission/);
});

test("lastVerdict takes the final verdict line", () => {
  assert.equal(lastVerdict("SPARTAN-VERDICT: APPROVED\nlater\nSPARTAN-VERDICT: CHANGES_REQUESTED"), "CHANGES_REQUESTED");
  assert.equal(lastVerdict("no verdict"), null);
});

// The shape a lost capture has: the host's collapsed pane, holding the echoed prompt, the
// verdict and the footer, and nothing the reviewer said. Measured from two production rounds
// whose reviewers worked 30 and 51 seconds.
const COLLAPSED_PANE = [
  "\u203a $spartan Open `spartan/tasks/0002-example.md` (handoff HX-015). Act as rev\u2026",
  "  SPARTAN-VERDICT: CHANGES_REQUESTED",
  "",
  "  Worked for 51s \u2022 07:48",
  "",
  "",
  "\u203a Ask Codex to do anything",
  "",
  "  Example Model high \u00b7 ~/src/example-project \u00b7 Review the implementation\u2026",
  "  \u2190 for agents \u00b7 ? for shortcuts                             \u26a0 1 warning \u00b7 f2 to view",
].join("\n");

// The thinnest capture a real round produced that did carry its result: ten non-empty lines
// before the verdict. Every one of them is elided with an ellipsis, the way a host shortens a
// path it cannot fit, so the test also pins that an ellipsis is not evidence of a lost capture.
const THIN_RESULT = [
  "  Reviewed the implementation against the plan.",
  "",
  "  - Scope: the three files the plan names, read in ~/src/\u2026/example-project.",
  "  - Finding: the guard added in src/\u2026/input.mjs rejects an empty value.",
  "  - Finding: the test added covers the empty value but not the missing one.",
  "  - Evidence: ran the suite read-only; see ~/src/\u2026/example-project output.",
  "  - Evidence: git status --porcelain is empty.",
  "  - Host: Example Host, model example-model, effort high, vendor Example.",
  "  - Read only; no file was created, changed or deleted.",
  "  - One change is required before this phase advances.",
  "  - No further review of this phase is opened by this round.",
  "",
  "  SPARTAN-VERDICT: CHANGES_REQUESTED",
  "",
  "  Worked for 4m 12s \u2022 08:15",
].join("\n");

test("captureBodyLines measures what the capture holds before its verdict", () => {
  assert.equal(captureBodyLines("a\n\n b \nSPARTAN-VERDICT: APPROVED\nfooter"), 2);
  assert.equal(captureBodyLines("SPARTAN-VERDICT: APPROVED\nSPARTAN-VERDICT: BLOCKED"), 1);
  assert.equal(captureBodyLines("one\ntwo\nthree"), 3); // no verdict line: the whole read is the body
  assert.equal(captureBodyLines(""), 0);
});

test("capturedTheResponse rejects a collapsed pane and keeps the thinnest real result", () => {
  assert.equal(captureBodyLines(COLLAPSED_PANE), 1);
  assert.equal(capturedTheResponse(COLLAPSED_PANE), false);
  assert.equal(lastVerdict(COLLAPSED_PANE), "CHANGES_REQUESTED"); // a verdict alone is not a result
  assert.equal(captureBodyLines(THIN_RESULT), 10);
  assert.equal(capturedTheResponse(THIN_RESULT), true);
  assert.ok(captureBodyLines(COLLAPSED_PANE) < MIN_CAPTURE_BODY_LINES && MIN_CAPTURE_BODY_LINES < captureBodyLines(THIN_RESULT));
  assert.equal(capturedTheResponse(""), false); // a read that brought nothing back at all
});

test("a lost capture is kept for the human and spends no review cycle", () => {
  const lost = lostCaptureName("HX-015", "implementation", false);
  assert.equal(lost, "HX-015-implementation-review.not-captured.txt");
  assert.equal(lostCaptureName("HX-019", "plan", true), "HX-019-plan-arbitration.not-captured.txt");
  const history = reviewHistory([lost, lostCaptureName("HX-019", "plan", true)], "implementation");
  assert.deepEqual(history.reviews, []);
  assert.equal(history.arbitration, null);
  assert.deepEqual(history.legacy, []);
  // So the refused round is still review 1 of 3, and an arbitrated phase stays open.
  assert.equal(reviewCycle(history, { reviewKind: "implementation", id: "HX-015", maxCycles: 3, dir: ".spartan-relay/0002" }), 1);
});

test("a BLOCKED round is kept for the human and spends no review cycle", () => {
  const blocked = blockedCaptureName("HX-018", "plan", false);
  assert.equal(blocked, "HX-018-plan-review.blocked-on-host.txt");
  assert.equal(blockedCaptureName("HX-031", "plan", true), "HX-031-plan-arbitration.blocked-on-host.txt");
  const names = ["HX-014-plan-review.txt", "HX-016-plan-review.txt", blocked, blockedCaptureName("HX-031", "plan", true)];
  const history = reviewHistory(names, "plan");
  assert.deepEqual(history.reviews, ["HX-014", "HX-016"]);
  assert.equal(history.arbitration, null);
  assert.deepEqual(history.legacy, []);
  // The next review of the phase is still 3 of 3: the BLOCKED round took no cycle.
  assert.equal(reviewCycle(history, { reviewKind: "plan", id: "HX-019", maxCycles: 3, dir: ".spartan-relay/0007" }), 3);
  // The same handoff, run again because its persist did not adopt, is that same next cycle.
  assert.equal(reviewCycle(history, { reviewKind: "plan", id: "HX-018", maxCycles: 3, dir: ".spartan-relay/0007" }), 3);
  // A BLOCKED arbitration is not the phase's arbitration, so the phase can be ruled again.
  assert.equal(reviewCycle(history, { reviewKind: "plan", id: "HX-032", maxCycles: 3, arbiter: true, dir: ".spartan-relay/0007" }), 2);
  const stop = blockedStop({ id: "HX-018", reviewKind: "plan", capture: ".spartan-relay/0007/HX-018-plan-review.blocked-on-host.txt" });
  assert.equal(
    stop,
    "HX-018 returned BLOCKED, which stops the plan phase for you and is not a review of the work. It was not counted against the phase; the round is in .spartan-relay/0007/HX-018-plan-review.blocked-on-host.txt. Clear the blocker, then continue the task: the plan phase still has the budget this round found.",
  );
});

test("afterReview routes to the arbiter at the cycle limit", () => {
  const r = afterReview({ verdict: "CHANGES_REQUESTED", arbiter: false, reviewKind: "plan", cycle: 3, maxCycles: 3, arbiterBound: true });
  assert.equal(r.toArbiter, true);
  assert.equal(r.authorization, "persist only");
  const early = afterReview({ verdict: "CHANGES_REQUESTED", arbiter: false, reviewKind: "implementation", cycle: 1, maxCycles: 3, arbiterBound: true });
  assert.equal(early.toArbiter, false);
  assert.equal(early.authorization, "persist and correct");
  const ruling = afterReview({ verdict: "CHANGES_REQUESTED", arbiter: true, reviewKind: "plan", cycle: 3, maxCycles: 3, arbiterBound: true });
  assert.match(ruling.next, /one required change/);
  const blocked = afterReview({ verdict: "BLOCKED", arbiter: false, reviewKind: "plan", cycle: 3, maxCycles: 3, arbiterBound: true });
  assert.equal(blocked.toArbiter, false);
  assert.equal(blocked.authorization, "persist only");
});

test("persistPrompt names the handoff and the capture", () => {
  const p = persistPrompt({ rel: "spartan/tasks/0001-x.md", action: { id: "HX-003", role: "reviewer" }, verdict: "APPROVED", capture: ".spartan-relay/0001/HX-003-review.txt", authorization: "persist only", next: "", arbiter: false });
  assert.match(p, /\(handoff HX-003\)/);
  assert.match(p, /\.spartan-relay\/0001\/HX-003-review\.txt/);
});

test("reviewHistory reads one phase's durable state from the capture names", () => {
  const names = [
    "HX-006-plan-review.txt",
    "HX-004-plan-review.txt",
    "HX-021-plan-arbitration.txt",
    "HX-030-implementation-review.txt",
    "hosts.json",
  ];
  const plan = reviewHistory(names, "plan");
  assert.deepEqual(plan.reviews, ["HX-004", "HX-006"]); // handoff order, not readdir order
  assert.equal(plan.arbitration, "HX-021");
  assert.deepEqual(plan.legacy, []);
  const implementation = reviewHistory(names, "implementation");
  assert.deepEqual(implementation.reviews, ["HX-030"]);
  assert.equal(implementation.arbitration, null);
  assert.deepEqual(reviewHistory(["HX-1000-plan-review.txt", "HX-999-plan-review.txt"], "plan").reviews, ["HX-999", "HX-1000"]);
});

test("reviewCycle resumes the review budget from the captures instead of granting it again", () => {
  const opts = { reviewKind: "plan", maxCycles: 3, dir: ".spartan-relay/0002" };
  const two = reviewHistory(["HX-004-plan-review.txt", "HX-006-plan-review.txt"], "plan");
  // Two reviews are captured, so the next one is the third and last: the arbiter follows it.
  assert.equal(reviewCycle(two, { ...opts, id: "HX-008" }), 3);
  assert.equal(afterReview({ verdict: "CHANGES_REQUESTED", arbiter: false, reviewKind: "plan", cycle: 3, maxCycles: 3, arbiterBound: true }).toArbiter, true);
  // A handoff already captured is the same round again, after a persist round that failed.
  assert.equal(reviewCycle(two, { ...opts, id: "HX-006" }), 2);
  const three = reviewHistory(["HX-004-plan-review.txt", "HX-006-plan-review.txt", "HX-008-plan-review.txt"], "plan");
  assert.throws(() => reviewCycle(three, { ...opts, id: "HX-010" }), /plan review limit \(3\) reached: HX-004, HX-006, HX-008/);
  assert.throws(() => reviewCycle(three, { ...opts, id: "HX-010" }), /\.spartan-relay\/0002/);
  assert.equal(reviewCycle(reviewHistory([], "plan"), { ...opts, id: "HX-004" }), 1);
});

test("reviewCycle keeps an arbitrated phase closed across a restart", () => {
  const opts = { reviewKind: "plan", maxCycles: 3, dir: ".spartan-relay/0002" };
  const arbitrated = reviewHistory(["HX-004-plan-review.txt", "HX-021-plan-arbitration.txt"], "plan");
  assert.throws(() => reviewCycle(arbitrated, { ...opts, id: "HX-022" }), /was arbitrated \(HX-021\); another review of it is not allowed/);
  assert.throws(() => reviewCycle(arbitrated, { ...opts, id: "HX-030", arbiter: true }), /was already arbitrated \(HX-021\)/);
  // Re-running the arbitration itself is allowed: its persist round can have failed after it.
  assert.equal(reviewCycle(arbitrated, { ...opts, id: "HX-021", arbiter: true }), 1);
  // The other phase is untouched by it.
  assert.equal(reviewCycle(reviewHistory(["HX-021-plan-arbitration.txt"], "implementation"), { ...opts, reviewKind: "implementation", id: "HX-030" }), 1);
});

test("reviewHistory counts a phase-less capture against the phase it is asked about", () => {
  const legacy = ["HX-002-review.txt", "HX-004-review.txt", "HX-009-arbitration.txt"];
  const h = reviewHistory(legacy, "implementation");
  assert.deepEqual(h.reviews, ["HX-002", "HX-004"]);
  assert.equal(h.arbitration, "HX-009");
  assert.deepEqual(h.legacy, legacy);
  // The same names answer for either phase, because the name says nothing about the phase.
  assert.deepEqual(reviewHistory(legacy, "plan").reviews, ["HX-002", "HX-004"]);
  // Every stop names the phase-less files it counted, so the attribution is never silent.
  assert.throws(
    () => reviewCycle(h, { reviewKind: "implementation", id: "HX-011", maxCycles: 3, dir: ".spartan-relay/0002" }),
    /HX-002-review\.txt, HX-004-review\.txt, HX-009-arbitration\.txt name no phase and were counted against the implementation phase/,
  );
  // One handoff captured under both namings spends one cycle, not two.
  assert.deepEqual(reviewHistory(["HX-004-review.txt", "HX-004-implementation-review.txt"], "implementation").reviews, ["HX-004"]);
});

test("readHistory reads back what captureName writes, and a missing folder is empty state", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "spartan-relay-test-"));
  try {
    const dir = path.join(".spartan-relay", "0001");
    assert.deepEqual(readHistory(repo, dir, "plan"), { reviews: [], arbitration: null, legacy: [] });
    fs.mkdirSync(path.join(repo, dir), { recursive: true });
    for (const name of [captureName("HX-004", "plan", false), captureName("HX-021", "plan", true), captureName("HX-030", "implementation", false)]) {
      fs.writeFileSync(path.join(repo, dir, name), "SPARTAN-VERDICT: APPROVED\n");
    }
    const plan = readHistory(repo, dir, "plan");
    assert.deepEqual(plan.reviews, ["HX-004"]);
    assert.equal(plan.arbitration, "HX-021");
    assert.deepEqual(readHistory(repo, dir, "implementation").reviews, ["HX-030"]);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("parseArgs reads options and rejects unknown ones", () => {
  const o = parseArgs(["spartan/tasks/0001-x.md", "--max-cycles", "2", "--dry-run"]);
  assert.equal(o.maxCycles, 2);
  assert.equal(o.dryRun, true);
  assert.equal(parseArgs(["spartan/tasks/0001-x.md"]).maxCycles, null); // not given
  assert.throws(() => parseArgs(["--nope"]), Stop);
  assert.throws(() => parseArgs([]), Stop);
});

test("choosePaneSplit keeps agents at least MIN_AGENT_COLS wide and skips reserved panes", () => {
  const pane = (id, width, height) => ({ pane_id: id, rect: { width, height } });
  assert.deepEqual(choosePaneSplit([pane("a", 123, 69)]), { pane: "a", direction: "right" });
  assert.deepEqual(choosePaneSplit([pane("a", 80, 69)]), { pane: "a", direction: "down" });
  assert.equal(choosePaneSplit([pane("a", MIN_AGENT_COLS - 1, 69)]), null);
  assert.deepEqual(choosePaneSplit([pane("cockpit", 200, 69), pane("b", 70, 40)], new Set(["cockpit"])), { pane: "b", direction: "down" });
  assert.deepEqual(choosePaneSplit([pane("cockpit", 200, 40), pane("relay", 200, 20)], new Set(["cockpit", "relay"])), { pane: "cockpit", direction: "right" });
});

test("versionAtLeast compares dotted versions", async () => {
  const { versionAtLeast } = await import("../src/setup/environment.mjs");
  assert.equal(versionAtLeast("herdr 0.9.3", "0.9.0"), true);
  assert.equal(versionAtLeast("0.8.12", "0.9.0"), false);
  assert.equal(versionAtLeast("1.0.0", "0.9.0"), true);
  assert.equal(versionAtLeast("none", "0.9.0"), false);
});

test("findWorkspace matches a cockpit or relay pane opened in the repository, then the label", async () => {
  const { findWorkspace } = await import("../src/adapters/herdr/adapter.mjs");
  const workspaces = [{ workspace_id: "w1", label: "other" }, { workspace_id: "w2", label: "repo" }, { workspace_id: "w3", label: "named" }];
  const panes = [
    { workspace_id: "w1", label: "cockpit", cwd: "/x/other" },
    { workspace_id: "w2", label: "relay", cwd: "/x/repo/sub", foreground_cwd: "/x/repo/sub" },
    { workspace_id: "w3", cwd: "/x/repo" },
  ];
  assert.equal(findWorkspace({ panes, workspaces, root: "/x/repo", label: "anything" }).workspace_id, "w2");
  assert.equal(findWorkspace({ panes: [], workspaces, root: "/x/repo", label: "named" }).workspace_id, "w3");
  assert.equal(findWorkspace({ panes, workspaces, root: "/x/repository", label: "none" }), null);
});

test("parseWorkspaceArgs resolves the directory and the label", async () => {
  const { parseWorkspaceArgs } = await import("../src/cli.mjs");
  assert.deepEqual(parseWorkspaceArgs(["--label", "demo"], "/x/repo"), { dir: "/x/repo", label: "demo" });
  assert.deepEqual(parseWorkspaceArgs(["../other"], "/x/repo"), { dir: "/x/other", label: null });
  assert.throws(() => parseWorkspaceArgs(["--nope"], "/x"), Stop);
});

test("atShellPrompt tells a free pane from one still running an agent", async () => {
  const { atShellPrompt } = await import("../src/adapters/herdr/adapter.mjs");
  assert.equal(atShellPrompt({ shell_pid: 1, foreground_processes: [{ pid: 1, argv0: "zsh" }] }), true);
  assert.equal(atShellPrompt({ shell_pid: 1, foreground_processes: [{ pid: 2, argv0: "cursor-agent" }] }), false);
  assert.equal(atShellPrompt({ shell_pid: 1, foreground_processes: [] }), false);
  assert.equal(atShellPrompt(null), false);
});

test("chooseAgentPane reuses a free pane of the same host before splitting another", async () => {
  const { chooseAgentPane, hostMark, MIN_AGENT_COLS } = await import("../src/adapters/herdr/adapter.mjs");
  const pane = (id, width, height) => ({ pane_id: id, rect: { width, height } });
  const panes = [pane("cockpit", 200, 46), pane("free", 80, 30), pane("wider", 90, 30)];
  const reserved = new Set(["cockpit"]);
  assert.deepEqual(chooseAgentPane(panes, { reserved, reusable: (p) => p.pane_id === "free" }), { reuse: "free" });
  assert.deepEqual(chooseAgentPane(panes, { reserved, reusable: () => true }), { reuse: "wider" });
  // Nothing free: the split is the one choosePaneSplit would have made on its own.
  assert.deepEqual(chooseAgentPane(panes, { reserved }), { split: { pane: "wider", direction: "down" } });
  // A free pane too narrow for herdr's host detection is not reused.
  assert.deepEqual(
    chooseAgentPane([pane("cockpit", 200, 46), pane("thin", MIN_AGENT_COLS - 1, 40)], { reserved, reusable: () => true }),
    { split: { pane: "cockpit", direction: "right" } },
  );
  assert.equal(chooseAgentPane([pane("thin", 10, 10)], { reusable: () => true }), null);
  assert.equal(hostMark("Claude Code"), "claude-code");
  assert.equal(hostMark("Grok"), "grok");
});

test("awaitStart watches the input box on every step, not once per grace period", async () => {
  const { awaitStart, STALL_GRACE_MS, STALL_POLL_MS, MAX_PASTE_SUBMITS } = await import("../src/adapters/herdr/adapter.mjs");
  const { hasPendingPaste } = await import("../src/core/host-screen.mjs");
  const box = (inner) => ` ${"▄".repeat(40)}\n${inner}\n ${"▀".repeat(40)}\n  Grok 4.6 High Fast   Run Everything`;

  // The host dropped the Enter: the prompt sits in the box until Enter lands, and the agent
  // starts on the step right after it.
  let screen = box("  Open `spartan/tasks/0001-x.md` (handoff HX-009).\n\n  Return only the next handoff.");
  let started = false;
  const waits = [];
  const pressed = [];
  const ok = awaitStart({
    graceMs: 60,
    stepMs: 10,
    waitStep: (ms) => {
      waits.push(ms);
      return started;
    },
    submit: (attempt) => {
      if (!hasPendingPaste(screen)) return false;
      pressed.push(attempt);
      screen = box("  → Add a follow-up");
      started = true;
      return true;
    },
  });
  assert.equal(ok, true);
  assert.deepEqual(pressed, [1]);
  assert.deepEqual(waits, [10]);

  // An idle box is never touched, and the steps add up to the grace period, no more.
  const steps = [];
  assert.equal(
    awaitStart({
      graceMs: 25,
      stepMs: 10,
      waitStep: (ms) => {
        steps.push(ms);
        return false;
      },
      submit: () => false,
    }),
    false,
  );
  assert.deepEqual(steps, [10, 10, 5]);

  // Enter is pressed at most maxSubmits times, however long the box stays full.
  let presses = 0;
  assert.equal(
    awaitStart({
      graceMs: 100,
      stepMs: 10,
      maxSubmits: 2,
      waitStep: () => false,
      submit: () => {
        presses++;
        return true;
      },
    }),
    false,
  );
  assert.equal(presses, 2);

  // The shipped schedule checks the box many times inside the grace period, and retries.
  assert.ok(STALL_GRACE_MS / STALL_POLL_MS >= 10);
  assert.ok(MAX_PASTE_SUBMITS > 1);
});

test("releasePolicy closes the relay's producer pane only on a completed task", async () => {
  const { releasePolicy } = await import("../src/core/relay.mjs");
  const producer = { name: "sp-0001-producer", pane: "w1:p5", host: "Cursor", owned: true };
  assert.equal(releasePolicy({ completed: true, producer }).close, true);
  assert.match(releasePolicy({ completed: true, producer }).reason, /pane w1:p5 is closed/);
  assert.equal(releasePolicy({ completed: false, producer }).close, false);
  assert.match(releasePolicy({ completed: false, producer }).reason, /stays open in pane w1:p5/);
  const adopted = { ...producer, name: "sp-0001-owner", owned: false };
  assert.equal(releasePolicy({ completed: true, producer: adopted }).close, false);
  assert.match(releasePolicy({ completed: true, producer: adopted }).reason, /your Cursor session sp-0001-owner/);
  assert.deepEqual(releasePolicy({ completed: true, producer: null }), { close: false, reason: null });
});

// The multiplexer's agent-name registry is global to the machine while Spartan task numbers
// restart at 0001 in every repository, so a name built from the task number alone belongs to
// no repository in particular and two checkouts at the same number compete for it.
test("agent names carry a stable per-repository hash, so two checkouts never collide", () => {
  const one = agentNames("sp", "/some/checkout", "0008");
  const other = agentNames("sp", "/another/checkout", "0008");
  assert.match(one.for("planner"), /^sp-[a-z0-9]{4}-0008-planner$/);
  assert.notEqual(one.hash, other.hash);
  for (const role of NAME_ROLES) assert.notEqual(one.for(role), other.for(role));

  // The same checkout always answers the same, call after call.
  assert.equal(one.for("reviewer-plan"), agentNames("sp", "/some/checkout", "0008").for("reviewer-plan"));
  assert.equal(repoHash("/some/checkout"), repoHash("/some/checkout"));

  // One character of difference is a different identity, and nothing but identity is carried:
  // four characters of lowercase base 36, from which no part of the path can be read back.
  assert.notEqual(repoHash("/some/checkout"), repoHash("/some/checkouts"));
  for (const repo of ["/some/checkout", "/", "C:\\work\\repo", "/x".repeat(200)]) {
    assert.match(repoHash(repo), /^[a-z0-9]{4}$/);
    assert.equal(repoHash(repo).length, REPO_HASH_LENGTH);
  }

  // The names earlier versions gave, with the hash and before it existed, which are still found.
  assert.equal(one.old("owner"), `sp-${one.hash}-0008-owner`);
  assert.equal(one.legacy("owner"), "sp-0008-owner");
  assert.equal(one.legacy("producer"), "sp-0008-producer");
});

test("taskNumber reads the task number from a number or a task file path", () => {
  assert.equal(taskNumber("0008"), "0008");
  assert.equal(taskNumber("0008-slug.md"), "0008");
  assert.equal(taskNumber(path.join("spartan", "tasks", "0008-slug.md")), "0008");
  assert.equal(taskNumber("008-slug.md"), null);
  assert.equal(taskNumber("slug-0008.md"), null);
  assert.equal(taskNumber("spartan/tasks"), null);
});

test("parseAgentNameArgs takes one task and one known role", () => {
  assert.deepEqual(parseAgentNameArgs(["0008", "planner"]), { task: "0008", taskNo: "0008", role: "planner" });
  assert.throws(() => parseAgentNameArgs(["0008", "nobody"]), Stop);
  assert.throws(() => parseAgentNameArgs(["nope", "planner"]), Stop);
  assert.throws(() => parseAgentNameArgs(["0008"]), Stop);
  assert.throws(() => parseAgentNameArgs(["0008", "planner", "extra"]), Stop);
  assert.throws(() => parseAgentNameArgs(["--who", "planner"]), Stop);
  for (const role of NAME_ROLES) assert.equal(requireRole(role), role);
});

// `agent-name` exists so that no human and no cockpit ever builds the hash by hand. Its
// answer has to be the name adoption looks for, from any folder of the checkout and from a
// process that shares nothing with the run.
test("agent-name prints, in its own process, the name adoption looks for", async () => {
  const { chooseProducer } = await import("../src/adapters/herdr/adapter.mjs");
  const cli = fileURLToPath(new URL("../bin/spartan-relay.mjs", import.meta.url));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "spartan-relay-test-"));
  try {
    execFileSync("git", ["-C", tmp, "init"], { stdio: "ignore" });
    const repo = execFileSync("git", ["-C", tmp, "rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
    const printed = (cwd, args) => execFileSync(process.execPath, [cli, "agent-name", ...args], { cwd, encoding: "utf8" });
    const names = agentNames("sp", repo, "0008");

    assert.equal(printed(repo, ["0008", "planner"]), `${names.for("planner")}\n`);
    for (const role of NAME_ROLES) assert.equal(printed(repo, ["0008", role]).trim(), names.for(role));

    // A deeper folder of the same checkout is the same repository, so it is the same name.
    const tasks = path.join(repo, "spartan", "tasks");
    fs.mkdirSync(tasks, { recursive: true });
    assert.equal(printed(tasks, ["0008", "planner"]).trim(), names.for("planner"));

    // Given the task file, it resolves the repository from that file, as a run does.
    const file = path.join(tasks, "0008-slug.md");
    fs.writeFileSync(file, "");
    assert.equal(printed(os.tmpdir(), [file, "planner"]).trim(), names.for("planner"));

    // And that name is the one a run adopts.
    const session = { name: names.for("planner").trim(), pane_id: "w1:p2", cwd: repo };
    assert.equal(chooseProducer([session], { names, repo, role: "planner" }).name, session.name);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("a session name fits herdr, and only `implementation` is shortened in it", () => {
  const names = agentNames("sp", "/some/checkout", "0008");
  const endings = ["planner", "reviewer-plan", "arbiter-plan", "implementer", "reviewer-impl", "arbiter-impl"];
  assert.deepEqual(NAME_ROLES.map((role) => names.for(role)), endings.map((end) => `sp-${names.hash}-0008-${end}`));
  for (const role of NAME_ROLES) assert.match(names.for(role), /^[a-z][a-z0-9_-]{0,31}$/); // what herdr accepts
  // The session of a writable round of any other role has one name, and `agent-name` prints none.
  for (const role of ["verifier", "investigator", "reviewer"]) assert.equal(names.for(role), `sp-${names.hash}-0008-aux`);
  // It is known by its form, also from another task or another checkout, and nothing else is.
  for (const from of [names, agentNames("sp", "/some/checkout", "0011"), agentNames("sp", "/another/checkout", "0008")]) assert.equal(names.isAux(from.for("verifier")), true);
  for (const name of [undefined, "my-aux", "aux", "sp-aux", "sp-0008-aux", "sp-abcde-0008-aux", "sp-ab1c-0008-aux-2", "x-sp-ab1c-0008-aux", ...NAME_ROLES.map((role) => names.for(role))]) assert.equal(names.isAux(name), false, name);
  for (const role of ["verifier", "aux"]) assert.throws(() => requireRole(role), /is not an agent role; use one of/);
});

test("the role of a session comes from the action it takes", () => {
  const role = (action, reviewKind, readOnly = false) => sessionRole({ role: action, readOnly, reviewKind });
  for (const kind of ["plan", "implementation"]) {
    for (const who of ["reviewer", "independent-reviewer", "verifier"]) assert.equal(role(who, kind, true), `reviewer-${kind}`);
    assert.equal(role("arbiter", kind, true), `arbiter-${kind}`);
    assert.equal(role("planner", kind), "planner");
    assert.equal(role("implementer", kind), "implementer");
    for (const who of ["investigator", "verifier", "reviewer"]) assert.equal(role(who, kind), who);
  }
  assert.deepEqual([authorRole("plan"), authorRole("implementation")], ["planner", "implementer"]);
});

test("a pane's title says the role, then the host and a short form of the model", () => {
  const model = (kind, name) => paneTitle({ role: "planner", kind, model: name });
  for (const [kind, name, short] of [
    ["claude", "claude-opus-5-6", "claude opus"],
    ["codex", "gpt-6.1-terra", "codex terra"],
    ["codex", "gpt-5.6", "codex gpt-5.6"],
    ["cursor", "cursor-grok-4.6-high-fast", "cursor grok"],
    ["cursor", "composer-2.5", "cursor composer"],
    ["grok", "grok-4.7", "grok 4.7"],
  ]) assert.equal(model(kind, name), `planner (${short})`);
  assert.equal(model("claude"), "planner (claude)");
  assert.deepEqual(NAME_ROLES.map((role) => paneTitle({ role, kind: "claude", model: "claude-sonnet-5-6" })), [
    "planner (claude sonnet)",
    "reviewer plan (claude sonnet)",
    "arbiter plan (claude sonnet)",
    "implementer (claude sonnet)",
    "reviewer implementation (claude sonnet)",
    "arbiter implementation (claude sonnet)",
  ]);
  // The title is kept in a pane token too, and herdr cuts that at 80 characters.
  assert.ok(model("other", "x".repeat(64)).length <= 80);
  assert.equal(paneTitle({ role: "arbiter-implementation", kind: "other", model: "x".repeat(64) }).length, 80);
});

test("a word of an earlier version is refused with the roles that replace it", () => {
  for (const [word, says] of [
    ["owner", /planner, or implementer for a session that implements/],
    ["producer", /use planner or implementer$/],
    ["reviewer", /use reviewer-plan or reviewer-implementation$/],
    ["arbiter", /use arbiter-plan or arbiter-implementation$/],
    ["constructor", /use one of planner, reviewer-plan, arbiter-plan, implementer, reviewer-implementation, arbiter-implementation$/],
  ]) assert.throws(() => requireRole(word), (e) => e instanceof Stop && says.test(e.message));
});

test("a pane is the relay's only with both marks and the title the marks say", async () => {
  const { isMarked } = await import("../src/adapters/herdr/adapter.mjs");
  const tokens = { "spartan-relay-host": "claude-code", "spartan-relay-title": "planner (claude opus)" };
  const pane = { label: "planner (claude opus)", tokens };
  assert.equal(isMarked(pane), true);
  assert.equal(isMarked(pane, "Claude Code"), true);
  assert.equal(isMarked(pane, "Codex"), false);
  assert.equal(isMarked({ ...pane, label: "mine" }), false);
  assert.equal(isMarked({ label: undefined, tokens: { "spartan-relay-host": "claude-code" } }), false);
  assert.equal(isMarked({ label: "planner (claude opus)" }), false);
  assert.equal(isMarked({ label: "sp-claude-code" }, "Claude Code"), false);
  assert.equal(isMarked(undefined), false);
});

test("confirm says who is in a pane, and unknown only after three more tries", async () => {
  const { confirm } = await import("../src/adapters/herdr/adapter.mjs");
  const known = { name: "a", pane: "p1" };
  const seen = (list) => confirm(known, { read: () => ({ agents: list, panes: [] }), wait: () => assert.fail("waited") });
  const at = (name, pane_id) => ({ name, pane_id });
  assert.equal(seen([at("a", "p1")]).state, "live");
  assert.deepEqual([seen([at("a", "p2")]).state, seen([at("a", "p2")]).holder], ["gone", null]);
  assert.deepEqual([seen([at("b", "p1"), at("a", "p2")]).state, seen([at("b", "p1")]).holder.name], ["gone", "b"]);
  assert.equal(seen([{ pane_id: "p1" }]).state, "gone");
  assert.equal(confirm({ name: null, pane: "p1" }, { read: () => ({ agents: [{ pane_id: "p1" }], panes: [] }) }).state, "live");

  const failing = (times) => {
    const waits = [];
    let calls = 0;
    const read = () => {
      if (calls++ < times) throw new Error("no answer");
      return { agents: [at("a", "p1")], panes: [] };
    };
    return [confirm(known, { read, wait: (ms) => waits.push(ms) }), waits];
  };
  assert.deepEqual([failing(3)[0].state, failing(3)[1]], ["live", [2000, 2000, 2000]]);
  const [unknown, waits] = failing(4);
  assert.deepEqual([unknown.state, unknown.why, waits.length], ["unknown", "no answer", 3]);
});

test("adoption takes the role's own name first and falls back to the names of earlier versions", async () => {
  const { chooseProducer } = await import("../src/adapters/herdr/adapter.mjs");
  const repo = "/some/checkout";
  const names = agentNames("sp", repo, "0008");
  const session = (name, cwd = repo) => ({ name, pane_id: `pane-${name}`, cwd });
  const pick = (list, over = {}) => chooseProducer(list, { names, repo, role: "planner", ...over });

  // In order: each one wins over all that follow it, wherever it is in the list.
  const order = [[names.for("planner"), null], [names.old("producer"), "producer"], [names.old("owner"), "owner"], ["sp-0008-producer", "producer"], ["sp-0008-owner", "owner"]];
  order.forEach(([name, word], i) => {
    const list = order.slice(i).map(([n]) => session(n)).reverse();
    assert.deepEqual(pick(list), { agent: session(name), name, word });
  });

  // The other author's name is not this role's, and a reviewer's never is.
  for (const role of NAME_ROLES.filter((r) => r !== "planner")) assert.equal(pick([session(names.for(role))]), null);
  assert.equal(pick([session(names.for("implementer"))], { role: "implementer" }).name, names.for("implementer"));

  // A protected pane and a session set aside are passed over, and the next name is taken.
  const both = [session(names.for("planner")), session(names.old("owner"))];
  assert.equal(pick(both, { isProtected: (id) => id === `pane-${names.for("planner")}` }).name, names.old("owner"));
  assert.equal(pick(both, { aside: [{ name: names.for("planner"), pane: `pane-${names.for("planner")}` }] }).name, names.old("owner"));
  // Set aside is a name in a pane: the same name elsewhere is somebody else.
  assert.equal(pick(both, { aside: [{ name: names.for("planner"), pane: "elsewhere" }] }).name, names.for("planner"));
  // Whether a pane is protected is asked only about a session that matches.
  assert.equal(pick([session("someone")], { isProtected: () => assert.fail("asked") }), null);

  // Another checkout's session at the same task number is not this run's planner: that
  // confusion is the defect the hash exists to prevent.
  const elsewhere = agentNames("sp", "/another/checkout", "0008");
  assert.equal(pick([session(elsewhere.for("planner")), session(elsewhere.old("owner")), session(elsewhere.old("producer"))]), null);
  assert.equal(pick([]), null);
  assert.equal(pick([{ pane_id: "w1:p9", cwd: repo }]), null);
});

// herdr's list of agents is machine-wide and a legacy name carries no repository, so the
// compatibility fallback is scoped by the session's own cwd. Without that, another checkout's
// pre-upgrade session would be adopted and this run's persistence prompts would write this
// task's review results into that repository's task file.
test("a legacy name is adopted only from a session working in this repository", async () => {
  const { chooseProducer, inRepo } = await import("../src/adapters/herdr/adapter.mjs");
  const repo = "/some/checkout";
  const names = agentNames("sp", repo, "0008");
  const session = (name, cwd) => ({ name, pane_id: `pane-${name}`, cwd });
  const pick = (list) => chooseProducer(list, { names, repo, role: "implementer" });

  for (const legacy of ["sp-0008-owner", "sp-0008-producer"]) {
    // Inside the repository: adopted, from its root and from a subdirectory of it.
    assert.equal(pick([session(legacy, repo)]).name, legacy);
    assert.equal(pick([session(legacy, `${repo}/spartan/tasks`)]).name, legacy);

    // Another checkout: not adopted, however the same its task number and name.
    assert.equal(pick([session(legacy, "/another/checkout")]), null);
    // Not even a sibling folder whose path merely begins with this repository's.
    assert.equal(pick([session(legacy, `${repo}-worktree`)]), null);
    // No cwd reported: not adopted, because nothing places the session in this repository.
    assert.equal(pick([session(legacy, undefined)]), null);
    assert.equal(pick([session(legacy, "")]), null);
  }

  // A session refused by the scope leaves the relay with no producer at all, rather than with
  // one in the wrong repository: the fallback narrows, it never redirects.
  assert.equal(pick([session("sp-0008-producer", "/another/checkout"), session("sp-0008-owner", "/another/checkout")]), null);

  // The other names carry the repository in their hash, so they are matched on the name alone.
  for (const name of [names.for("implementer"), names.old("owner")]) assert.equal(pick([{ name, pane_id: "w1:p2" }]).name, name);

  assert.equal(inRepo(repo, repo), true);
  assert.equal(inRepo(repo, `${repo}/sub`), true);
  assert.equal(inRepo(repo, `${repo}-worktree`), false);
  assert.equal(inRepo(repo, "/elsewhere"), false);
  assert.equal(inRepo(repo, undefined), false);
  assert.equal(inRepo(undefined, repo), false);
});

test("accessArgs grants the other folder only to the combinations known to work", () => {
  const args = (host, kind, mode, opsRoot = "/ops") => accessArgs({ host, kind, mode, opsRoot });
  for (const mode of ["producer", "reviewer"]) assert.deepEqual(args("Claude Code", "claude", mode), ["--add-dir", "/ops"]);
  assert.deepEqual(args("Codex", "codex", "reviewer"), []);
  for (const [host, kind, mode] of [["Codex", "codex", "producer"], ["Cursor", "cursor", "reviewer"], ["Grok", "grok", "producer"], ["Other", "other", "reviewer"]]) {
    assert.throws(() => args(host, kind, mode), (e) => e instanceof Stop && e.message.startsWith(`${host} as ${mode} is not supported`));
    assert.deepEqual(args(host, kind, mode, null), []); // the tasks are in the checkout: nothing to grant
  }
});

test("accessArgs gives Antigravity the other folder in both modes, and nothing when there is none", () => {
  for (const mode of ["producer", "reviewer"]) {
    assert.deepEqual(accessArgs({ host: "Antigravity", kind: "agy", mode, opsRoot: "/ops" }), ["--add-dir", "/ops"]);
    assert.deepEqual(accessArgs({ host: "Antigravity", kind: "agy", mode, opsRoot: null }), []);
  }
});

test("an argument is quoted only when a shell would split or change it", () => {
  for (const plain of ["--model", "gemini-4-neon", "/path/to/x", "a=b", "x:y,z@1.2+3%"]) assert.equal(shellQuote(plain), plain);
  const odd = ["", "a b", "it's", '"', "$HOME", "`x`", "*", "[a]", "~", "~/x", "=ls", "a;b", "a\nb", "\\", "Bash(git diff:*)", "{a,b}", "#", "!x"];
  assert.deepEqual(execFileSync("/bin/sh", ["-c", `printf '%s\\0' ${odd.map(shellQuote).join(" ")}`], { encoding: "utf8" }).split("\0").slice(0, -1), odd);
  for (const arg of odd) assert.match(shellQuote(arg), /^'/);
});

test("accessArgs lets Grok review with no extra argument, and a refusal lists every supported combination", () => {
  assert.deepEqual(accessArgs({ host: "Grok", kind: "grok", mode: "reviewer", opsRoot: "/ops" }), []);
  assert.throws(
    () => accessArgs({ host: "Grok", kind: "grok", mode: "producer", opsRoot: "/ops" }),
    (e) => e instanceof Stop && e.message.includes(" Supported: Claude Code or Antigravity as producer or reviewer, and Codex or Grok as reviewer. "),
  );
});

test("a capture is found for its handoff in any phase, and a numbered name counts for none", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "spartan-relay-test-"));
  try {
    const write = (name) => fs.writeFileSync(path.join(tmp, name), "");
    assert.equal(recordedCapture(tmp, "absent", "HX-002"), null);
    for (const name of [blockedCaptureName("HX-002", "plan", false), numberedName(lostCaptureName("HX-002", "plan", false), 2), "HX-0021-plan-review.txt"]) write(name);
    assert.equal(recordedCapture(tmp, ".", "HX-002"), null);
    write(captureName("HX-002", "plan", true));
    assert.equal(recordedCapture(tmp, ".", "HX-002"), "HX-002-plan-arbitration.txt");
    assert.equal(countsFor("HX-003-review.txt"), "HX-003");
    const blocked = blockedCaptureName("HX-002", "plan", false);
    assert.equal(numberedName(blocked, 1), blocked);
    assert.equal(numberedName(blocked, 2), "HX-002-plan-review.blocked-on-host.2.txt");
    assert.equal(countsFor(numberedName(blocked, 2)), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("changedParts names every part a read-only round changed", () => {
  const before = { "the working tree": 1, "the task file": 1, "the task's captures": 1 };
  assert.equal(changedParts(before, { ...before }), null);
  assert.equal(changedParts(before, { ...before, "the task file": 2 }), "the task file");
  assert.equal(changedParts(before, { "the working tree": 2, "the task file": 2, "the task's captures": 2 }), "the working tree, the task file and the task's captures");
});

test("abandonedRound compares numbers, not spellings, and stops on a task it cannot place", () => {
  const round = { id: "HX-999", readOnly: false, persists: false, agent: "a", pane: "p" };
  assert.equal(abandonedRound(round, { status: "active", handoff_id: "HX-1000", next_handoff_id: "HX-1001" }), null);
  assert.equal(abandonedRound(round, { status: "blocked", handoff_id: "HX-998", next_handoff_id: "none" }), null);
  for (const meta of [{ status: "active", handoff_id: "none", next_handoff_id: "none" }, { status: "active" }]) assert.match(abandonedRound(round, meta), /unclear/);
  assert.match(abandonedRound({ ...round, readOnly: true }, { status: "active" }), /must not advance/);
});

test("a stop says what a rerun meets only when something is left behind", () => {
  assert.equal(rerunNotes(), "");
  const between = stopMessage("SIGINT", { capture: "c.txt" });
  assert.match(between, /between rounds.*already captured in c\.txt/);
  assert.doesNotMatch(between, /run lock/);
  const round = { id: "HX-003", doing: "the round", name: "a", pane: "p", rel: "t.md" };
  assert.match(stopMessage("SIGINT", round), /from the task file\.$/);
  assert.match(stopMessage("SIGINT", { ...round, lock: "/l.json" }), /from the task file\. The run lock \/l\.json stays in place/);
});

test("folderFingerprint reads what links lead to, and ends on loops and broken links", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "spartan-relay-test-"));
  try {
    const dir = path.join(tmp, "captures");
    const elsewhere = path.join(tmp, "elsewhere");
    fs.mkdirSync(path.join(elsewhere, "deep"), { recursive: true });
    fs.mkdirSync(dir);
    const file = path.join(tmp, "file.txt");
    const deep = path.join(elsewhere, "deep", "a.txt");
    const later = path.join(tmp, "later.txt");
    fs.writeFileSync(file, "one");
    fs.writeFileSync(deep, "one");
    fs.symlinkSync(file, path.join(dir, "file-link"));
    fs.symlinkSync(elsewhere, path.join(dir, "folder-link"));
    fs.symlinkSync(later, path.join(dir, "broken-link"));
    fs.symlinkSync("self-link", path.join(dir, "self-link"));
    fs.symlinkSync(dir, path.join(elsewhere, "back-link"));

    let last = folderFingerprint(dir);
    assert.equal(folderFingerprint(dir), last);
    for (const [what, act] of [
      ["a linked file", () => fs.writeFileSync(file, "two")],
      ["a file in a linked folder", () => fs.writeFileSync(deep, "two")],
      ["a new file in a linked folder", () => fs.writeFileSync(path.join(elsewhere, "new"), "")],
      ["a broken link that now leads somewhere", () => fs.writeFileSync(later, "")],
    ]) {
      act();
      const now = folderFingerprint(dir);
      assert.notEqual(now, last, what);
      last = now;
    }
    assert.equal(folderFingerprint(path.join(tmp, "absent")), "");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
