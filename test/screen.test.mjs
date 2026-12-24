// What the relay reads off an agent's pane before it types into it, and the one case that
// made this necessary: Codex's usage-limit dialog. A prompt typed into that choice goes
// nowhere and its Enter picks the first option, so a round is either lost or run on a model
// the bindings did not choose.
//
// The detection is pure, so most of it is tested as text. The last case runs the real binary
// against a stand-in for the herdr CLI, to show that a pane with the dialog open stops the run
// before `agent prompt` is ever called.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  MAX_QUOTE,
  guardNotice,
  guardStop,
  hasPendingPaste,
  hostScreen,
  inputBoxBusy,
  numberedChoice,
  redact,
  sameModel,
  screenGuard,
} from "../src/core/host-screen.mjs";
import { parseArgs } from "../src/cli.mjs";
import { ADDED, ADDED_TYPED, DIRECTORY, FOLDER, ORDINARY, QUESTIONS } from "./questions.mjs";

const BIN = fileURLToPath(new URL("../bin/spartan-relay.mjs", import.meta.url));

// The shape the dialog takes on a Codex pane: a question over the input box, numbered options,
// the first of which switches the model.
const CODEX_DIALOG = `• Ran git status
  nothing to commit, working tree clean

  model: gpt-6.1-terra

  Approaching usage limits — switch to gpt-6.1-terra-mini?

❯ 1. Yes, switch to gpt-6.1-terra-mini
  2. No, keep using gpt-6.1-terra
  3. No, keep using gpt-6.1-terra and don't ask again
`;

// The same pane with nothing open: a transcript and a composer.
const CODEX_IDLE = `• Ran npm test
  47 passing

  model: gpt-6.1-terra

› Describe a task
  ⏎ send   ⌃J newline   ⌃T transcript
`;

// What a host draws on a pane nobody has prompted yet. It has numbered lines at the bottom,
// which is why corroboration is required before a numbered list counts as a live choice.
const CLAUDE_BANNER = `✻ Welcome to Claude Code

  Tips for getting started:
  1. Run /init to create a CLAUDE.md file
  2. Use Claude to help with file analysis
  3. Be as specific as you would with another engineer
`;

const box = (inner) => ` ${"▄".repeat(40)}\n${inner}\n ${"▀".repeat(40)}\n  Grok 4.6 High Fast   Run Everything`;

test("a numbered choice is told from a numbered list by the glyph, the hint or the question", () => {
  const found = numberedChoice(CODEX_DIALOG);
  assert.equal(found.title, "Approaching usage limits — switch to gpt-6.1-terra-mini?");
  assert.equal(found.options.length, 3);

  // The caret alone is enough, with no question above the options.
  assert.ok(numberedChoice("  Pick one\n\n❯ 1. Keep going\n  2. Stop here"));
  // So is the host's own hint for answering.
  assert.ok(numberedChoice("  Pick one\n\n  1. Keep going\n  2. Stop here\n  press enter to select"));
  // An option's text may wrap without ending the run.
  assert.ok(numberedChoice("  Switch model?\n\n  1. Yes, switch to another model for\n     the rest of this period\n  2. No, keep this one"));

  // A start-up banner's tips are numbered from 1 at the bottom of a fresh pane and are not a
  // choice: no caret, no hint, and a title that is not a question.
  assert.equal(numberedChoice(CLAUDE_BANNER), null);
  // Neither is a single option, a run that does not start at 1, or an ordinary transcript.
  assert.equal(numberedChoice("  Do it?\n\n❯ 1. Only one option"), null);
  assert.equal(numberedChoice("  Do it?\n\n❯ 2. Second\n  3. Third"), null);
  assert.equal(numberedChoice(CODEX_IDLE), null);
  assert.equal(numberedChoice(""), null);
  // A numbered list high up the screen is transcript, not something drawn over the input box.
  assert.equal(numberedChoice(`  Which one?\n❯ 1. a\n  2. b\n${"  log line\n".repeat(20)}`), null);

  // The pane shapes a run meets between rounds, which must not be read as a choice: an
  // agent's own numbered list under a line that is not a question, and a footer whose only
  // question mark is the host's shortcut hint.
  assert.equal(numberedChoice("  I see three options:\n\n  1. Rewrite it\n  2. Patch the caller\n  3. Leave it\n\n  I recommend the second.\n› Describe a task"), null);
  assert.equal(numberedChoice("● Done.\n\n  1. first thing\n  2. second thing\n\n ? for shortcuts"), null);
  // A host's approval prompt is a choice, wherever in the pane it is drawn.
  assert.ok(numberedChoice("  Allow Codex to run npm test?\n\n❯ 1. Yes, run it\n  2. No, and tell Codex what to do"));
});

test("Codex's usage-limit dialog is caught by its wording as well as its shape", () => {
  const codex = hostScreen("codex");
  // Even redrawn without recognisable options, the question is found.
  assert.ok(codex.dialog("  Approaching your 5h limit — switch to another model?"));
  assert.ok(codex.dialog("  Switch to gpt-6.1-terra-mini?"));
  assert.ok(codex.dialog(CODEX_DIALOG));
  assert.equal(codex.dialog(CODEX_IDLE), null);
  // The wording is matched as a line a host drew, not as words an agent wrote mid-sentence.
  assert.equal(codex.dialog("  We are approaching the limits of this approach, so I stopped."), null);
  assert.equal(codex.dialog("  Should I switch to the new API?"), null);
  // Every kind in the host table has a reader, and an unknown kind falls back to the generic
  // one rather than to no reading at all.
  for (const kind of ["codex", "claude", "cursor", "something-new"]) {
    assert.equal(typeof hostScreen(kind).dialog, "function");
    assert.equal(typeof hostScreen(kind).model, "function");
    assert.equal(typeof hostScreen(kind).pendingPrompt, "function");
  }
});

test("a model is read only from a host's own labelled status line, and the last one drawn wins", () => {
  const codex = hostScreen("codex");
  assert.equal(codex.model(CODEX_IDLE), "gpt-6.1-terra");
  assert.equal(codex.model(`model: gpt-6.1-terra\n\n  Switched model to gpt-6.1-terra-mini`), "gpt-6.1-terra-mini");
  // A handoff's recommendation and the relay's own prompts put the word on the screen too;
  // neither is the running session.
  assert.equal(codex.model("- Model: gpt-6.1-terra\n- Effort: medium"), null);
  assert.equal(codex.model("name the reviewing host, model, effort and vendor it reported"), null);
  // A host with no shape worth betting a stop on reports nothing.
  assert.equal(hostScreen("claude").model(CODEX_IDLE), null);
});

test("a model named on screen is the bound one only when the variant at the end of it agrees", () => {
  assert.equal(sameModel("gpt-6.1-terra", "gpt-6.1-terra"), true);
  assert.equal(sameModel("claude-opus-5", "opus 5"), true); // a prefix the host does not draw
  assert.equal(sameModel("cursor-grok-4.6-high-fast", "Grok 4.6 High Fast"), true);
  assert.equal(sameModel("claude-opus-5", "claude-opus-5-20260101"), true); // a dated identifier
  // The case this guard exists for, in both directions: a variant is not the model it is a
  // variant of, however much of the name the two share.
  assert.equal(sameModel("gpt-6.1-terra", "gpt-6.1-terra-mini"), false);
  assert.equal(sameModel("gpt-6.1-terra-mini", "gpt-6.1-terra"), false);
  assert.equal(sameModel("gpt-6.1-terra", "claude-opus-5"), false);
  // Nothing known on either side is never a mismatch.
  assert.equal(sameModel(null, "gpt-6.1-terra"), true);
  assert.equal(sameModel("gpt-6.1-terra", null), true);
});

test("an input box holding unsent text is read from the box, not from the transcript", () => {
  assert.equal(inputBoxBusy(box("  → [Pasted text #3 +6 lines]")), true);
  assert.equal(inputBoxBusy(box("  Open `spartan/tasks/0001-x.md` (handoff HX-009).\n\n  Return only the next handoff.")), true);
  assert.equal(inputBoxBusy(box("  → Add a follow-up                ctrl+c to stop")), false);
  assert.equal(inputBoxBusy(box("  → Plan, search, build anything")), false);
  assert.equal(inputBoxBusy(box("")), false);
  assert.equal(inputBoxBusy("no input box here"), false);
  // A prompt the host already accepted is drawn into the transcript under the same collapsed
  // placeholder. The strict reading ignores it, so a finished round is not reported as one
  // that never started; the lenient reading, which only decides whether to press a dropped
  // Enter, still counts it.
  const accepted = `  [Pasted text #3 +6 lines]\n\n• Worked on it\n${box("  → Add a follow-up")}`;
  assert.equal(inputBoxBusy(accepted), false);
  assert.equal(hasPendingPaste(accepted), true);
  assert.equal(hasPendingPaste(box("  → Add a follow-up")), false);
});

test("a host's question about trusting a folder is found, and quoted without the folder", () => {
  const says = (kind, screen) => screenGuard({ kind, screen })?.says;
  assert.equal(says("claude", FOLDER), "Trust this folder?");
  assert.equal(says("claude", ADDED), "Adding a new directory:");
  assert.equal(says("claude", ADDED_TYPED), "Adding a new directory:");
  assert.equal(says("grok", DIRECTORY), "Do you trust the contents of this directory?");

  // The caret and the order of the options do not matter, nor where a pane wraps the footer.
  assert.equal(says("claude", FOLDER.replace("❯ No", "  No").replace("  Yes", "❯ Yes")), "Trust this folder?");
  assert.equal(says("claude", FOLDER.replace(" ❯ No, exit\n   Yes, I trust this folder", "   Yes, I trust this folder\n ❯ No, exit")), "Trust this folder?");
  assert.equal(says("claude", FOLDER.replace("· esc to cancel", "·\n esc to\n cancel")), "Trust this folder?");
  // The second question under what is left of the first.
  assert.equal(says("claude", FOLDER + ADDED), "Adding a new directory:");
  // Grok without its version line, and with the question wrapped.
  assert.equal(says("grok", DIRECTORY.replace(/ *Grok Build.*\n/, "").replace("contents of", "contents\n   of")), "Do you trust the contents of this directory?");
  // A heading nobody has seen yet is still a question, and nothing of it is quoted.
  assert.equal(says("claude", FOLDER.replace("Trust this folder?", "Something new for /path/to/code?")), "a question to answer with Yes or No");
});

test("a screen that is not such a question is not taken for one", () => {
  // Every part has to be there.
  for (const screen of [
    FOLDER.replace("❯", " "), // no option is selected
    FOLDER.replace("  Yes, I", "❯ Yes, I"), // both are
    FOLDER.replace("Yes, I trust this folder", "No, never"),
    FOLDER.replace(" enter to confirm · esc to cancel\n", ""),
    FOLDER.replace(" enter to confirm", " Something else\n enter to confirm"),
  ]) assert.equal(screenGuard({ kind: "claude", screen }), null, screen);
  assert.equal(screenGuard({ kind: "grok", screen: DIRECTORY.replace("Do you trust", "Do you like") }), null);
  assert.equal(screenGuard({ kind: "grok", screen: DIRECTORY.replace("No, quit                     n", "No, quit") }), null);

  // An ordinary screen, alone and with each question quoted above its input box: as it was
  // drawn, indented, and in a pane narrow enough to wrap it.
  const wrap = (text, columns) => text.split("\n").flatMap((l) => l.match(new RegExp(`.{1,${columns}}`, "g")) || [""]).join("\n");
  for (const [kind, ordinary] of Object.entries(ORDINARY)) {
    assert.equal(screenGuard({ kind, screen: ordinary() }), null, kind);
    for (const [name, question] of Object.entries(QUESTIONS)) {
      for (const quoted of [question, question.replace(/^/gm, "  > "), question.trimEnd()]) {
        for (const screen of [ordinary(quoted), wrap(ordinary(quoted), 40), wrap(ordinary(quoted), 24)]) {
          assert.equal(hostScreen(kind).dialog(screen), null, `${kind} quoting ${name}:\n${screen}`);
        }
      }
    }
  }
});

test("nothing quoted from a screen carries an account identifier", () => {
  assert.equal(redact("limit reached for someone@example.com"), "limit reached for <redacted>");
  assert.equal(redact("plan for org-9f8e7d6c5b4a3210"), "plan for <redacted>");
  assert.equal(redact("signed in as @someone-here"), "signed in as <redacted>");
  assert.equal(redact("key 0123456789abcdef0123"), "key <redacted>");
  assert.equal(redact("  Approaching   usage\n  limits  "), "Approaching usage limits");
  assert.ok(redact("x".repeat(400)).length <= MAX_QUOTE);

  // The same holds through the guard: what a stop quotes is the redacted line.
  const guard = screenGuard({ kind: "codex", screen: "  Approaching usage limits for someone@example.com — switch to gpt-6.1-terra-mini?" });
  assert.equal(guard.reason, "dialog");
  assert.doesNotMatch(guard.says, /example\.com/);
});

test("the guard refuses a dialog, a model that is not the bound one, and a full input box", () => {
  const agent = { name: "sp-ab12cd-0007-producer", pane: "w1:p7", host: "Codex", kind: "codex" };

  const dialog = screenGuard({ kind: "codex", screen: CODEX_DIALOG, model: "gpt-6.1-terra" });
  assert.equal(dialog.reason, "dialog");
  // Before the prompt: nothing was typed, and the human is told where to answer.
  const before = guardStop({ guard: dialog, agent, id: "HX-004" });
  assert.match(before, /^HX-004 was not sent: Codex session sp-ab12cd-0007-producer \(pane w1:p7\) has a choice open/);
  assert.match(before, /switch to gpt-6\.1-terra-mini\?/);
  assert.match(before, /Answer it in pane w1:p7, then run the same command again to resume\./);
  assert.match(before, /--no-pane-guard/); // a misread screen must never wedge the loop
  // After it: the round may have gone into the dialog, so the question is whether it ran.
  const after = guardStop({ guard: dialog, agent, id: "HX-004", typed: true });
  assert.match(after, /whether the round ran — and on which model — is unknown/);

  // The notification a human reads away from the relay pane names the pane and what was seen,
  // and carries nothing the stop line does not.
  assert.equal(
    guardNotice({ guard: dialog, agent }),
    'sp-ab12cd-0007-producer (Codex, pane w1:p7) has a choice open and was not prompted: "Approaching usage limits — switch to gpt-6.1-terra-mini?"',
  );
  assert.doesNotMatch(guardNotice({ guard: screenGuard({ kind: "codex", screen: "  Approaching limits for someone@example.com?" }), agent }), /example\.com/);

  // A session that switched model is refused against the round's binding, not against itself.
  const switched = screenGuard({ kind: "codex", screen: CODEX_IDLE.replace("gpt-6.1-terra", "gpt-6.1-other"), model: "gpt-6.1-terra" });
  assert.equal(switched.reason, "model");
  assert.match(guardStop({ guard: switched, agent, id: "HX-004" }), /names model "gpt-6\.1-other" on its status line, but this round is bound to "gpt-6\.1-terra"/);
  assert.match(guardStop({ guard: switched, agent, id: "HX-004", typed: true }), /may have run on a model this repository did not choose/);
  assert.match(guardNotice({ guard: switched, agent }), /names model "gpt-6\.1-other", not the bound "gpt-6\.1-terra"/);

  // An input box with something in it already.
  const full = screenGuard({ kind: "cursor", screen: box("  → [Pasted text #3 +6 lines]") });
  assert.equal(full.reason, "input");
  assert.match(guardStop({ guard: full, agent, id: "HX-004" }), /already holds unsent text/);
  assert.match(guardStop({ guard: full, agent, id: "HX-004", typed: true }), /still sitting unsent in the input box .*so the round never started/);
  assert.match(guardNotice({ guard: full, agent }), /already holds unsent text in its input box and was not prompted/);

  // And what must not stop a run: a clear pane, an unbound round on a pane naming a model, a
  // host whose model line is not read, a fresh pane's banner, and a read that failed.
  assert.equal(screenGuard({ kind: "codex", screen: CODEX_IDLE, model: "gpt-6.1-terra" }), null);
  assert.equal(screenGuard({ kind: "codex", screen: CODEX_IDLE, model: null }), null);
  assert.equal(screenGuard({ kind: "claude", screen: CODEX_IDLE, model: "claude-opus-5" }), null);
  assert.equal(screenGuard({ kind: "claude", screen: CLAUDE_BANNER, model: "claude-opus-5" }), null);
  assert.equal(screenGuard({ kind: "codex", screen: null, model: "gpt-6.1-terra" }), null);
});

test("--no-pane-guard turns the reading off and is on by default", () => {
  assert.equal(parseArgs(["spartan/tasks/0007-x.md"]).paneGuard, true);
  assert.equal(parseArgs(["spartan/tasks/0007-x.md", "--no-pane-guard"]).paneGuard, false);
});

// End to end: the host has the dialog open, so the relay must stop without typing the round.
const TASK = `---
status: active
task_type: implementation
next_role: implementer
next_handoff_id: HX-003
handoff_id: HX-002
current_role: implementer
---

# Task

## Next Handoff

\`\`\`text
Recommended execution (human decides):
- Host: Codex
- Role: implementer
- Handoff: HX-003
- Permission: writable
\`\`\`

\`\`\`text
Open \`spartan/tasks/0003-x.md\` (handoff HX-003).

Act as implementer. Apply the plan.
\`\`\`
`;

const AGENTS = `# Repository

## Agent hosts

| Binding | Host | Client context | Model | Effort |
| --- | --- | --- | --- | --- |
| implementer | Codex | personal | gpt-6.1-terra | medium |

## Next section
`;

// A repository the relay accepts, with one writable round outstanding on Codex.
function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spartan-relay-screen-"));
  execFileSync("git", ["-C", dir, "init"], { stdio: "ignore" });
  const repo = execFileSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  fs.writeFileSync(path.join(repo, ".gitignore"), ".spartan-relay/\n");
  fs.writeFileSync(path.join(repo, "AGENTS.md"), AGENTS);
  fs.mkdirSync(path.join(repo, "spartan", "tasks"), { recursive: true });
  const task = path.join(repo, "spartan", "tasks", "0003-x.md");
  fs.writeFileSync(task, TASK);
  return { dir, repo, task };
}

// A stand-in for the herdr CLI with one live Codex producer, whose pane shows `screen`. A
// prompt it accepts answers `blocked`, the state herdr reports for an agent waiting on the
// human: the relay then waits for that agent rather than for the ten seconds it gives a
// finished round to hold, which keeps these cases fast while still running the guard the
// relay applies once a round is back.
function fakeHerdr(dir, { producer, repo, screen }) {
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin, { recursive: true });
  const log = path.join(dir, "herdr-calls.log");
  fs.writeFileSync(
    path.join(bin, "herdr"),
    `#!/bin/sh
echo "$@" >> ${JSON.stringify(log)}
case "$1 $2" in
  "api snapshot")
    printf '{"result":{"snapshot":{"panes":[],"agents":[{"name":"%s","pane_id":"w1:p7","agent":"codex","cwd":"%s","workspace_id":"w1"}]}}}\\n' ${JSON.stringify(producer)} ${JSON.stringify(repo)}
    ;;
  "agent read") cat ${JSON.stringify(path.join(dir, "screen.txt"))} ;;
  "agent get") printf '{"result":{"agent":{"agent_status":"done"}}}\\n' ;;
  "agent prompt") printf '{"result":{"agent":{"agent_status":"blocked"}}}\\n' ;;
  *) printf '{}\\n' ;;
esac
`,
    { mode: 0o755 },
  );
  fs.writeFileSync(path.join(dir, "screen.txt"), screen);
  return { bin, log };
}

function relay(fx, args, screen) {
  const producer = execFileSync(process.execPath, [BIN, "agent-name", "0003", "implementer"], { cwd: fx.repo, encoding: "utf8" }).trim();
  const fake = fakeHerdr(fx.dir, { producer, repo: fx.repo, screen });
  const res = spawnSync(process.execPath, [BIN, fx.task, ...args], {
    cwd: fx.repo,
    encoding: "utf8",
    env: { ...process.env, PATH: `${fake.bin}:${process.env.PATH}`, HERDR_ENV: "1", HERDR_PANE_ID: undefined, XDG_CONFIG_HOME: fx.dir },
  });
  return { ...res, calls: fs.readFileSync(fake.log, "utf8"), producer };
}

test("a round is not typed into a pane whose host has a dialog open", () => {
  const fx = fixture();
  try {
    const stopped = relay(fx, [], CODEX_DIALOG);
    assert.equal(stopped.status, 2, `${stopped.stdout}${stopped.stderr}`);
    assert.match(stopped.stdout, /✋ HX-003 was not sent/);
    assert.match(stopped.stdout, /has a choice open over its input box/);
    assert.match(stopped.stdout, /switch to gpt-6\.1-terra-mini\?/);
    // The whole point: the prompt never went out, and no key was sent to the pane either.
    assert.doesNotMatch(stopped.calls, /^agent prompt/m);
    assert.doesNotMatch(stopped.calls, /send-keys/);
    // The task file is the relay's record and a refusal writes nothing.
    assert.equal(fs.readFileSync(fx.task, "utf8"), TASK);

    // With the guard off, the same pane is typed into: the escape hatch for a misread screen.
    const forced = relay(fx, ["--no-pane-guard"], CODEX_DIALOG);
    assert.match(forced.calls, /^agent prompt/m);
    assert.match(forced.stdout, /✋ .*still the outstanding handoff/); // the round did not advance the task

    // A pane with nothing open is prompted, and the relay then reports on the task file.
    const clear = relay(fx, [], CODEX_IDLE);
    assert.match(clear.calls, /^agent prompt/m);
    assert.match(clear.stdout, /✋ .*still the outstanding handoff/);
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("a round is not typed into a pane whose host switched model away from the binding", () => {
  const fx = fixture();
  try {
    const stopped = relay(fx, [], CODEX_IDLE.replace("gpt-6.1-terra", "gpt-6.1-terra-mini"));
    assert.equal(stopped.status, 2, `${stopped.stdout}${stopped.stderr}`);
    assert.match(stopped.stdout, /✋ HX-003 was not sent/);
    assert.match(stopped.stdout, /names model "gpt-6\.1-terra-mini" on its status line, but this round is bound to "gpt-6\.1-terra"/);
    assert.doesNotMatch(stopped.calls, /^agent prompt/m);
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
});
