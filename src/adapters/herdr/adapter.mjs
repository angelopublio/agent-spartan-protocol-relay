// herdr adapter: every call the relay makes to the terminal multiplexer lives here.
// The core asks for panes, agents, prompts and output; this file answers in herdr terms.
import { execFileSync } from "node:child_process";
import { Stop, log } from "../../core/errors.mjs";
import { stopIfSignalled } from "../../core/interrupt.mjs";
import { accessArgs, hostForKind } from "../../core/hosts.mjs";
import { inRepo, sessionMismatch } from "../../core/roots.mjs";
import { modelArgs } from "../../core/bindings.mjs";
import { captureBodyLines, capturedTheResponse } from "../../core/task.mjs";
import { SCREEN_LINES, guardNotice, guardStop, hasPendingPaste, screenGuard, startupEnded, startupNotice } from "../../core/host-screen.mjs";

export { inRepo };

export const NAME_PREFIX = "sp";

// herdr reads a screen-detected host such as Cursor from the bottom lines of its pane,
// and in a narrow pane the host's footer wraps over them, so every agent pane keeps at
// least MIN_AGENT_COLS columns.
export const MIN_AGENT_COLS = 60;
const MIN_AGENT_ROWS = 12;

// Panes the human keeps for themselves; the relay never splits them.
const RESERVED_LABELS = new Set(["cockpit", "relay"]);

// herdr gives a prompted agent a few seconds to show activity, and a cold host can take
// longer. After a stalled prompt the relay waits this long for the agent to start.
export const STALL_GRACE_MS = 120_000;

// Inside that grace period the relay re-reads the agent's input box this often, and presses
// the missing Enter at most this many times.
export const STALL_POLL_MS = 5_000;
export const MAX_PASTE_SUBMITS = 3;

// herdr can read a working agent as idle for a moment, for example while the host redraws
// its footer. A finish counts only once the state holds this long.
export const SETTLE_MS = 10_000;

// How often the relay looks at a session it has just opened, until no question has been seen
// for the settling time.
const STARTUP_POLL_MS = 1_000;

class HerdrError extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.code = code;
  }
}

function herdr(args, { raw = false } = {}) {
  try {
    const out = execFileSync("herdr", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
    if (raw) return out;
    return out.trim() ? JSON.parse(out) : {};
  } catch (e) {
    // First, before anything classifies this as a herdr failure: a child killed by the signal
    // that stopped the relay is how the relay learns it was stopped, and downstream a killed
    // child is indistinguishable from a command that merely failed.
    stopIfSignalled(e);
    if (e.code === "ENOENT") throw new Stop("herdr is not on PATH");
    const raw = String(e.stderr || e.stdout || e.message).trim();
    let parsed;
    try {
      parsed = JSON.parse(raw.split("\n").find((l) => l.startsWith("{")) || "");
    } catch {
      /* not JSON */
    }
    if (parsed?.error) throw new HerdrError(parsed.error.code, parsed.error.message);
    throw new HerdrError("herdr_failed", raw || `exit ${e.status}`);
  }
}

const park = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// Every wait the relay makes blocks in a child process rather than parking this thread, so a
// stop that arrives during one has a child to kill and is reported at once. A parked thread
// can neither die of a signal — the relay's handler makes it non-fatal — nor observe one,
// because a JavaScript handler only runs when the event loop does, so a `C-c` during the ten
// seconds the relay waits for a round to settle would do nothing at all and the operator
// would press it again to no effect. Without `sleep` on PATH the thread is parked and that
// window comes back; nothing else changes.
const sleep = (ms) => {
  try {
    execFileSync("sleep", [String(Math.max(0, ms) / 1000)], { stdio: "ignore" });
  } catch (e) {
    stopIfSignalled(e);
    if (e.code === "ENOENT") park(ms);
  }
};

function notify(title, body) {
  log(`⏸  ${title}: ${body}`);
  try {
    herdr(["notification", "show", title, "--body", body, "--sound", "request"]);
  } catch (e) {
    stopIfSignalled(e); // a notification is a courtesy; a stop is not
  }
}

function agentStatus(name) {
  return herdr(["agent", "get", name])?.result?.agent?.agent_status;
}

// Waits while the human answers an approval or question in the agent's pane.
function waitForHuman(agent) {
  notify("spartan-relay", `${agent.name} (${agent.host}, pane ${agent.pane}) is waiting for your answer`);
  herdr(["agent", "wait", agent.name, "--until", "done", "--until", "idle"]);
  log(`▶  ${agent.name} settled; continuing`);
}

function liveAgents() {
  return herdr(["agent", "list"])?.result?.agents || [];
}

// The live agents, or a failure when herdr's answer holds no list. An empty list says an agent
// is gone, so an answer that says nothing must not be read as one.
function listedAgents() {
  const agents = herdr(["agent", "list"])?.result?.agents;
  if (!Array.isArray(agents)) throw new HerdrError("herdr_failed", "herdr agent list returned no list of agents");
  return agents;
}

// Whether the agent of a round that never came back is out of the way: `gone`, `settled`, or
// the state it is in instead. It is looked up by name and by pane, and every match has to have
// finished. A finish counts only when it holds for the settling time, as it does for a round
// this run dispatched.
export function agentState({ agent, pane }, { list = listedAgents, wait = sleep } = {}) {
  const finished = (a) => a.agent_status === "idle" || a.agent_status === "done";
  const look = () => {
    const matches = list().filter((a) => a.name === agent || a.pane_id === pane);
    if (!matches.length) return "gone";
    const busy = matches.find((a) => !finished(a));
    return busy ? busy.agent_status || "unknown" : "settled";
  };
  const first = look();
  if (first !== "settled") return first;
  wait(SETTLE_MS);
  return look();
}

// The relay splits the widest pane of its own tab, preferring panes the human has not
// reserved: side by side when both halves stay wide enough, otherwise one above the other.
// Only when no pane qualifies does the agent open in a tab of its own per task.
function splitOf(panes) {
  const widest = panes.slice().sort((x, y) => y.rect.width - x.rect.width || y.rect.height - x.rect.height)[0];
  if (!widest) return null;
  if (widest.rect.width >= 2 * MIN_AGENT_COLS) return { pane: widest.pane_id, direction: "right" };
  if (widest.rect.width >= MIN_AGENT_COLS && widest.rect.height >= 2 * MIN_AGENT_ROWS) return { pane: widest.pane_id, direction: "down" };
  return null;
}

// Reserved panes are split only when no other pane in the tab is wide enough.
export function choosePaneSplit(panes, reserved = new Set()) {
  return splitOf(panes.filter((p) => !reserved.has(p.pane_id))) || splitOf(panes);
}

// The relay labels every pane it opens for an agent with the host that pane was opened for,
// so a later round reuses the pane instead of splitting another one. The host is part of the
// label because a pane keeps the environment of the host it was created with.
export function agentLabel(host) {
  return `${NAME_PREFIX}-${host.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")}`;
}

// herdr starts an agent only in a pane that is at its interactive shell prompt, where the
// shell is the only foreground process.
export function atShellPrompt(info) {
  const fg = info?.foreground_processes || [];
  return fg.length > 0 && fg.every((p) => p.pid === info.shell_pid);
}

// Where the next agent goes: the widest pane this relay already opened for the same host and
// that is free again, or else a split. Reuse keeps one pane per host in the tab instead of
// one more pane per round.
export function chooseAgentPane(panes, { reserved = new Set(), reusable = () => false } = {}) {
  const free = panes
    .filter((p) => !reserved.has(p.pane_id) && p.rect.width >= MIN_AGENT_COLS && p.rect.height >= MIN_AGENT_ROWS && reusable(p))
    .sort((x, y) => y.rect.width - x.rect.width || y.rect.height - x.rect.height)[0];
  if (free) return { reuse: free.pane_id };
  const split = choosePaneSplit(panes, reserved);
  return split ? { split } : null;
}

function agentPane(state, host, env) {
  const label = agentLabel(host);
  const listed = herdr(["pane", "list"])?.result?.panes || [];
  const byId = new Map(listed.map((p) => [p.pane_id, p]));
  const busy = new Set(liveAgents().map((a) => a.pane_id));
  const atPrompt = (id) => {
    try {
      return atShellPrompt(herdr(["pane", "process-info", "--pane", id])?.result?.process_info);
    } catch {
      return false;
    }
  };
  // A pane is free when this relay opened it for the same host, no agent runs in it any more,
  // it still sits in the repository, and its shell is back at its prompt.
  const reusable = (p) => Boolean(p) && (p.label || "").toLowerCase() === label && !busy.has(p.pane_id) && p.cwd === state.repo && atPrompt(p.pane_id);
  const opened = (pane) => {
    if (pane) {
      try {
        herdr(["pane", "rename", pane, label]);
      } catch {
        /* the label only helps the next round find this pane */
      }
    }
    return pane;
  };
  const here = process.env.HERDR_PANE_ID;
  if (here) {
    const panes = herdr(["pane", "layout", "--pane", here])?.result?.layout?.panes || [];
    const reserved = new Set(panes.map((p) => p.pane_id).filter((id) => RESERVED_LABELS.has((byId.get(id)?.label || "").toLowerCase()) || id === here));
    const choice = chooseAgentPane(panes, { reserved, reusable: (p) => reusable(byId.get(p.pane_id)) });
    if (choice?.reuse) {
      log(`   reusing pane ${choice.reuse}, left free by an earlier ${host} round`);
      return choice.reuse;
    }
    if (choice?.split) {
      const pane = opened(herdr(["pane", "split", choice.split.pane, "--direction", choice.split.direction, "--cwd", state.repo, "--no-focus", ...env])?.result?.pane?.pane_id);
      if (pane) return pane;
    }
  }
  const ws = process.env.HERDR_WORKSPACE_ID;
  const tabLabel = `${NAME_PREFIX}-${state.taskNo}`;
  const tab = (herdr(["tab", "list", ...(ws ? ["--workspace", ws] : [])])?.result?.tabs || []).find((t) => t.label === tabLabel);
  let pane;
  if (tab) {
    const inTab = listed.filter((p) => p.tab_id === tab.tab_id);
    if (!inTab.length) throw new Stop(`tab ${tabLabel} has no pane to split`);
    const free = inTab.find(reusable);
    if (free) {
      log(`   reusing pane ${free.pane_id} in tab ${tabLabel}, left free by an earlier ${host} round`);
      return free.pane_id;
    }
    pane = opened(herdr(["pane", "split", inTab[inTab.length - 1].pane_id, "--direction", "down", "--cwd", state.repo, "--no-focus", ...env])?.result?.pane?.pane_id);
  } else {
    pane = opened(herdr(["tab", "create", ...(ws ? ["--workspace", ws] : []), "--label", tabLabel, "--cwd", state.repo, "--no-focus", ...env])?.result?.root_pane?.pane_id);
  }
  if (!pane) throw new Stop(`could not open a pane for the agent in tab ${tabLabel}`);
  log(`   no free pane in this tab is ${MIN_AGENT_COLS} columns wide, so the agent opens in tab ${tabLabel}`);
  return pane;
}

function release(agent) {
  if (!agent?.owned) return;
  try {
    herdr(["pane", "close", agent.pane]);
  } catch (e) {
    stopIfSignalled(e); // otherwise: already gone
  }
}

function startAgent(state, host, mode, name, binding) {
  const h = state.hosts[host];
  const access = accessArgs({ host, kind: h.kind, mode, opsRoot: state.opsRoot }); // refuses before any pane is touched
  const stale = liveAgents().find((a) => a.name === name);
  if (stale) {
    if (mode !== "reviewer") throw new Stop(`an agent named ${name} is still live in pane ${stale.pane_id}; close it or pass --producer ${name}`);
    log(`   closing the reviewer left open by an earlier run (pane ${stale.pane_id})`);
    release({ pane: stale.pane_id, owned: true });
  }
  const pane = agentPane(state, host, Object.entries(h.env || {}).flatMap(([k, v]) => ["--env", `${k}=${v}`]));
  const agent = { name, pane, host, kind: h.kind, owned: true };
  const args = ["agent", "start", name, "--kind", h.kind, "--pane", pane, "--timeout", "60000", "--", ...h[mode], ...access, ...modelArgs(h.kind, binding)];
  let notReady = false;
  for (let attempt = 1; ; attempt++) {
    try {
      herdr(args);
      break;
    } catch (e) {
      stopIfSignalled(e); // never retried, never rewritten as a startup failure
      if (e.code === "agent_not_ready") {
        notReady = true; // e.g. a trust-folder or update prompt at startup
        break;
      }
      if (attempt < 5 && e.code !== "agent_name_taken") {
        sleep(500); // the new pane's shell may still be starting
        continue;
      }
      release(agent);
      throw new Stop(`could not start ${h.kind} as ${name}: ${e.message}`);
    }
  }
  const model = binding ? `, ${binding.model}${binding.effort === "none" ? "" : ` ${binding.effort}`}` : "";
  log(`●  started ${host}${model} as ${name} (${mode}) in pane ${pane}`);
  agent.model = binding ? `${binding.model}/${binding.effort}` : null;
  agent.modelId = binding?.model || null;
  if (state.paneGuard || notReady) awaitOpened(agent, { notReady, readsScreen: state.paneGuard });
  return agent;
}

// Waits until a session the relay has just opened asks nothing, and returns once no question
// has been seen for the settling time. A host can ask whether a folder is trusted while herdr
// reports it idle, can ask a second question after the first, and can draw either a moment
// late. The answer belongs to the human, so this types nothing, sends no key, and has no time
// limit: the round has not been sent, and nothing is lost by waiting.
//
// Until a question has been open, a reading that failed or came back blank says nothing, as it
// does everywhere else here. After that it is not taken for an answer, because a host clears
// its screen between two questions, and a session missing from herdr's list has ended.
function awaitOpened(agent, { notReady, readsScreen }) {
  const told = new Set();
  let asked = false;
  let title = null;
  let missing = 0;
  for (let clear = 0; ; sleep(STARTUP_POLL_MS)) {
    let session = null;
    let listed = true;
    try {
      session = listedAgents().find((a) => a.name === agent.name || a.pane_id === agent.pane) || null;
    } catch (e) {
      stopIfSignalled(e);
      if (asked) throw new Stop(`could not tell whether ${agent.name} is still opening in pane ${agent.pane}: ${e.message}. Nothing was sent; read that pane, then run the same command again.`, { notSent: true });
      listed = false;
    }
    const screen = readsScreen ? readScreen(agent) : null;
    const guard = screenGuard({ kind: agent.kind, screen });
    const seen = guard?.reason === "dialog" ? guard.says : null;
    const state = session?.agent_status;
    if (state === "idle" || state === "done") notReady = false;

    missing = asked && listed && !session ? missing + 1 : 0;
    if (missing >= 2) throw new Stop(startupEnded({ agent, title }), { notSent: true });

    if (seen || state === "blocked" || notReady) {
      // A question without a title is announced only when none is open yet: it is usually the
      // same one, seen by herdr and not by the reading.
      if (seen ? !told.has(seen) : !asked) notify("spartan-relay", startupNotice({ agent, title: seen }));
      if (seen) told.add(seen);
      title = seen || title;
      asked = true;
      clear = 0;
      continue;
    }
    if (asked && (!session || (readsScreen && !screen?.trim()))) continue;
    clear++;
    if ((clear - 1) * STARTUP_POLL_MS < SETTLE_MS) continue;
    if (asked) log(`▶  ${agent.name} has no question open any more; continuing`);
    return;
  }
}

// What the pane itself shows, or null when the read failed. A failed read is not evidence
// about the pane, so every caller treats null as "nothing seen" rather than as a clear pane.
function readScreen(agent, lines = SCREEN_LINES) {
  try {
    return herdr(["agent", "read", agent.name, "--source", "recent", "--lines", String(lines)], { raw: true });
  } catch (e) {
    stopIfSignalled(e);
    return null;
  }
}

// Refuses the pane when its own screen speaks against typing into it: a host's modal choice
// drawn over the input box, a status line naming a model other than the round's binding, or an
// input box that already holds unsent text. `typed` tells the same reading apart on the two
// sides of a prompt; see host-screen.mjs for what each reading means and why it is safe.
function guardPane(agent, { id, model, typed }) {
  const guard = screenGuard({ kind: agent.kind, screen: readScreen(agent), model });
  if (!guard) return;
  // The refusal is announced as well as printed: what it waits for is a human in front of the
  // pane, and the relay pane is often not the one being watched.
  notify("spartan-relay", guardNotice({ guard, agent }));
  throw new Stop(guardStop({ guard, agent, id, typed }), { notSent: !typed });
}

// Presses Enter when the agent's input box still holds the unsent prompt. The prompt itself
// is never sent again; only the Enter the host dropped is.
//
// This is also the one place where pressing Enter can do harm: a host that put a choice over
// its input box swallowed the prompt, and the Enter meant to submit it would answer the choice
// instead — picking its first option, which for Codex's usage-limit dialog switches the model
// the round runs on. So the same reading that finds the pending prompt is checked for a dialog
// first, and the run stops rather than pressing anything.
function submitPendingPaste(agent, attempt, { id, model, paneGuard }) {
  const screen = readScreen(agent);
  if (screen === null) return false;
  if (paneGuard) {
    const guard = screenGuard({ kind: agent.kind, screen, model });
    if (guard && guard.reason !== "input") {
      notify("spartan-relay", guardNotice({ guard, agent }));
      throw new Stop(guardStop({ guard, agent, id, typed: true }));
    }
  }
  if (!hasPendingPaste(screen)) return false;
  herdr(["agent", "send-keys", agent.name, "enter"]);
  log(`…  ${agent.name} still held the prompt unsent in its input box; pressed Enter (${attempt} of ${MAX_PASTE_SUBMITS})`);
  return true;
}

// Waits for a stalled prompt to start, checking the input box on every step rather than once:
// nothing happens while the dropped Enter is missing, and the box can take a moment to appear.
// `waitStep(ms)` returns true once the agent starts; `submit(attempt)` presses Enter when the
// box still holds the prompt, and returns whether it did.
export function awaitStart({ waitStep, submit, graceMs = STALL_GRACE_MS, stepMs = STALL_POLL_MS, maxSubmits = MAX_PASTE_SUBMITS }) {
  let submits = 0;
  for (let left = graceMs; left > 0; ) {
    if (submits < maxSubmits && submit(submits + 1)) submits++;
    const step = Math.min(stepMs, left);
    if (waitStep(step)) return true;
    left -= step;
  }
  return false;
}

// True once the agent starts working (or asks for approval) within the grace period.
function waitStarted(agent, round) {
  log(`…  ${agent.name} has not started yet; waiting up to ${STALL_GRACE_MS / 1000} s and watching its input box`);
  return awaitStart({
    waitStep: (ms) => {
      try {
        herdr(["agent", "wait", agent.name, "--until", "working", "--until", "blocked", "--timeout", String(ms)]);
        return true;
      } catch (e) {
        if (e.code === "timeout") return false;
        throw e;
      }
    },
    submit: (attempt) => submitPendingPaste(agent, attempt, round),
  });
}

// The stop for a prompt that was sent and never worked on. The pane is read once more, because
// a question open there explains it, and says more than any guess about the prompt.
function neverStarted(agent, text, { id, paneGuard }) {
  const guard = paneGuard ? screenGuard({ kind: agent.kind, screen: readScreen(agent) }) : null;
  if (guard?.reason === "dialog") {
    notify("spartan-relay", guardNotice({ guard, agent }));
    return new Stop(guardStop({ guard, agent, id, typed: true }));
  }
  return new Stop(`${agent.name} never started working on the prompt within ${STALL_GRACE_MS / 1000} s. Read pane ${agent.pane}: a question may be open there, or the prompt may still be unsent in its input box. Only if the pane is idle and shows neither, check that "${text.split(/\s/)[0]}" is how this host invokes Spartan`);
}

function unfinished(agent, timeoutMs) {
  return new Stop(`${agent.name} did not finish within ${timeoutMs / 60_000} min; its pane ${agent.pane} is left open`);
}

// Waits for a working agent to finish or block. Running out of time is a stop that names the
// pane, as it is for the prompt itself, not a herdr failure.
function waitFinished(agent, ms, timeoutMs) {
  try {
    return herdr(["agent", "wait", agent.name, "--timeout", String(ms)]);
  } catch (e) {
    stopIfSignalled(e);
    if (e.code === "timeout") throw unfinished(agent, timeoutMs);
    throw e;
  }
}

function settle(agent, timeoutMs, status) {
  const deadline = Date.now() + timeoutMs;
  while (status === "done" || status === "idle") {
    sleep(SETTLE_MS);
    const now = agentStatus(agent.name);
    if (now !== "working") return now;
    log(`…  ${agent.name} is working again; waiting`);
    const left = deadline - Date.now();
    if (left <= 0) throw unfinished(agent, timeoutMs);
    status = waitFinished(agent, left, timeoutMs)?.result?.agent?.agent_status ?? agentStatus(agent.name);
  }
  return status;
}

// Sends one prompt and returns once the agent is done. Stops on anything else.
//
// `round` carries what the pane is checked against: the handoff the prompt belongs to, the
// model the round is bound to (null when it has no binding), and whether the screen guard is
// on. The pane is read before the prompt is typed, before any Enter the host dropped is
// pressed, and once the round is back — the last one because a round that was typed into a
// dialog can come back looking finished, having run on another model or not at all.
//
// `settleAfterHuman` is for a caller that records the round until the agent is done: once a
// human has answered, the finish has to hold for the settling time there too, however often the
// agent blocks again. Without it the first idle reading after an answer ends the round.
//
// A Stop thrown here is marked `notSent` only where the prompt certainly never left.
function runPrompt(agent, text, timeoutMs, { id = "the round", model = null, paneGuard = true, settleAfterHuman = false } = {}) {
  const round = { id, model, paneGuard };
  for (let attempt = 0; attempt < 2; attempt++) {
    if (paneGuard) guardPane(agent, { id, model, typed: false });
    let res;
    try {
      res = herdr(["agent", "prompt", agent.name, text, "--wait", "--timeout", String(timeoutMs)]);
    } catch (e) {
      stopIfSignalled(e); // never rewritten as a prompt that failed on its own
      if (e.code === "agent_blocked" && attempt === 0) {
        waitForHuman(agent); // nothing was sent; send again once it is free
        continue;
      }
      if (e.code === "timeout") throw unfinished(agent, timeoutMs);
      if (e.code === "agent_prompt_stalled") {
        // The prompt was delivered, so never send it again. Wait for the agent to start, and
        // press Enter whenever the prompt is still sitting unsent in the input box.
        if (!waitStarted(agent, round)) throw neverStarted(agent, text, round);
        res = waitFinished(agent, timeoutMs, timeoutMs);
      } else {
        throw new Stop(`prompting ${agent.name} failed: ${e.message}`, { notSent: e.code === "agent_blocked" });
      }
    }
    let status = settle(agent, timeoutMs, res?.result?.agent?.agent_status ?? agentStatus(agent.name));
    while (settleAfterHuman && status === "blocked") {
      waitForHuman(agent);
      status = settle(agent, timeoutMs, "idle"); // the wait ended on an idle reading; it still has to hold
    }
    if (status === "blocked") waitForHuman(agent);
    else if (status !== "done" && status !== "idle") throw new Stop(`${agent.name} ended in state "${status}"; pane ${agent.pane} is left open`);
    if (paneGuard) guardPane(agent, { id, model, typed: true });
    return;
  }
}

// A host that draws on the alternate screen keeps its transcript out of the pane's scrollback,
// so herdr recovers it from the host's own history. That recovery is best-effort and can return
// the host's collapsed pane instead, holding the verdict but none of the round's response. The
// relay refuses such a read, so try once more before it does: a second read costs a second and
// has the whole response whenever the first one raced the host's redraw.
const READ_RETRY_MS = 2_000;

function readOutput(agent) {
  const read = () => herdr(["agent", "read", agent.name, "--source", "recent-unwrapped", "--lines", "4000"], { raw: true });
  const first = read();
  if (capturedTheResponse(first)) return first;
  log(`…  ${agent.name}'s output came back without the round's response; reading its pane again`);
  sleep(READ_RETRY_MS);
  const second = read();
  return captureBodyLines(second) > captureBodyLines(first) ? second : first;
}

// The names a run looks for when no --producer is given, in order: the relay's own producer
// from an earlier run, then a session adopted earlier, then each of those under the name the
// relay built before it carried a repository hash. The current names come first, so a session
// this version opened always wins; the legacy names are tried at all so a planner session
// started before the upgrade is still adopted instead of being silently replaced by a second
// producer. `owned` marks a session the relay started itself and may therefore close.
//
// A legacy name is accepted only from a session working in this repository. `herdr agent list`
// is machine-wide, and a name without the hash carries no repository — that absence is the
// defect the hash exists to fix — so an unscoped fallback would match another checkout's
// pre-upgrade session and send this run's persistence prompts into it, writing this task's
// review results into that repository's task file. A silent write into the wrong repository is
// worse than the refusal it replaces, so the session's own cwd has to be inside the repository
// the run resolved, and a session that reports no cwd is not adopted under a legacy name. The
// current names need no such check: the hash in them already carries that identity.
export function chooseProducer(list, { names, repo }) {
  for (const name of [names.for("producer"), names.for("owner")]) {
    const agent = list.find((x) => x.name === name);
    if (agent) return { agent, name, owned: isOwnProducer(name, names) };
  }
  for (const name of [names.legacy("producer"), names.legacy("owner")]) {
    const agent = list.find((x) => x.name === name && inRepo(repo, x.cwd));
    if (agent) return { agent, name, owned: isOwnProducer(name, names) };
  }
  return null;
}

// A producer name the relay builds for itself, under either spelling.
function isOwnProducer(name, names) {
  return name === names.for("producer") || name === names.legacy("producer");
}

// Finds the live producer session to continue with, in this order: --producer, the names
// `chooseProducer` knows, and, only when a review result needs a home, the single other
// agent in this workspace.
//
// When the task is kept outside the checkout, a session found by any of these ways has to work
// in the checkout and be able to reach the task, and that is checked before it is renamed.
function findProducer(state, target, { required }) {
  const list = liveAgents();
  const names = state.names;
  let a;
  let name = null;
  if (target) {
    a = list.find((x) => x.name === target || x.pane_id === target);
    if (!a) throw new Stop(`--producer ${target} is not a live agent`);
    name = a.name;
  } else {
    const chosen = chooseProducer(list, { names, repo: state.repo });
    if (chosen) {
      a = chosen.agent;
      name = chosen.name;
    }
  }
  if (!a && required) {
    const ws = process.env.HERDR_WORKSPACE_ID;
    const others = list.filter((x) => x.workspace_id === ws && x.pane_id !== process.env.HERDR_PANE_ID && !/-(reviewer|arbiter)$/.test(x.name || ""));
    if (others.length !== 1) {
      const seen = list.map((x) => `${x.name || "(unnamed)"} ${x.pane_id} ${x.agent}`).join("; ") || "none";
      throw new Stop(`the outstanding handoff is a review, so its result must go back to a live producer session; pass --producer <name|pane> (agents: ${seen})`);
    }
    a = others[0];
  }
  if (!a) return null;
  const host = hostForKind(state.hosts, a.agent);
  if (!host) throw new Stop(`producer ${a.pane_id} runs "${a.agent}", which is not in the host table`);
  if (state.opsRoot) {
    accessArgs({ host, kind: a.agent, mode: "producer", opsRoot: state.opsRoot });
    const mismatch = sessionMismatch(a, state.repo);
    if (mismatch) throw new Stop(`the producer session ${a.name || "(unnamed)"} in pane ${a.pane_id} ${mismatch}, and this run needs one whose working directory belongs to the checkout ${state.repo} itself. Start the producer there, or name another one with --producer <name|pane>`);
  }
  if (!name) {
    name = names.for("owner");
    herdr(["agent", "rename", a.pane_id, name]);
  }
  const owned = isOwnProducer(name, names);
  log(`●  continuing with ${owned ? "the relay's" : "your"} ${host} session ${name} (pane ${a.pane_id}) as the producer${owned ? "" : "; it keeps the model you started it with and will not be closed"}`);
  // `modelId` is null for a session the relay did not start: the model it runs on is the one
  // whoever started it chose, so its status line has nothing to disagree with. Its dialogs are
  // still read.
  return { name, pane: a.pane_id, host, kind: a.agent, modelId: null, owned, role: state.task.meta.current_role };
}

function requireEnvironment() {
  if (process.env.HERDR_ENV !== "1") throw new Stop("run this inside a herdr pane (HERDR_ENV=1)");
}

function describeLaunch(name, kind, args) {
  return `herdr agent start ${name} --kind ${kind} --pane <new> -- ${args.join(" ")}`;
}

// A workspace belongs to a repository when one of its `cockpit` or `relay` panes was opened
// there, or, failing that, when its label is the one asked for.
export function findWorkspace({ panes, workspaces, root, label }) {
  const inRoot = (p) => [p.cwd, p.foreground_cwd].some((c) => inRepo(root, c));
  const owned = panes.find((p) => RESERVED_LABELS.has((p.label || "").toLowerCase()) && inRoot(p));
  if (owned) return workspaces.find((w) => w.workspace_id === owned.workspace_id) || null;
  return workspaces.find((w) => w.label === label) || null;
}

// Focuses the repository's workspace, or creates it with a `cockpit` pane above a `relay`
// pane. Nothing is stored in the repository: the workspace is rebuilt from its folder.
export function openWorkspace(root, label) {
  const workspaces = herdr(["workspace", "list"])?.result?.workspaces || [];
  const panes = herdr(["pane", "list"])?.result?.panes || [];
  const found = findWorkspace({ panes, workspaces, root, label });
  if (found) {
    herdr(["workspace", "focus", found.workspace_id]);
    log(`●  workspace ${found.label} (${found.workspace_id}) already exists for ${root}; focused it`);
    return found.workspace_id;
  }
  const created = herdr(["workspace", "create", "--cwd", root, "--label", label, "--focus"])?.result || {};
  const ws = created.workspace?.workspace_id || created.root_pane?.workspace_id;
  const first = created.root_pane?.pane_id || (herdr(["pane", "list"])?.result?.panes || []).find((p) => p.workspace_id === ws)?.pane_id;
  if (!ws || !first) throw new Stop("herdr did not return the new workspace and its first pane");
  herdr(["pane", "rename", first, "cockpit"]);
  const relay = herdr(["pane", "split", first, "--direction", "down", "--ratio", "0.65", "--cwd", root, "--no-focus"])?.result?.pane?.pane_id;
  if (!relay) throw new Stop("could not open the relay pane");
  herdr(["pane", "rename", relay, "relay"]);
  log(`●  created workspace ${label} (${ws}) for ${root}: cockpit ${first}, relay ${relay}`);
  return ws;
}

export const herdrAdapter = {
  name: "herdr",
  namePrefix: NAME_PREFIX,
  requireEnvironment,
  describeLaunch,
  findProducer,
  agentState,
  startAgent,
  runPrompt,
  readOutput,
  release,
};
