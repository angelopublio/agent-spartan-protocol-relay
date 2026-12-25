// herdr adapter: every call the relay makes to the terminal multiplexer lives here.
// The core asks for panes, agents, prompts and output; this file answers in herdr terms.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NOT_STARTED, isChecked, launchRefusal, permissionRefusal, ranLate, sameAgy, shellAnswer, shellQuestion } from "../../core/agy-permissions.mjs";
import { Stop, log } from "../../core/errors.mjs";
import { stopIfSignalled } from "../../core/interrupt.mjs";
import { accessArgs, hostForKind, launchArgs, shellQuote } from "../../core/hosts.mjs";
import { inRepo, sessionMismatch } from "../../core/roots.mjs";
import { isAuthor, paneTitle, whose } from "../../core/names.mjs";
import { captureBodyLines, capturedTheResponse } from "../../core/task.mjs";
import { SCREEN_LINES, backgroundWork, guardNotice, guardStop, hasPendingPaste, hostScreen, keptOutput, modeRefusal, screenGuard, startupEnded, startupNotice, watchesBackground } from "../../core/host-screen.mjs";

export { inRepo };

export const NAME_PREFIX = "sp";

// herdr reads a screen-detected host such as Cursor from the bottom lines of its pane,
// and in a narrow pane the host's footer wraps over them, so every agent pane keeps at
// least MIN_AGENT_COLS columns.
export const MIN_AGENT_COLS = 60;
const MIN_AGENT_ROWS = 12;

// Panes the human keeps for themselves. The relay splits them only when no other pane fits, and
// never adopts, renames or closes the session in one, unless --producer names it or the relay
// opened it itself.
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

// A look that decides who a session is gets this many more tries, this far apart.
const RETRIES = 3;
const RETRY_MS = 2_000;

// The relay marks a pane it opens with two pane tokens: the host the pane was opened for, and
// the title it was given. herdr keeps both on the pane until the pane closes or herdr restarts.
const MARK_SOURCE = "spartan-relay";
const HOST_MARK = "spartan-relay-host";
const TITLE_MARK = "spartan-relay-title";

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

// Waits while the human answers an approval or question in the agent's pane: until the agent is
// done, or, with `answered`, only until it is no longer blocked.
function waitForHuman(agent, round, { answered = false } = {}) {
  notify("spartan-relay", `${agent.name} (${agent.host}, pane ${agent.pane}) is waiting for your answer`);
  const states = ["done", "idle", ...(answered ? ["working", "unknown"] : [])];
  try {
    herdr(["agent", "wait", agent.name, ...states.flatMap((state) => ["--until", state])]);
  } catch (e) {
    lostTrack(agent, e, round);
  }
  log(`▶  ${agent.name} ${answered ? "has its answer" : "settled"}; continuing`);
}

// Every pane and every live agent, from one answer, so that a title, a mark and a session are always
// judged as they were at the same moment. An empty list says an agent is gone, so an answer without
// both lists is a failure and not an empty one.
function snapshot() {
  const { panes, agents } = herdr(["api", "snapshot"])?.result?.snapshot || {};
  if (!Array.isArray(panes) || !Array.isArray(agents)) throw new HerdrError("herdr_failed", "herdr api snapshot returned no lists of panes and agents");
  return { panes, agents };
}

// A look that a decision rests on. A further try reads everything again.
function look({ read = snapshot, wait = sleep } = {}) {
  for (let tries = 0; ; tries++) {
    try {
      return read();
    } catch (e) {
      stopIfSignalled(e);
      if (e instanceof Stop || tries === RETRIES) throw e;
      wait(RETRY_MS);
    }
  }
}

// A look the run cannot go on without. Every caller takes it before it opens or types anything.
function needed() {
  try {
    return look();
  } catch (e) {
    stopIfSignalled(e);
    if (e instanceof Stop) throw e;
    throw new Stop(`herdr could not list the panes and agents: ${e.message}. Nothing was sent; run the same command again once herdr answers`);
  }
}

const paneOf = (seen, id) => seen.panes.find((p) => p.pane_id === id);

// The panes whose session the relay leaves alone: the human's `cockpit` and `relay`, and the one
// the relay itself runs in.
const isProtected = (seen, id) => id === process.env.HERDR_PANE_ID || RESERVED_LABELS.has((paneOf(seen, id)?.label || "").toLowerCase());

const sameName = (a, b) => (a || null) === (b || null);
const nameOf = (a) => a.name || "an unnamed agent";
const isSession = (s) => (a) => Boolean(s) && a.pane_id === s.pane && sameName(a.name, s.name);

// Whether a session the relay knows is still in the pane it knows it in: `live`, `gone`, or
// `unknown` when herdr gives no valid answer. herdr finds a session by its name alone, and that
// name can have moved to another pane since, the cockpit's included, so this stands right
// before everything that types into a session, renames it or closes its pane, and before a round
// counts. It says who is there, never that an action is allowed: that is judged from `seen`, the
// same look. `holder` is the session that pane holds now.
export function confirm(session, how) {
  try {
    const seen = look(how);
    const live = seen.agents.find(isSession(session));
    return { state: live ? "live" : "gone", holder: live || seen.agents.find((a) => a.pane_id === session.pane) || null, seen };
  } catch (e) {
    stopIfSignalled(e);
    if (e instanceof Stop) throw e;
    return { state: "unknown", holder: null, seen: null, why: e.message };
  }
}

// Goes on only while the session is where the relay knows it. Once a prompt was `typed`, nobody
// can tell whether the work had begun, so the round is not given to anybody else.
function requireLive(agent, { id, typed }) {
  const { state, holder, why } = confirm(agent);
  if (state === "live") return;
  const what = state === "unknown" ? `herdr could not say whether ${agent.name} is still in pane ${agent.pane} (${why})` : `${agent.name} is no longer in pane ${agent.pane}, which now holds ${holder ? nameOf(holder) : "no agent"}`;
  if (!typed) throw new Stop(`${id} was not sent: ${what}. Nothing was typed; run the same command again`, { notSent: true });
  throw new Stop(`${id}'s prompt went to ${agent.name}, and ${what}, so whether that round ran is unknown. Read that pane and the task file before you run the same command again`);
}

// A herdr call about a session that failed: usually because the session has gone.
function lostTrack(agent, e, { id, typed }) {
  stopIfSignalled(e);
  if (e instanceof Stop) throw e;
  requireLive(agent, { id, typed });
  throw new Stop(`herdr could not follow ${agent.name} in pane ${agent.pane} during ${id}: ${e.message}. ${typed ? "Read that pane and the task file before you run the same command again" : "Nothing was typed; run the same command again"}`, { notSent: !typed });
}

// Whether the agent of a round that never came back is out of the way: `gone`, `settled`, or
// the state it is in instead. It is looked up by name and by pane, and every match has to have
// finished. A finish counts only when it holds for the settling time, as it does for a round
// this run dispatched, and for a host that can work in the background only when its screen says
// both times that nothing does.
export function agentState({ agent, pane }, { list = () => snapshot().agents, wait = sleep, read = (a) => readScreen({ name: a.pane_id }) } = {}) {
  const finished = (a) => a.agent_status === "idle" || a.agent_status === "done";
  const look = () => {
    const matches = list().filter((a) => a.name === agent || a.pane_id === pane);
    if (!matches.length) return "gone";
    const busy = matches.find((a) => !finished(a));
    if (busy) return busy.agent_status || "unknown";
    const background = matches.filter((a) => watchesBackground(a.agent)).map((a) => backgroundWork(a.agent, read(a)));
    if (background.includes("busy")) return "working";
    return background.includes("unknown") ? "unknown" : "settled";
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

// The host a pane was opened for, as its mark says it. A pane is used again only for the same
// host, because it keeps the environment of the host it was created with.
export function hostMark(host) {
  return host.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

// A pane this relay opened, for `host` when one is given, that nobody has retitled since. A pane
// the human opened has no marks, and one they retitled no longer matches its own.
export function isMarked(pane, host = null) {
  const marks = pane?.tokens || {};
  return Boolean(marks[HOST_MARK]) && (!host || marks[HOST_MARK] === hostMark(host)) && Boolean(marks[TITLE_MARK]) && marks[TITLE_MARK] === pane.label;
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

// Makes a call the relay can do without: its answer, or null when it failed.
function worked(args) {
  try {
    return herdr(args);
  } catch (e) {
    stopIfSignalled(e);
    if (e instanceof Stop) throw e;
    return null;
  }
}

// Finds or opens the pane for a new session, and titles and marks it. Returns what `requireFree`
// needs to judge that pane later: its id, the title it is known by, and the session it is for.
// With `fresh` the pane is always a new one, never one an earlier session left.
function agentPane(state, { host, kind, name, title, env, fresh = false }) {
  // The title stays the one the pane had when herdr does not give it the new one. A title or marks
  // that herdr refuses leave the two different: the pane is then not used again, and nothing worse.
  const dress = (p, judged = false) => {
    if (!p?.pane_id) return null;
    const opened = { pane: p.pane_id, title: p.label || null, name, kind };
    if (!judged) requireFree(opened);
    if (worked(["pane", "rename", opened.pane, title])) opened.title = title;
    requireFree(opened);
    worked(["pane", "report-metadata", opened.pane, "--source", MARK_SOURCE, "--token", `${HOST_MARK}=${hostMark(host)}`, "--token", `${TITLE_MARK}=${title}`]);
    return opened;
  };
  const split = ({ pane, direction }) => dress(herdr(["pane", "split", pane, "--direction", direction, "--cwd", state.repo, "--no-focus", ...env])?.result?.pane);
  // Opens the pane `pick` chooses from one look. A pane is free when this relay opened it for the
  // same host, it still has the title it was given, no agent runs in it any more, it still sits in
  // the repository, and its shell is back at its prompt. That last one is a call of its own, so a
  // pane is used only when the look after it chooses the same one, and is passed over otherwise.
  const place = (pick, where = "") => {
    const busy = new Set();
    for (let ready = null; ; ) {
      const seen = needed();
      const choice = pick(seen, (p) => !fresh && isMarked(p, host) && !busy.has(p.pane_id) && !seen.agents.some((a) => a.pane_id === p.pane_id) && p.cwd === state.repo);
      if (!choice?.reuse) return choice && split(choice.split);
      if (choice.reuse === ready) {
        log(`   reusing pane ${ready}${where}, left free by an earlier ${host} round`);
        return dress(paneOf(seen, ready), true);
      }
      ready = atShellPrompt(worked(["pane", "process-info", "--pane", choice.reuse])?.result?.process_info) ? choice.reuse : null;
      if (!ready) busy.add(choice.reuse);
    }
  };

  const here = process.env.HERDR_PANE_ID;
  if (here) {
    const panes = herdr(["pane", "layout", "--pane", here])?.result?.layout?.panes || [];
    const pane = place((seen, isFree) => chooseAgentPane(panes, {
      reserved: new Set(panes.map((p) => p.pane_id).filter((id) => isProtected(seen, id))),
      reusable: (p) => isFree(paneOf(seen, p.pane_id)),
    }));
    if (pane) return pane;
  }
  const ws = process.env.HERDR_WORKSPACE_ID;
  const tabLabel = `${NAME_PREFIX}-${state.taskNo}`;
  const tab = (herdr(["tab", "list", ...(ws ? ["--workspace", ws] : [])])?.result?.tabs || []).find((t) => t.label === tabLabel);
  log(`   no free pane in this tab is ${MIN_AGENT_COLS} columns wide, so the agent opens in tab ${tabLabel}`);
  if (!tab) needed(); // no tab opens either while herdr does not answer
  const pane = tab
    ? place((seen, isFree) => {
        const inTab = seen.panes.filter((p) => p.tab_id === tab.tab_id);
        if (!inTab.length) throw new Stop(`herdr lists no pane in tab ${tabLabel}, so there is none to split`);
        const free = inTab.find(isFree);
        return free ? { reuse: free.pane_id } : { split: { pane: inTab.at(-1).pane_id, direction: "down" } };
      }, ` in tab ${tabLabel}`)
    : dress(herdr(["tab", "create", ...(ws ? ["--workspace", ws] : []), "--label", tabLabel, "--cwd", state.repo, "--no-focus", ...env])?.result?.root_pane);
  if (!pane) throw new Stop(`could not open a pane for the agent in tab ${tabLabel}`);
  return pane;
}

// Closes a pane, and says whether it is closed: it is also when it was gone already.
function closePane({ name, pane }) {
  try {
    herdr(["pane", "close", pane]);
  } catch (e) {
    stopIfSignalled(e);
    if (e.code !== "pane_not_found") {
      log(`!  pane ${pane} of ${name} is still open: herdr could not close it (${e.message})`);
      return false;
    }
  }
  return true;
}

// Closes the pane of a session the relay may close, and says whether it did. A pane that holds
// another session by now stays open, and so does one herdr says nothing about. `refuse` judges the
// pane from the same look, and gives the stop for a session that is not the relay's to close.
function release(agent, refuse = () => null) {
  if (!agent?.owned) return false;
  const { state, holder, seen, why } = confirm(agent);
  if (state === "unknown" || (state === "gone" && holder)) {
    log(`!  pane ${agent.pane} of ${agent.name} stays open: ${holder ? `it now holds ${nameOf(holder)}` : `herdr could not say what is in it (${why})`}`);
    return false;
  }
  const no = refuse(seen);
  if (no && state === "live") throw no;
  return !no && closePane(agent);
}

// Stops unless a pane opened for a session is still free for it: no agent is in it, and it has the
// title the relay knows it by. Until herdr has started the session nothing in that pane is the
// relay's, whatever name it has. `cause` is why an earlier try failed.
function requireFree({ pane, title, name, kind }, cause = "") {
  const { state, holder, seen, why } = confirm({ name, pane });
  const now = seen && paneOf(seen, pane);
  let not = null;
  if (state === "unknown") not = `herdr could not say what is in it (${why})`;
  else if (holder) not = `it now holds ${nameOf(holder)}`;
  else if (!now) not = "herdr does not list it any more";
  else if ((now.label || null) !== title) not = title ? `it is no longer titled "${title}"` : `it is now titled "${now.label}"`;
  if (not) throw new Stop(`could not start ${kind} as ${name}${cause}. Pane ${pane} was left as it is, because ${not}`);
}

// Takes the name off a session that stays open. Nothing is cleared once the session has gone:
// whoever has the name now is somebody else. Nor is it in a pane that is protected by now, unless
// --producer gave the session; `refuse` makes the stop for that.
function clearName(session, refuse) {
  const { state, seen, why } = confirm(session);
  if (state === "gone") return;
  if (state === "live" && !session.given && isProtected(seen, session.pane)) throw refuse(session.pane);
  try {
    if (state === "unknown") throw new Error(why);
    herdr(["agent", "rename", session.pane, "--clear"]);
  } catch (e) {
    stopIfSignalled(e);
    throw new Stop(`could not take the name ${session.name} from the session in pane ${session.pane}: ${e.message}. Nothing was opened; run the same command again`);
  }
  log(`   the session in pane ${session.pane} stays open and gives up the name ${session.name}, which a new session needs`);
}

// Makes the way free for a new session named `name`, or stops before anything is opened.
//
// A reviewer or an arbiter left open by an earlier run is closed when it is the relay's: it has a
// name only earlier versions gave, or its pane carries the relay's marks. One with a current name
// in any other pane may be the human's. The session of a writable round of another role is judged
// like them. That is done for all of them before one is closed, and for each again right before it
// is. The session in use as planner or implementer and those set aside are never leftovers. A
// session set aside gives up the exact name; nobody else does. In a protected pane it keeps the
// name as well, unless --producer gave that session.
function freeName(state, role, name) {
  const { names, repo, producer, aside } = state;
  const seen = needed();
  const byHand = (a) => `Close that session, or take its name off with \`herdr agent rename ${a.pane_id} --clear\`, and run the same command again`;
  const word = /^(reviewer|arbiter)-/.exec(role)?.[1];

  const holder = seen.agents.find((a) => a.name === name);
  const yours = (pane) => new Stop(`pane ${pane} is yours and holds the name ${name}, which the new ${role} session needs, so nothing was opened. Take the name off with \`herdr agent rename ${pane} --clear\` and run the same command again${isAuthor(role) ? `, or pass --producer ${pane} to use that session` : ""}`);
  const setAside = holder && aside.find((s) => !s.owned && isSession(s)(holder));
  if (holder && isSession(producer)(holder)) {
    throw new Stop(`${name}, the ${producer.role} in pane ${holder.pane_id}, has the name the new ${role} session needs, so nothing was opened. Take its name off with \`herdr agent rename ${holder.pane_id} --clear\` and run the same command again with --producer ${holder.pane_id}`);
  }
  if (holder && !setAside && isProtected(seen, holder.pane_id)) throw yours(holder.pane_id);

  const current = word ? [names.for(`${word}-plan`), names.for(`${word}-implementation`)] : isAuthor(role) ? [] : [name];
  const earlier = (a) => Boolean(word) && (a.name === names.old(word) || (a.name === names.legacy(word) && inRepo(repo, a.cwd)));
  const leftovers = seen.agents.filter((a) => (current.includes(a.name) || earlier(a)) && ![producer, ...aside].some((s) => isSession(s)(a)) && !isProtected(seen, a.pane_id));
  const notOurs = (a) => (now) => {
    if (!isProtected(now, a.pane_id) && (!current.includes(a.name) || isMarked(paneOf(now, a.pane_id)))) return null;
    return new Stop(`a live session named ${a.name} is in pane ${a.pane_id}, which the relay did not open or somebody retitled, so it may be yours and no ${word || role} was opened. ${byHand(a)}`);
  };
  for (const a of leftovers) {
    const no = notOurs(a)(seen);
    if (no) throw no;
  }

  if (setAside) clearName(setAside, yours); // which looks at its pane itself
  for (const a of leftovers) {
    if (release({ name: a.name, pane: a.pane_id, owned: true }, notOurs(a))) log(`   closed the ${word || "session"} left open by an earlier run (pane ${a.pane_id})`);
  }
  if (!holder) return;
  const still = needed().agents.find((a) => a.name === name);
  if (still) throw new Stop(`an agent named ${name} is still live in pane ${still.pane_id}, so the new ${role} session was not opened. ${byHand(still)}`);
}

// How long the shell of a new pane may take to reach its prompt, and to answer.
const SHELL_POLL_MS = 500;
const SHELL_TRIES = 40;

// Asks the shell of a new pane for its home folder, its working folder and the file it runs for
// `agy`. Null when it does not say. The pane is still free: the caller has just looked.
function askShell(pane) {
  let dir = null;
  const poll = (ready) => {
    for (let tries = 0; tries < SHELL_TRIES; tries++) {
      const found = ready();
      if (found) return found;
      sleep(SHELL_POLL_MS);
    }
    return null;
  };
  try {
    if (!poll(() => atShellPrompt(worked(["pane", "process-info", "--pane", pane])?.result?.process_info))) return null;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "spartan-relay-shell-"));
    const file = path.join(dir, "answer");
    herdr(["pane", "run", pane, shellQuestion(shellQuote(file))], { raw: true });
    return poll(() => (fs.existsSync(file) ? shellAnswer(fs.readFileSync(file, "utf8")) : null));
  } catch (e) {
    stopIfSignalled(e);
    if (e instanceof Stop) throw e;
    return null;
  } finally {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Checks the session about to be started in this pane, and stops the run when the check would not
// speak for that session or refuses it: no session is started and the empty pane is closed.
// Returns what every later permission check of a read-only session runs. A writable session has
// none: only its arguments are checked, and only here.
function checkedSession(state, opened, { h, mode, args, binding }) {
  requireFree(opened);
  const readOnly = mode === "reviewer";
  const { why, ...agy } = sameAgy(askShell(opened.pane), { h, repo: state.repo, ops: state.opsRoot, readOnly });
  const session = { ...agy, args, binding };
  const refused = why || (readOnly ? permissionRefusal(session, { opening: true }) : launchRefusal(session));
  if (!refused) return readOnly ? session : null;
  requireFree(opened);
  closePane(opened);
  const says = refused.includes(NOT_STARTED) ? refused : `no ${opened.kind} session was started as ${opened.name}: ${refused}`;
  throw new Stop(`${says}${/[.!?]$/.test(says) ? "" : "."}`);
}

// Opens a session for a role, in a pane titled for it. `mode` is the kind of access it gets.
function startAgent(state, { host, mode, role, binding }) {
  const h = state.hosts[host];
  const own = launchArgs({ hosts: state.hosts, host, mode, opsRoot: state.opsRoot, binding, repo: state.repo }); // refuses before any pane is touched
  const name = state.names.for(role);
  freeName(state, role, name);
  const title = paneTitle({ role, kind: h.kind, model: binding?.model });
  let opened;
  try {
    opened = agentPane(state, { host, kind: h.kind, name, title, env: Object.entries(h.env || {}).flatMap(([k, v]) => ["--env", `${k}=${v}`]), fresh: isChecked(h.kind) });
  } catch (e) {
    if (!(e instanceof HerdrError)) throw e;
    throw new Stop(`could not open a pane for ${name}: ${e.message}. No session was started; run the same command again once herdr answers`);
  }
  const { pane } = opened;
  const permissions = isChecked(h.kind) ? checkedSession(state, opened, { h, mode, args: own, binding }) : null;
  const args = ["agent", "start", name, "--kind", h.kind, "--pane", pane, "--timeout", "60000", "--", ...own];
  let notReady = false;
  let cause = "";
  for (let attempt = 1; ; attempt++) {
    requireFree(opened, cause); // before every try, the first one included
    try {
      herdr(args);
      break;
    } catch (e) {
      stopIfSignalled(e); // never retried, never rewritten as a startup failure
      if (e.code === "agent_not_ready") {
        notReady = true; // e.g. a trust-folder or update prompt at startup
        break;
      }
      cause = `: ${e.message}`;
      if (attempt < 5 && e.code !== "agent_name_taken") {
        sleep(500); // the new pane's shell may still be starting
        continue;
      }
      requireFree(opened, cause);
      closePane(opened);
      throw new Stop(`could not start ${h.kind} as ${name}${cause}`);
    }
  }
  const agent = { name, pane, host, kind: h.kind, role, owned: true }; // the relay's from here on, and not before
  const model = binding ? `, ${binding.model}${binding.effort === "none" ? "" : ` ${binding.effort}`}` : "";
  log(`●  started ${host}${model} as ${name} (${mode}) in pane ${pane}`);
  agent.model = binding ? `${binding.model}/${binding.effort}` : null;
  agent.modelId = binding?.model || null;
  agent.permissions = permissions; // what a check of this session runs, or null for a session that needs none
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
      session = snapshot().agents.find((a) => a.name === agent.name || a.pane_id === agent.pane) || null;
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
//
// The screen is read by the session's name, so the session is confirmed after the reading and
// before anything is made of it, also when no screen is read at all.
//
// Before a prompt, a session whose permissions are checked also has to show that it is read-only.
// That is no part of the pane guard, so it is asked with the guard off too.
function guardPane(agent, { id, model, typed, paneGuard }) {
  const asksMode = !typed && agent.permissions;
  const screen = paneGuard || asksMode ? readScreen(agent) : null;
  requireLive(agent, { id, typed });
  const guard = paneGuard ? screenGuard({ kind: agent.kind, screen, model }) : null;
  if (guard) throw refusal(agent, guard, { id, typed });
  const why = asksMode ? modeRefusal(agent.kind, screen) : null;
  if (why) throw unsent(agent, id, why);
}

const unsent = (agent, id, why) => new Stop(`${id} was not sent to ${agent.name}, whose pane ${agent.pane} is left open: ${why}`, { notSent: true });

// Why a read-only round that is back may not count, or null: its session may have been able to
// write. What the pane shows is read before the check, which takes some seconds.
function reviewRefusal(agent) {
  if (!agent.permissions) return null;
  const mode = modeRefusal(agent.kind, readScreen(agent));
  return permissionRefusal(agent.permissions) || mode;
}

function refusal(agent, guard, { id, typed }) {
  // The refusal is announced as well as printed: what it waits for is a human in front of the
  // pane, and the relay pane is often not the one being watched.
  notify("spartan-relay", guardNotice({ guard, agent }));
  return new Stop(guardStop({ guard, agent, id, typed }), { notSent: !typed });
}

// Presses Enter when the agent's input box still holds the unsent prompt. The prompt itself
// is never sent again; only the Enter the host dropped is.
//
// This is also the one place where pressing Enter can do harm: a host that put a choice over
// its input box swallowed the prompt, and the Enter meant to submit it would answer the choice
// instead — picking its first option, which for Codex's usage-limit dialog switches the model
// the round runs on. So the same reading that finds the pending prompt is checked for a dialog
// first, and the run stops rather than pressing anything.
//
// A session whose permissions are checked is checked before the Enter too, and the box is read
// again after that, because a question may have opened or the agent may have started meanwhile. No
// Enter is pressed then. If the box still holds the prompt, the footer has to name the mode.
// In a round with a clock no Enter is pressed once its time is over. What the check found then goes
// before the time in the message, because the prompt is still in the box.
function submitPendingPaste(agent, attempt, { id, model, paneGuard, text, clock }) {
  const look = () => {
    const screen = readScreen(agent);
    requireLive(agent, { id, typed: true });
    const guard = paneGuard ? screenGuard({ kind: agent.kind, screen, model }) : null;
    if (guard && guard.reason !== "input") throw refusal(agent, guard, { id, typed: true });
    return screen;
  };
  const screen = look();
  if (screen === null || !hasPendingPaste(screen, { kind: agent.kind, prompt: text })) return false;
  if (agent.permissions) {
    const mustNot = (why) => new Stop(`${id}'s prompt is still unsent in the input box of ${agent.name} (pane ${agent.pane}), and it must not be sent: ${why}. Clear that box or close that pane first`);
    const refused = permissionRefusal(agent.permissions, { limitMs: clock.left() });
    if (refused && !(clock.left() <= 0 && ranLate(refused))) throw mustNot(refused);
    if (clock.left() <= 0) throw ranOut(agent, clock, "unconfirmed");
    const now = look();
    if (!hostScreen(agent.kind).boxHolds(now, text)) return false;
    const why = modeRefusal(agent.kind, now);
    if (why) throw mustNot(why);
  }
  if (clock?.left() <= 0) throw ranOut(agent, clock, "unconfirmed");
  try {
    herdr(["agent", "send-keys", agent.name, "enter"]);
  } catch (e) {
    lostTrack(agent, e, { id, typed: true });
  }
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

// True once the agent starts working (or asks for approval) within the grace period. A round with a
// clock has no more grace than it has time.
function waitStarted(agent, round) {
  const { clock } = round;
  log(`…  ${agent.name} has not started yet; waiting up to ${STALL_GRACE_MS / 1000} s and watching its input box`);
  return awaitStart({
    waitStep: (step) => {
      const ms = clock ? Math.min(step, clock.left()) : step;
      if (ms <= 0) throw ranOut(agent, clock, "unconfirmed");
      try {
        herdr(["agent", "wait", agent.name, "--until", "working", "--until", "blocked", "--timeout", String(Math.ceil(ms))]);
        return true;
      } catch (e) {
        if (e.code === "timeout") return false;
        lostTrack(agent, e, { id: round.id, typed: true });
      }
    },
    submit: (attempt) => submitPendingPaste(agent, attempt, round),
  });
}

// The stop for a prompt that was sent and never worked on. The pane is read once more, because
// a question open there explains it, and says more than any guess about the prompt.
function neverStarted(agent, text, { id, paneGuard }) {
  const screen = paneGuard ? readScreen(agent) : null;
  requireLive(agent, { id, typed: true });
  const guard = paneGuard ? screenGuard({ kind: agent.kind, screen }) : null;
  if (guard?.reason === "dialog") {
    notify("spartan-relay", guardNotice({ guard, agent }));
    return new Stop(guardStop({ guard, agent, id, typed: true }));
  }
  return new Stop(`${agent.name} never started working on the prompt within ${STALL_GRACE_MS / 1000} s. Read pane ${agent.pane}: a question may be open there, or the prompt may still be unsent in its input box. Only if the pane is idle and shows neither, check that "${text.split(/\s/)[0]}" is how this host invokes Spartan`);
}

// The active time of one round. It stands still while a human is asked.
export function roundClock(limitMs, now = Date.now) {
  let used = 0;
  let since = now();
  return {
    limitMs,
    stop() {
      if (since !== null) used += now() - since;
      since = null;
    },
    go() {
      since ??= now();
    },
    left: () => limitMs - used - (since === null ? 0 : now() - since),
  };
}

// The stop for a round whose time is over, with what was seen last.
function ranOut(agent, { limitMs }, last) {
  const seen = { working: "it was still working", busy: "a subagent or a background task was still running", unconfirmed: "whether it had finished could not be confirmed" }[last];
  return new Stop(`${agent.name} did not finish within ${limitMs / 60_000} min: ${seen}. Its pane ${agent.pane} is left open`);
}

// Follows a round of a host that can be at its prompt while a subagent or a task goes on, until it
// has finished: herdr says so and the screen says that nothing runs in the background, at two
// readings in a row, one settling time apart. What starts and ends between the two is not seen.
// The clock is the round's one limit, whatever happens in it.
//
// The pane guard has no part in that. With it on, a question on the screen that herdr does not
// report stops the run, once it is there at two readings in a row.
function followRound(agent, { id, model, paneGuard, clock }) {
  const sent = { id, typed: true };
  const told = new Set();
  let row = { answer: null, length: 0 }; // the same answer, how many readings in a row
  for (let last = "unconfirmed"; ; ) {
    let status;
    try {
      status = agentStatus(agent.name);
    } catch (e) {
      lostTrack(agent, e, sent);
    }
    if (status === "blocked") {
      clock.stop();
      waitForHuman(agent, sent, { answered: true });
      clock.go();
      row = { answer: null, length: 0 };
      continue;
    }
    const left = clock.left();
    if (left <= 0) throw ranOut(agent, clock, status === "working" ? "working" : last);
    if (status === "working") {
      row = { answer: null, length: 0 };
      last = "unconfirmed";
      try {
        herdr(["agent", "wait", agent.name, "--timeout", String(Math.ceil(left))]);
      } catch (e) {
        stopIfSignalled(e);
        if (e.code !== "timeout") lostTrack(agent, e, sent);
      }
      continue;
    }
    if (status !== "done" && status !== "idle") {
      requireLive(agent, sent);
      throw new Stop(`${agent.name} ended in state "${status}"; pane ${agent.pane} is left open`);
    }

    const screen = readScreen(agent);
    const guard = paneGuard ? screenGuard({ kind: agent.kind, screen, model }) : null;
    const answer = guard?.reason === "dialog" ? "question" : backgroundWork(agent.kind, screen);
    row = { answer, length: row.answer === answer ? row.length + 1 : 1 };
    last = answer === "busy" ? "busy" : "unconfirmed";
    if (row.length > 1) {
      if (answer === "none") return;
      if (answer === "question") {
        requireLive(agent, sent);
        throw refusal(agent, guard, sent);
      }
    }
    // Said once. An unknown screen is announced only when it stays, because a redraw is one too.
    if (answer === "busy" && !told.has(answer)) {
      told.add(answer);
      log(`…  ${agent.name} is at its prompt, but a subagent or a background task is still running; waiting`);
    } else if (answer === "unknown" && row.length > 1 && !told.has(answer)) {
      told.add(answer);
      notify("spartan-relay", `${agent.name} (${agent.host}, pane ${agent.pane}) looks finished, but its screen does not show that nothing is running, so the relay waits. Look at that pane: a question may be open there`);
    }
    const rest = Math.min(SETTLE_MS, clock.left());
    if (rest > 0) sleep(rest);
    if (rest < SETTLE_MS) throw ranOut(agent, clock, last); // too short for another reading that counts
  }
}

function unfinished(agent, timeoutMs) {
  return new Stop(`${agent.name} did not finish within ${timeoutMs / 60_000} min; its pane ${agent.pane} is left open`);
}

// Waits for a working agent to finish or block. Running out of time is a stop that names the
// pane, as it is for the prompt itself, not a herdr failure.
function waitFinished(agent, ms, timeoutMs, round) {
  try {
    return herdr(["agent", "wait", agent.name, "--timeout", String(ms)]);
  } catch (e) {
    stopIfSignalled(e);
    if (e.code === "timeout") throw unfinished(agent, timeoutMs);
    lostTrack(agent, e, round);
  }
}

const IDLE = { result: { agent: { agent_status: "idle" } } };

// `answer` is what the call before said, when it said a state; otherwise herdr is asked.
function settle(agent, timeoutMs, answer, round) {
  const stateOf = (res) => {
    try {
      return res?.result?.agent?.agent_status ?? agentStatus(agent.name);
    } catch (e) {
      return lostTrack(agent, e, round);
    }
  };
  let status = stateOf(answer);
  const deadline = Date.now() + timeoutMs;
  while (status === "done" || status === "idle") {
    sleep(SETTLE_MS);
    const now = stateOf();
    if (now !== "working") return now;
    log(`…  ${agent.name} is working again; waiting`);
    const left = deadline - Date.now();
    if (left <= 0) throw unfinished(agent, timeoutMs);
    status = stateOf(waitFinished(agent, left, timeoutMs, round));
  }
  return status;
}

// Sends one prompt and returns once the agent is done. Stops on anything else.
//
// `round` carries what the pane is checked against: the handoff the prompt belongs to, the
// model the round is bound to (null when it has no binding), and whether the screen guard is
// on. The pane is read before the prompt is typed, before any Enter the host dropped is
// pressed, and once the round is back — the last one because a round that was typed into a
// dialog can come back looking finished, having run on another model or not at all. At each of
// those points the session is confirmed as well, whether or not the screen guard is on.
//
// `settleAfterHuman` is for a caller that records the round until the agent is done: once a
// human has answered, the finish has to hold for the settling time there too, however often the
// agent blocks again. Without it the first idle reading after an answer ends the round.
//
// A session whose permissions are checked is checked before each time its prompt is sent, after
// every wait for a human: only the reading of the pane stands between the check and the prompt.
//
// A host that can work in the background is followed by `followRound`, which gives the whole round
// one limit of active time. Every other host has a limit per wait.
//
// A Stop thrown here is marked `notSent` only where the prompt certainly never left.
function runPrompt(agent, text, timeoutMs, { id = "the round", model = null, paneGuard = true, settleAfterHuman = false } = {}) {
  const round = { id, model, paneGuard, text, clock: null };
  const sent = { id, typed: true };
  for (let attempt = 0; attempt < 2; attempt++) {
    const refused = agent.permissions ? permissionRefusal(agent.permissions) : null;
    if (refused) throw unsent(agent, id, refused);
    guardPane(agent, { ...round, typed: false });
    if (watchesBackground(agent.kind)) round.clock = roundClock(timeoutMs);
    let res;
    try {
      res = herdr(["agent", "prompt", agent.name, text, "--wait", "--timeout", String(timeoutMs)]);
    } catch (e) {
      stopIfSignalled(e); // never rewritten as a prompt that failed on its own
      if (e.code === "agent_blocked" && attempt === 0) {
        waitForHuman(agent, { id, typed: false }); // nothing was sent; send again once it is free
        continue;
      }
      if (e.code === "timeout") {
        if (!round.clock) throw unfinished(agent, timeoutMs);
      } else if (e.code === "agent_prompt_stalled") {
        // The prompt was delivered, so never send it again. Wait for the agent to start, and
        // press Enter whenever the prompt is still sitting unsent in the input box.
        if (!waitStarted(agent, round)) throw neverStarted(agent, text, round);
        if (!round.clock) res = waitFinished(agent, timeoutMs, timeoutMs, sent);
      } else {
        throw new Stop(`prompting ${agent.name} failed: ${e.message}`, { notSent: e.code === "agent_blocked" });
      }
    }
    if (round.clock) {
      followRound(agent, round);
      guardPane(agent, { ...round, typed: true });
      return;
    }
    let status = settle(agent, timeoutMs, res, sent);
    while (settleAfterHuman && status === "blocked") {
      waitForHuman(agent, sent);
      status = settle(agent, timeoutMs, IDLE, sent); // the wait ended on an idle reading; it still has to hold
    }
    if (status === "blocked") waitForHuman(agent, sent);
    else if (status !== "done" && status !== "idle") {
      requireLive(agent, sent);
      throw new Stop(`${agent.name} ended in state "${status}"; pane ${agent.pane} is left open`);
    }
    guardPane(agent, { ...round, typed: true });
    return;
  }
}

// A host that draws on the alternate screen keeps its transcript out of the pane's scrollback,
// so herdr recovers it from the host's own history. That recovery is best-effort and can return
// the host's collapsed pane instead, holding the verdict but none of the round's response. The
// relay refuses such a read, so try once more before it does: a second read costs a second and
// has the whole response whenever the first one raced the host's redraw.
const READ_RETRY_MS = 2_000;

// The session is confirmed after the last read, because its name can move while it is being read:
// only then is what came back the round's own.
function readOutput(agent, { id }) {
  const read = () => {
    try {
      return keptOutput(agent.kind, herdr(["agent", "read", agent.name, "--source", "recent-unwrapped", "--lines", "4000"], { raw: true }));
    } catch (e) {
      return lostTrack(agent, e, { id, typed: true });
    }
  };
  let output = read();
  if (!capturedTheResponse(output)) {
    log(`…  ${agent.name}'s output came back without the round's response; reading its pane again`);
    sleep(READ_RETRY_MS);
    const second = read();
    if (captureBodyLines(second) > captureBodyLines(output)) output = second;
  }
  requireLive(agent, { id, typed: true });
  return output;
}

// The live session a role's round continues in when --producer names none, found by name only:
// the role's own name first, then the names earlier versions gave, `producer` before `owner`,
// and last those two without the repository hash. It passes over protected panes and the
// sessions this run has set aside.
//
// A name without the hash is accepted only from a session working in this repository. `herdr
// agent list` is machine-wide, and such a name carries no repository — that absence is the
// defect the hash exists to fix — so an unscoped fallback would match another checkout's
// session and send this run's prompts into it, writing this task's review results into that
// repository's task file. A silent write into the wrong repository is worse than the refusal it
// replaces, so the session's own cwd has to be inside the repository the run resolved, and a
// session that reports no cwd is not adopted under such a name. The other names need no such
// check: the hash in them already carries that identity.
//
// `word` is the earlier version's word in the name, or null for a current name.
export function chooseProducer(list, { names, repo, role, aside = [], isProtected = () => false }) {
  const from = (name, word, scoped = () => true) => () => {
    const agent = list.find((a) => a.name === name && scoped(a) && !aside.some((s) => isSession(s)(a)) && !isProtected(a.pane_id));
    return agent ? { agent, name, word } : null;
  };
  const here = (a) => inRepo(repo, a.cwd);
  const ways = [
    from(names.for(role), null),
    from(names.old("producer"), "producer"),
    from(names.old("owner"), "owner"),
    from(names.legacy("producer"), "producer", here),
    from(names.legacy("owner"), "owner", here),
  ];
  for (const way of ways) {
    const found = way();
    if (found) return found;
  }
  return null;
}

// Finds the live session a planner's or implementer's round continues in: the one `target`, the
// value of --producer, names, or the one `chooseProducer` finds. Null means there is none.
//
// Only the relay's own session is ever closed. A name does not say whose a session is: the
// human starts one under the name `agent-name` prints, and a pane keeps its marks after the
// relay's agent has left it. So the relay's own is one this run started, or one that already
// had an earlier version's `producer` name when the run began (`atStart`).
//
// The role is the one the round needs for --producer, and the name's own for a current name. An
// earlier version's name does not say it: a review takes any such session as its author, and a
// writable round goes by the role the task file says is current.
//
// When the task is kept outside the checkout, a session found by any of these ways has to work
// in the checkout and be able to reach the task, and that is checked before it is renamed.
function findProducer(state, { role, action, target = null, atStart = false }) {
  const seen = needed();
  let found;
  if (target) {
    const agent = seen.agents.find((a) => a.name === target || a.pane_id === target);
    if (!agent) throw new Stop(`--producer ${target} is not a live agent`);
    if (state.names.isAux(agent.name)) throw new Stop(`--producer ${target} names ${agent.name}, which did a round of another role and is never the ${role}. Name another session, or run the same command again without --producer`);
    found = { agent, name: agent.name, word: null };
  } else {
    found = chooseProducer(seen.agents, { names: state.names, repo: state.repo, role, aside: state.aside, isProtected: (id) => isProtected(seen, id) });
    if (!found) return null;
  }
  const { agent: a, word } = found;
  let { name } = found;
  const host = hostForKind(state.hosts, a.agent);
  if (!host) throw new Stop(`the session ${nameOf(a)} in pane ${a.pane_id} runs "${a.agent}", which is not in the host table`);
  if (state.opsRoot) {
    accessArgs({ host, kind: a.agent, mode: "producer", opsRoot: state.opsRoot });
    const mismatch = sessionMismatch(a, state.repo);
    if (mismatch) throw new Stop(`the producer session ${a.name || "(unnamed)"} in pane ${a.pane_id} ${mismatch}, and this run needs one whose working directory belongs to the checkout ${state.repo} itself. Start the ${role} there, or name another one with --producer <name|pane>`);
  }
  if (!name) {
    name = state.names.for(role);
    nameSession(a, name);
  }
  const owned = atStart && word === "producer";
  const yours = Boolean(target) || word === "owner";
  const current = state.task.meta.current_role;
  const session = { name, pane: a.pane_id, host, kind: a.agent, modelId: null, owned, given: Boolean(target), found: !owned && !yours };
  // `modelId` is null for a session the relay did not start: the model it runs on is the one
  // whoever started it chose, so its status line has nothing to disagree with. Its dialogs are
  // still read.
  session.role = word && !action.readOnly && current !== action.role ? current : role;
  log(`●  continuing with ${whose(session)} ${host} session ${name} (pane ${a.pane_id}) as the ${session.role}${owned ? "" : "; it keeps the model it was started with and will not be closed"}`);
  return session;
}

// Names the unnamed session --producer gave, unless another one took its pane or has the name.
function nameSession(a, name) {
  const refuse = (why) => new Stop(`the session --producer names in pane ${a.pane_id} has no name and needs ${name}, but ${why}. Nothing was opened or renamed`);
  const { state, holder, seen, why } = confirm({ name: null, pane: a.pane_id });
  if (state === "unknown") throw refuse(`herdr could not say what is in that pane (${why}); run the same command again`);
  if (state === "gone" || holder.agent !== a.agent) throw refuse(`that pane now holds ${holder ? nameOf(holder) : "no agent"}`);
  const taken = seen.agents.find((x) => x.name === name);
  if (taken) throw refuse(`the session in pane ${taken.pane_id} has that name. Close one of the two, or pass --producer ${taken.pane_id}`);
  try {
    herdr(["agent", "rename", a.pane_id, name]);
  } catch (e) {
    stopIfSignalled(e);
    throw refuse(`herdr refused it: ${e.message}`);
  }
}

function requireEnvironment() {
  if (process.env.HERDR_ENV !== "1") throw new Stop("run this inside a herdr pane (HERDR_ENV=1)");
}

function describeLaunch(name, kind, args) {
  return `herdr agent start ${name} --kind ${kind} --pane <new> -- ${args.map(shellQuote).join(" ")}`;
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
  confirm,
  findProducer,
  agentState,
  startAgent,
  runPrompt,
  readOutput,
  reviewRefusal,
  release,
};
