// Antigravity CLI: how its screens are read, when one of its rounds is finished, and the one time
// limit such a round has. The clock of these worlds moves on with every sleep, so nothing waits.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { agentState, roundClock } from "../src/adapters/herdr/adapter.mjs";
import { backgroundWork, hasPendingPaste, hostScreen, inputBoxBusy, keptOutput, screenGuard, watchesBackground } from "../src/core/host-screen.mjs";
import * as S from "./agy-screens.mjs";
import {
  HX3_DONE, REVIEW, WRITABLE, assertStop, becomes, failure, leaveLock, lockText, notified, producerOf, q, raw, relay, roundOf, runScenarios, scenario, session, status,
} from "./herdr-stand-in.mjs";
import { ORDINARY, QUESTIONS } from "./questions.mjs";

const guard = (screen) => screenGuard({ kind: "agy", screen });
const wrap = (text, columns) => text.split("\n").flatMap((l) => (/^─+$/.test(l) ? [l] : l.match(new RegExp(`.{1,${columns}}`, "g")) || [""])).join("\n");
const TRUST = "Do you trust the contents of this project?";

test("every question of agy is found, wrapped or not, and quoted without what is above it", () => {
  for (const [name, screen] of Object.entries(S.QUESTIONS)) {
    for (const shown of [screen, wrap(screen, 40), wrap(screen, 24), `${S.IDLE}${screen}`]) {
      assert.deepEqual(guard(shown), { reason: "dialog", says: name === "TRUST" ? TRUST : "a question to answer in the pane" }, `${name}:\n${shown}`);
      assert.equal(backgroundWork("agy", shown), "unknown");
      assert.equal(hasPendingPaste(shown, { kind: "agy", prompt: "x" }), false);
    }
  }
  // A numbered choice with other keys below it is still one, and nothing of it is quoted.
  assert.equal(guard("Something about /path/to/code?\n> 1. Yes\n  2. No\n").says, "a question to answer in the pane");
});

test("a question quoted above an idle box is not taken for one", () => {
  const all = { ...S.QUESTIONS, ...QUESTIONS };
  for (const [name, question] of Object.entries(all)) {
    for (const quoted of [question, question.replace(/^/gm, "  > "), question.trimEnd()]) {
      for (const above of [quoted, wrap(quoted, 40), wrap(quoted, 24)]) {
        for (const over of [{}, { left: "esc to cancel" }, { listed: ["sleep 30 running"], width: 57 }]) {
          assert.equal(guard(S.box("", { above, ...over })), null, `${name}:\n${above}`);
        }
      }
    }
  }
  for (const screen of [S.IDLE, S.HINTED, S.NOTICE, S.EDITS, S.WIDE, S.WORKING, S.OTHER_WAITS, ...Object.values(S.BUSY)]) assert.equal(guard(screen), null, screen);
  // The questions of agy on another host's ordinary screen say nothing there either.
  for (const [kind, ordinary] of Object.entries(ORDINARY)) assert.equal(screenGuard({ kind, screen: ordinary() }), null);
});

test("text in the box is unsent text unless it is a hint that was seen", () => {
  for (const screen of [S.IDLE, S.HINTED, S.NOTICE, S.EDITS_HINTED, S.WIDE]) assert.equal(guard(screen), null);
  for (const hint of [S.CUT.plan, S.CUT.edits, "Accept-edits mode: file edits auto-ap..."]) assert.equal(guard(S.box(hint, { width: 57 })), null, hint);
  for (const text of [`${S.HINT} and more`, `${S.CUT.plan} x`, "Plan...", "Plan mode: something else...", "Fix this mode: re..."]) assert.equal(guard(S.box(text)).reason, "input", text);
  for (const content of ["Another hint", "[Pasted text #1 +40 lines]", "x"]) assert.equal(guard(S.box(content)).reason, "input", content);
});

test("text in a live box is not taken for a question, whatever it says", () => {
  const list = "Should I proceed?\n  1. Option A\n  2. Option B";
  for (const screen of [S.held(list), S.box("x", { left: "", above: list }), S.box("x", { left: "", right: "accept-edits · Gemini Neon · high", above: list })]) assert.equal(guard(screen).reason, "input", screen);
  // With a footer that is not known, or one more line below, it stays a question.
  for (const screen of [S.held(list).replace("plan · ", "something · "), `${S.held(list)}more\n`]) assert.equal(guard(screen).reason, "dialog", screen);
});

test("the Enter is due only when an identified box holds the whole prompt", () => {
  const prompt = `/spartan Open \`spartan/tasks/0042-x.md\` (handoff ${REVIEW}).\n\nAct as reviewer. ${"A long line that a pane wraps. ".repeat(6)}\n\nThe end.`;
  const due = (screen) => hasPendingPaste(screen, { kind: "agy", prompt });
  for (const width of [58, 40, 138]) assert.equal(due(S.held(prompt, width)), true);
  for (const [what, screen] of Object.entries({
    collapsed: S.box("[Pasted text #1 +6 lines]", { left: "" }),
    "with something in the background": S.held(prompt).replace(/ {9}(?=plan)/, "1 subagent"),
    "collapsed by its length": S.box("[Pasted text #1 1200 chars]"),
    "the first part": S.held(prompt.slice(0, -9)),
    "the last part": S.held(prompt.slice(20)),
    "text before it": S.held(`x ${prompt}`),
    "text after it": S.held(`${prompt} x`),
    "another text": S.held("Something else"),
    "an unknown hint": S.box("Ask anything"),
    empty: S.IDLE,
    "no footer": S.held(prompt).split("\n").slice(0, -2).join("\n"),
    "an unknown footer": S.held(prompt).replace("plan · ", "something · "),
    "no upper rule": S.held(prompt).replace(/─+\n/, ""),
    "no line that starts the box": S.held(prompt).replace("\n> ", "\n  "),
    "only in the transcript": S.box("", { above: prompt }),
    nothing: "",
    unreadable: null,
  })) assert.equal(due(screen), false, what);
  assert.equal(hasPendingPaste(S.IDLE, { kind: "agy" }), false);
  // Another host is read as before, whatever prompt is given.
  assert.equal(hasPendingPaste("[Pasted text #1 +6 lines]", { kind: "cursor", prompt }), true);
  assert.equal(inputBoxBusy(S.held(prompt)), false);
});

test("the footer says whether anything runs in the background, and every other screen is unknown", () => {
  for (const screen of [S.IDLE, S.HINTED, S.NOTICE, S.EDITS, S.EDITS_HINTED, S.WIDE, S.OTHER_WAITS, S.OTHER_WAITS_NARROW, S.box("", { right: "" }), S.box("", { right: "auto · Some Model" })]) assert.equal(backgroundWork("agy", screen), "none", screen);
  for (const screen of [...Object.values(S.BUSY), S.box("", { right: `plan · Gemini Neon · high · 1 subagent · 3 tasks` })]) assert.equal(backgroundWork("agy", screen), "busy", screen);
  for (const screen of ["", null, undefined, "text", S.STRANGE, S.WORKING, S.IDLE.split("\n").slice(0, -2).join("\n"), S.IDLE.replace(/─+\n/, ""), `${S.IDLE}more\n`, S.box("", { left: "" }), S.box("", { right: "something" }), S.box("", { left: "esc to cancel", listed: ["sleep 30 running"] })]) {
    assert.equal(backgroundWork("agy", screen), "unknown", String(screen));
  }
  for (const kind of ["claude", "codex", "cursor", "grok", "other"]) {
    assert.equal(watchesBackground(kind), false);
    assert.equal(backgroundWork(kind, ""), "none");
    assert.equal(hostScreen(kind).holdsPrompt, undefined);
  }
});

test("the header that names the account is left out of what is kept, and nothing of the response is", () => {
  const response = S.held("/spartan Open it.").replace("● Done.\n\n", "") + "● The response\n\n  SPARTAN-VERDICT: APPROVED\n\n" + S.IDLE;
  assert.equal(keptOutput("agy", S.HEADER + response), response);
  for (const again of [S.HEADER + response + S.HEADER, response + S.HEADER, S.HEADER, response + S.NARROW_HEADER + S.IDLE, S.NARROW_HEADER]) assert.doesNotMatch(keptOutput("agy", again), /someone/);
  assert.equal(keptOutput("agy", response + S.NARROW_HEADER + S.IDLE), `${response}\n\n${S.IDLE}`);
  const mentions = `${response}  Seen with Antigravity CLI 1.6.4 on macOS\n  and one line more\n`;
  assert.equal(keptOutput("agy", mentions), mentions);
  assert.equal(keptOutput("claude", S.HEADER + response), S.HEADER + response);
  assert.equal(keptOutput("agy", null), "");
});

test("an agent left behind is settled only when its screen says so twice", () => {
  const ask = (agent_status, screens, kind = "agy") => {
    let read = 0;
    let waits = 0;
    const state = agentState({ agent: "a", pane: "p" }, { list: () => [{ name: "a", pane_id: "p", agent: kind, agent_status }], wait: () => waits++, read: () => screens[read++] ?? null });
    return [state, read, waits];
  };
  assert.deepEqual(ask("idle", [S.IDLE, S.IDLE]), ["settled", 2, 1]);
  assert.deepEqual(ask("done", [S.SUBAGENT]), ["working", 1, 0]);
  assert.deepEqual(ask("done", [S.IDLE, S.TASK]), ["working", 2, 1]);
  for (const screen of ["", null, S.STRANGE]) {
    assert.equal(ask("idle", [screen])[0], "unknown");
    assert.equal(ask("idle", [S.IDLE, screen])[0], "unknown");
  }
  assert.deepEqual(ask("working", []), ["working", 0, 0]);
  assert.deepEqual(ask("idle", [], "claude"), ["settled", 0, 1]);
});

test("a round's clock counts active time only", () => {
  let now = 0;
  const clock = roundClock(100, () => now);
  now = 30;
  assert.equal(clock.left(), 70);
  clock.stop();
  now = 5000;
  assert.equal(clock.left(), 70);
  clock.stop();
  clock.go();
  now = 5010;
  clock.go();
  assert.equal(clock.left(), 60);
  now = 6000;
  assert.ok(clock.left() < 0);
});

const AGY = { ...WRITABLE, host: "Antigravity" };
// End to end: an agy implementer that is live, so a round is one prompt.
const lines = (res, start) => res.calls.split("\n").filter((l) => l.startsWith(start));
const producing = (w, over = {}) => ({ agents: [session(w, { agent: "agy", name: producerOf(w) })], gets: [status("idle")], prompts: [becomes(w, HX3_DONE)], ...over });
// The prompt such a round is sent, as it reaches the host.
const promptOf = (w) => `/spartan Open \`spartan/tasks/0042-x.md\` (handoff HX-003).\n\nAct as implementer. Do the round.\n\nPaths under \`spartan/\` and \`.spartan-relay/\` are relative to the operational root: \`${w.ops}\`.`;
const screenReads = (res) => lines(res, "agent read ").length;
const GUARDS = [[[], "with the pane guard"], [["--no-pane-guard"], "without it"]];
const WAITS = failure("timeout", "timed out");
// Each reading of a finished agent sleeps ten seconds, except the last one.
const slept = (w) => fs.readFileSync(path.join(w.fake, "clock"), "utf8").split("\n").filter((l) => l === "10").length;

for (const [args, which] of GUARDS) {
  const guarded = !args.length;
  // The pane is read once before the prompt and once at the very end when the guard is on.
  const series = (...readings) => [...(guarded ? [S.IDLE] : []), ...readings, S.IDLE];

  scenario(`a round ends only after two readings in a row that name nothing in the background, ${which}`, async (make) => {
    for (const [what, readings, sleeps, says] of [
      ["nothing", [S.IDLE, S.IDLE], 1, null],
      ["a subagent", [S.SUBAGENT, S.SUBAGENT, S.IDLE, S.IDLE], 3, /a subagent or a background task is still running; waiting/],
      ["a task", [S.TASK, S.IDLE, S.IDLE], 2, /a subagent or a background task is still running; waiting/],
      ["one that comes back", [S.IDLE, S.TASK, S.IDLE, S.IDLE], 3, /still running; waiting/],
      ["an unknown footer", [S.STRANGE, S.STRANGE, S.STRANGE, S.IDLE, S.IDLE], 4, /looks finished, but its screen does not show that nothing is running/],
      ["an empty screen", ["", "", S.IDLE, S.IDLE], 3, /looks finished/],
      ["a screen that cannot be read", [null, null, S.IDLE, S.IDLE], 3, /looks finished/],
      ["a redraw", [S.IDLE, "", S.IDLE, S.IDLE], 3, null],
    ]) {
      const w = make({ agy: true, task: AGY });
      const res = await relay(w, producing(w, { args, screen: series(...readings) }));
      assert.equal(res.status, 0, `${what}: ${res.out}`);
      assert.equal(slept(w), sleeps, what);
      assert.equal(screenReads(res), readings.length + (guarded ? 2 : 0), what);
      if (says) assert.equal(res.out.match(new RegExp(says, "g")).length, 1, res.out);
      else assert.doesNotMatch(res.out, /still running|looks finished/);
      assert.equal(notified(res).length, /looks/.test(says) ? 1 : 0, what);
    }
  });

  for (const [external, locked] of [[true, "with a lock"], [false, "without one"]]) {
    scenario(`the same holds after a human's answer, ${locked}, ${which}`, async (make) => {
      const w = make({ agy: true, external, task: AGY });
      const res = await relay(w, producing(w, {
        args,
        prompts: [raw(`${becomes(w, HX3_DONE)}; ${status("blocked")}`)],
        gets: [status("blocked"), status("idle")],
        screen: series(S.TASK, S.IDLE, S.IDLE),
      }));
      assert.equal(res.status, 0, res.out);
      assert.match(lines(res, "agent wait ")[0], /--until done --until idle --until working --until unknown$/);
      assert.match(res.out, /has its answer; continuing/);
      assert.equal(slept(w), 2);
      assert.equal(lockText(w), null);
    });
  }

  scenario(`the same holds for a prompt that started late, ${which}`, async (make) => {
    const w = make({ agy: true, task: AGY });
    const res = await relay(w, producing(w, {
      args,
      prompts: [raw(`${becomes(w, HX3_DONE)}; ${failure("agent_prompt_stalled", "no activity")}`)],
      waits: [WAITS, "printf '{}\\n'"],
      gets: [status("working"), status("idle")],
      screen: [...(guarded ? [S.IDLE] : []), "", "", S.SUBAGENT, S.IDLE, S.IDLE, S.IDLE],
    }));
    assert.equal(res.status, 0, res.out);
    assert.match(res.out, /has not started yet/);
    assert.equal(slept(w), 2);
    assert.deepEqual(lines(res, "agent send-keys "), []);
  });

  scenario(`one limit covers the whole round, and not the time a question is open, ${which}`, async (make) => {
    const run = async (over) => {
      const w = make({ agy: true, task: AGY });
      return [w, await relay(w, producing(w, { screen: S.IDLE, ...over, args: [...args, "--producer-timeout-min", "10"] }))];
    };
    // At its prompt while something goes on, for good.
    for (const [screen, says] of [[S.SUBAGENT, /a subagent or a background task was still running/], [S.STRANGE, /whether it had finished could not be confirmed/]]) {
      const [w, res] = await run({ screen: [...(guarded ? [S.IDLE] : []), screen] });
      assertStop(res, /did not finish within 10 min: /);
      assert.match(res.out, says);
      assert.match(res.out, /Its pane w1:p2 is left open/);
      assert.ok(slept(w) >= 58 && slept(w) <= 60, String(slept(w)));
      assert.equal(roundOf(w).id, "HX-003"); // the round may be out, so the lock stays
    }
    // Three questions, each open for hours, and work of four minutes between them.
    const open = ["pass 7200; printf '{}\\n'", "pass 240; printf '{}\\n'"];
    const asks = [status("blocked"), status("working")];
    const [, enough] = await run({ gets: [...asks, ...asks, status("idle")], waits: [...open, ...open] });
    assert.equal(enough.status, 0, enough.out);
    const [, over] = await run({ gets: [...asks, ...asks, ...asks, status("idle")], waits: [...open, ...open, ...open] });
    assertStop(over, /did not finish within 10 min: /);
    // What the prompt itself took counts as well, and the wait after it gets what is left.
    const [, late] = await run({ prompts: [raw(`pass 540; ${status("working")}`)], gets: [status("working")], waits: [`pass 61; ${WAITS}`] });
    assertStop(late, /did not finish within 10 min: it was still working/);
    const left = Number(lines(late, "agent wait ")[0].match(/--timeout (\d+)/)[1]);
    assert.ok(left > 0 && left <= 60_000, String(left));
    // A prompt whose time ran out gets no second limit.
    const [, gone] = await run({ prompts: [raw(`pass 600; ${WAITS}`)], gets: [status("working")] });
    assertStop(gone, /did not finish within 10 min: it was still working/);
    // Neither does one that started late.
    const [, stalled] = await run({ prompts: [raw(`pass 590; ${failure("agent_prompt_stalled", "no activity")}`)], waits: [`pass 5; ${WAITS}`] });
    assertStop(stalled, /did not finish within 10 min: whether/);
    assert.equal(lines(stalled, "agent wait ").length, 2);
    // And an Enter that was dropped is not pressed any more.
    for (const [seconds, keys] of [[600, 0], [590, 1]]) {
      const w = make({ agy: true, task: AGY });
      const held = S.held(promptOf(w), 98).replace("plan · ", "accept-edits · ");
      const res = await relay(w, producing(w, {
        args: [...args, "--producer-timeout-min", "10"],
        prompts: [raw(`pass ${seconds}; ${failure("agent_prompt_stalled", "no activity")}`)],
        waits: [`pass 10; ${WAITS}`],
        screen: [...(guarded ? [S.IDLE] : []), held],
      }));
      assertStop(res, /did not finish within 10 min: whether/);
      assert.equal(lines(res, "agent send-keys ").length, keys, String(seconds));
    }
  });
}

scenario("a question that herdr does not report stops the round only with the pane guard on", async (make) => {
  const run = async (args) => {
    const w = make({ agy: true, task: AGY });
    return relay(w, producing(w, { args, screen: [...(args.length ? [] : [S.IDLE]), S.COMMAND, S.COMMAND, S.IDLE] }));
  };
  const on = await run([]);
  assertStop(on, /that pane now has a choice open: "a question to answer in the pane"/);
  assert.doesNotMatch(on.out, /git add/);
  const off = await run(["--no-pane-guard"]);
  assert.equal(off.status, 0, off.out);
  assert.equal(notified(off).length, 1);
  // One that is answered before the next reading stops nothing.
  const w = make({ agy: true, task: AGY });
  assert.equal((await relay(w, producing(w, { screen: [S.IDLE, S.COMMAND, S.IDLE] }))).status, 0);
});

scenario("a lock is not taken over while its agy agent works in the background or its screen is unknown", async (make) => {
  for (const [screen, says] of [[S.SUBAGENT, /that agent is working/], [S.STRANGE, /that agent is unknown/], ["", /that agent is unknown/], [S.IDLE, null]]) {
    const w = make({ agy: true, task: AGY });
    const left = leaveLock(w, { id: REVIEW, agent: producerOf(w) }); // a round the task file records as done
    const res = await relay(w, producing(w, { agents: [session(w, { agent: "agy", name: producerOf(w) })], screens: { "w1:p2": screen }, screen: S.IDLE }));
    if (says) {
      assertStop(res, says);
      assert.equal(lockText(w), left);
      assert.deepEqual(lines(res, "agent prompt "), []);
    } else {
      assert.equal(res.status, 0, res.out);
      assert.match(res.out, /took over the lock/);
    }
  }
});

scenario("another host's round ends as it did, whatever its screen says of tasks", async (make) => {
  const w = make({ agy: true, task: WRITABLE });
  const res = await relay(w, { agents: [session(w)], screen: S.SUBAGENT, prompts: [becomes(w, HX3_DONE)] });
  assert.equal(res.status, 0, res.out);
  assert.equal(slept(w), 1);
  assert.doesNotMatch(res.out, /still running/);
});

scenario("the trust question of a new agy session is waited for", async (make) => {
  const w = make({ agy: true, task: AGY });
  const res = await relay(w, { agents: [], screen: [S.TRUST, S.TRUST, S.IDLE], prompts: [becomes(w, HX3_DONE)] });
  assert.equal(res.status, 0, res.out);
  assert.match(notified(res)[0], /asks "Do you trust the contents of this project\?" while it opens/);
  assert.equal(lines(res, "agent prompt ").length, 1);
});

runScenarios("Antigravity: when a round is finished, and its one time limit");
