import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Stop, log } from "./errors.mjs";
import { rerunNotes, stopIfSignalled, stopSignalOf } from "./interrupt.mjs";
import { launchArgs, loadHosts, resolveHost, withToken, CONFIG_NAME } from "./hosts.mjs";
import { readBindings, bindingFor } from "./bindings.mjs";
import { readTask, nextAction, lastVerdict, captureBodyLines, capturedTheResponse } from "./task.mjs";
import { readHistory, reviewCycle, recordedCapture, countsFor, captureName, lostCaptureName, blockedCaptureName, numberedName, idValue } from "./history.mjs";
import { agentNames, authorRole, isAuthor, sessionRole, taskNumber, whose } from "./names.mjs";
import { insideCode, resolveRoots } from "./roots.mjs";
import { describeLimit, reviewLimit } from "./tasks-section.mjs";
import { busyAgentStop, clearByHand, createLock, describeLock, lockPath, readLock, refuseLiveLock, takeOverLock } from "./lock.mjs";

// Tripwire: a read-only reviewer must leave the working tree untouched.
function treeFingerprint(repo) {
  const git = (args) => execFileSync("git", ["-C", repo, ...args], { maxBuffer: 256 * 1024 * 1024 });
  const h = crypto.createHash("sha256");
  h.update(git(["status", "--porcelain=v1", "-z", "--untracked-files=all"]));
  h.update(git(["diff", "--binary"]));
  h.update(git(["diff", "--binary", "--cached"]));
  for (const f of git(["ls-files", "-z", "--others", "--exclude-standard"]).toString().split("\0").filter(Boolean)) {
    const st = fs.statSync(path.join(repo, f), { throwIfNoEntry: false });
    h.update(`${f}\0${st?.size}\0${st?.mtimeMs}\0`);
  }
  return h.digest("hex");
}

function headCommit(repo) {
  try {
    return execFileSync("git", ["-C", repo, "rev-parse", "--verify", "--quiet", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch (e) {
    stopIfSignalled(e);
    if (e.status === 1) return "none"; // a branch with no commit yet
    throw e;
  }
}

// The content of one file, or its absence, which is as much a state as any content.
function fileFingerprint(file) {
  try {
    return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
    return "missing";
  }
}

// The names and content of everything a folder leads to. A symbolic link counts as its target
// path and as what is there now, file or folder, because the content behind an unchanged link
// can change. Each folder is read once, which also ends a link that leads back to itself.
export function folderFingerprint(dir) {
  const lines = [];
  const seen = new Set();
  const walk = (folder, rel) => {
    const real = fs.realpathSync.native(folder);
    if (seen.has(real)) return;
    seen.add(real);
    for (const name of fs.readdirSync(folder).sort()) {
      const file = path.join(folder, name);
      const at = path.join(rel, name);
      if (fs.lstatSync(file).isSymbolicLink()) lines.push(`${at}\0link ${fs.readlinkSync(file)}`);
      let target;
      try {
        target = fs.statSync(file);
      } catch (e) {
        lines.push(`${at}\0unreachable ${e.code}`); // a link that leads nowhere
        continue;
      }
      if (target.isDirectory()) walk(file, at);
      else lines.push(`${at}\0${target.isFile() ? fileFingerprint(file) : "not a regular file"}`);
    }
  };
  if (fs.existsSync(dir)) walk(dir, "");
  return lines.join("\0");
}

// What a read-only round must leave as it found it, by the name a stop gives it. The task file
// and the captures are listed on their own because both are usually git-ignored, or kept in
// another repository, and a commit that changes no file leaves the working tree as it was.
function readOnlyState({ repo, taskPath, captures }) {
  return {
    "the working tree": treeFingerprint(repo),
    "the commit HEAD points to": headCommit(repo),
    "the task file": fileFingerprint(taskPath),
    "the task's captures": folderFingerprint(captures),
  };
}

export function changedParts(before, after) {
  const parts = Object.keys(before).filter((name) => before[name] !== after[name]);
  return parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : parts[0] || null;
}

function isIgnored(repo, dir) {
  try {
    execFileSync("git", ["-C", repo, "check-ignore", "-q", `${dir}/x`]);
    return true;
  } catch (e) {
    stopIfSignalled(e); // a git killed by the stop is not an answer about .gitignore
    return false;
  }
}

export const CAPTURES = `.${CONFIG_NAME}`;

// Review captures never enter the tree a reviewer is checked against, so where they lie inside
// the checkout they have to be git-ignored. An operational root elsewhere may version its own.
// They are also the relay's durable convergence record; see history.mjs.
export function captureDir(roots) {
  const inTree = insideCode(roots, CAPTURES);
  if (inTree && !isIgnored(roots.codeReal, inTree)) throw new Stop(`add ${CAPTURES}/ to .gitignore first; review captures must not enter the tree the reviewer is checked against`);
  return CAPTURES;
}

// What the relay prints when a read-only round returns BLOCKED. The capture was written
// under a name the budget ignores, and the producer was asked to persist the verdict, which
// is what stops the phase for the human. The cycle is not spent.
export function blockedStop({ id, reviewKind, capture }) {
  return `${id} returned BLOCKED, which stops the ${reviewKind} phase for you and is not a review of the work. It was not counted against the phase; the round is in ${capture}. Clear the blocker, then continue the task: the ${reviewKind} phase still has the budget this round found.`;
}

export function persistPrompt({ rel, action, verdict, capture, authorization, next, arbiter }) {
  return [
    `Open \`${rel}\` (handoff ${action.id}).`,
    "",
    `A technically read-only ${action.role} round consumed ${action.id} and returned ${verdict}. Its full terminal output is in \`${capture}\`; that file is the returned result. Authorization: ${authorization}.`,
    `Persist it as the next writable round: transcribe the verdict unchanged and the findings faithful in substance, name the ${arbiter ? "arbitrating" : "reviewing"} host, model, effort and vendor it reported, mark the entry adopted, set handoff_id to ${action.id}, and advance the envelope once.` + next,
    "",
    "Return only the next handoff, or a completion notice if no work remains.",
  ].join("\n");
}

// What the producer does after a review or arbitration, under Spartan's review-persistence
// and convergence rules. After the last allowed review without APPROVED, an arbiter bound
// for the phase takes the next round.
export function afterReview({ verdict, arbiter, reviewKind, cycle, maxCycles, arbiterBound }) {
  const toArbiter = !arbiter && verdict === "CHANGES_REQUESTED" && cycle >= maxCycles && arbiterBound;
  const correct = verdict === "CHANGES_REQUESTED" && (arbiter || (reviewKind === "implementation" && !toArbiter));
  const authorization = correct ? "persist and correct" : "persist only";
  let next;
  if (toArbiter) {
    next = ` This was review ${cycle} of ${maxCycles} for the ${reviewKind} phase and it did not approve. Do not correct. Under Spartan's convergence and arbitration rules, issue the next envelope for \`arbiter\` with \`Permission: read-only\`, using the shipped arbiter prompt; the repository binds arbiter.${reviewKind}.`;
  } else if (arbiter && correct) {
    next = " Then apply the arbiter's one required change, run the relevant checks, and advance the phase without another review of it: hand off to the next phase's role, or complete the task. If the change cannot be applied or a check fails, set the task blocked with human-operator next.";
  } else if (arbiter) {
    next = verdict === "APPROVED" ? " Record the arbiter's notes with the adopted verdict and advance the phase as after a reviewer's APPROVED." : "";
  } else {
    next = correct ? " Then apply the named findings to product files and run the relevant checks before issuing the next review handoff." : "";
  }
  return { toArbiter: Boolean(toArbiter), authorization, next };
}

// What happens to the producer's pane when a run ends. A completed task leaves nothing to
// read, so the relay closes the pane it opened for it; any other end keeps the pane open for
// the human, and a session the relay did not start is never closed.
export function releasePolicy({ completed, producer }) {
  if (!producer) return { close: false, reason: null };
  if (!producer.owned) return { close: false, reason: `${whose(producer)} ${producer.host} session ${producer.name} stays open in pane ${producer.pane}` };
  if (!completed) return { close: false, reason: `${producer.role || "producer"} ${producer.name} stays open in pane ${producer.pane}` };
  return { close: true, reason: `the task is complete, so ${producer.role || "producer"} ${producer.name}'s pane ${producer.pane} is closed` };
}

// The line that tells an agent where the task is when it is not in the agent's own checkout.
// Task files and prompts keep the same relative paths in both cases.
export function opsRootLine(ops) {
  return `Paths under \`spartan/\` and \`.spartan-relay/\` are relative to the operational root: \`${ops}\`.`;
}

// Ends a stop's message with what the next run meets.
function addNotes(stop, left) {
  const notes = rerunNotes(left);
  if (notes) stop.message += `${/[.!?]$/.test(stop.message) ? "" : "."}${notes}`;
}

// Why a read-only round must not start when its handoff already has a verdict on disk.
export function recordedStop(id, capture) {
  return `${id} already has a captured verdict in ${capture}, and a recorded verdict is never overwritten, so the round was not started. Either have the producer record that verdict in the task file, or rename the capture to run the round again.`;
}

// What an abandoned round means for the next run, once its agent is gone or settled: null when
// the run may take the lock over, or the reason it must stop for the human. A handoff is
// outstanding while the task file still proposes it, whatever its status says: a round that
// blocked the task and left its handoff in place may have stopped half way.
export function abandonedRound(round, meta) {
  const outstanding = meta.next_handoff_id === round.id;
  const where = `agent ${round.agent}, pane ${round.pane}`;
  if (round.readOnly) {
    if (outstanding) return null;
    return `${round.id} was a read-only round (${where}), but the task file moved past it, and a read-only round must not advance a task. Read that pane and the task file, and decide`;
  }
  if (outstanding) {
    const what = round.persists ? `was being recorded in the task file by ${where}` : `was sent to ${where}`;
    return `${round.id} ${what} by a run that ended before the round was back, and it is still the outstanding handoff, so its work may be half done. Read that pane and the diff before anything is sent again`;
  }
  if (idValue(meta.handoff_id || "") >= idValue(round.id) || meta.status !== "active") return null;
  return `the task file neither proposes ${round.id} nor records it as done (handoff_id is ${meta.handoff_id || "missing"}, next_handoff_id is ${meta.next_handoff_id || "missing"}; ${where}), so what that round did is unclear. Read that pane and the task file, and decide`;
}

// Takes the run lock, or stops. An existing lock is judged from the cheapest evidence to the
// most expensive: whose it is, whether its process lives, whether it has a round out, what
// that round's agent is doing, and last what the task file says the round achieved.
function acquireLock({ file, owner, codeReal, taskPath, adapter, show }) {
  const mine = createLock(file, owner);
  if (mine) return mine;
  const lock = readLock(file);
  if (!lock) throw new Stop("another run of this task ended just now; run the same command again");
  refuseLiveLock(lock, { file, codeReal });
  const { round } = lock;
  if (round) {
    let state;
    try {
      state = adapter.agentState(round);
    } catch (e) {
      stopIfSignalled(e);
      throw busyAgentStop(round, file, `the multiplexer could not say what that agent is doing (${e.message})`);
    }
    if (state !== "gone" && state !== "settled") throw busyAgentStop(round, file, `that agent is ${state}`);
    // Read only now: the agent may have advanced the task until the moment it settled.
    const reason = abandonedRound(round, readTask(taskPath).meta);
    if (reason) {
      const kept = round.capture && countsFor(path.basename(round.capture)) ? ` The verdict is captured in ${show(round.capture)}; once the lock is gone, the next run stops there until it is recorded or that capture is renamed.` : "";
      throw new Stop(`${reason}.${kept} ${clearByHand(file)}.`);
    }
  }
  const taken = takeOverLock(file, lock, owner);
  log(`   took over the lock a run from this checkout left behind${round ? `; ${round.id} is no longer running` : ""}`);
  return taken;
}

// `onDispatch` is the seam an operator stop reads: the run reports the round it is handing to
// an agent, and null as soon as that round is back. It is a parameter rather than state this
// module keeps, so only the caller that installed the stop handler can see it.
export function run(opts, adapter, onDispatch = () => {}) {
  const cwd = opts.cwd || process.cwd();
  const given = path.resolve(cwd, opts.task);
  if (!fs.existsSync(given)) throw new Stop(`${opts.task} does not exist`);
  // The agents work in `repo`; the task and everything recorded about it live in `ops`.
  const roots = resolveRoots(cwd, { task: given });
  const { code: repo, ops, external, task: taskPath } = roots;
  // Read once, so an edit of AGENTS.md while the run goes on takes effect in the next one.
  const review = reviewLimit(repo, opts.maxCycles);
  const maxCycles = review.limit;
  log(`review limit: ${describeLimit(review)}`);
  const hosts = loadHosts(repo);
  const rel = path.relative(ops, taskPath);
  const taskNo = taskNumber(taskPath);
  if (!taskNo) throw new Stop("task file name must start with its four-digit number");
  // Agent names carry a digest of this repository as well as the task number; see names.mjs.
  const names = agentNames(adapter.namePrefix, repo, taskNo);
  const state = { hosts, repo, opsRoot: external ? ops : null, rel, taskNo, names, task: readTask(taskPath), producer: null, aside: [], bindings: readBindings(repo), paneGuard: opts.paneGuard !== false };
  // Where this task's captures live. They carry the review budget and the arbitration record,
  // so both are read from disk per round rather than held in this process.
  const taskCaptures = path.join(CAPTURES, taskNo);
  // Agents get paths relative to the operational root. A human reading a message is not
  // standing in that folder when it is not the checkout, so there the path is absolute.
  const show = (file) => (external ? path.join(ops, file) : file);
  const promptText = (host, prompt, last = null) => withToken(hosts, host, [prompt, external ? opsRootLine(ops) : null, last].filter(Boolean).join("\n\n"));
  const refuseRecorded = (action) => {
    const name = action.readOnly ? recordedCapture(ops, taskCaptures, action.id) : null;
    if (name) throw new Stop(recordedStop(action.id, show(path.join(taskCaptures, name))));
  };
  const phaseState = (action) => {
    const history = readHistory(ops, taskCaptures, action.reviewKind);
    const cycle = reviewCycle(history, {
      reviewKind: action.reviewKind,
      id: action.id,
      maxCycles,
      arbiter: action.role === "arbiter",
      dir: show(taskCaptures),
    });
    return { history, cycle };
  };
  const logPhase = (action, { history, cycle }) => {
    const spent = history.reviews.length ? history.reviews.join(", ") : "none";
    log(`${action.reviewKind} phase: ${action.role === "arbiter" ? "arbitration" : `review ${cycle} of ${maxCycles}`}; captured so far: ${spent}`);
    if (history.legacy.length) log(`!  ${history.legacy.join(", ")} in ${show(taskCaptures)} name no phase; counted against the ${action.reviewKind} phase`);
  };

  // AGENTS.md binds host, model and effort per role. Without a binding row, the
  // handoff's "- Host:" line and the client's default model apply.
  const route = (action) => {
    const binding = bindingFor(state.bindings, action);
    const advised = resolveHost(hosts, action.hostWritten);
    if (!binding) return { host: advised, binding: null };
    const host = resolveHost(hosts, binding.host);
    if (host !== advised) log(`!  the handoff recommends ${advised}, AGENTS.md binds ${host}; using ${host}`);
    return { host, binding };
  };

  // The launch arguments of the session a round needs. It refuses what cannot be launched.
  const argsFor = (action, { host, binding }) => launchArgs({ hosts, host, mode: action.readOnly ? "reviewer" : "producer", opsRoot: state.opsRoot, binding, repo });

  // One dispatch. A stop has to name the agent that is still working, so the round is
  // published before its prompt goes out and withdrawn once the agent is done: a stop between
  // rounds must not name a pane whose agent has already finished.
  //
  // A round that ends in a failure is deliberately left published, with no `finally`. The
  // signal that stops the relay also kills the child process the round is blocked in, so that
  // round fails first and synchronously; withdrawing it there would leave the stop with
  // nothing to name in exactly the case it exists for. The relay's own Stop for such a failure
  // names the same pane, so nothing reads the record that stays behind.
  // `model` is the model this round is bound to, or null when it has no binding and the host's
  // default applies. The adapter reads the agent's pane against it: a session whose status line
  // names another model is one the relay must not type into, because the round would run on a
  // model this repository did not choose.
  //
  // A run that holds the lock records the round there first, and the record is what the next
  // run finds if this one ends early. It is cleared when the agent has settled, or when the
  // prompt certainly never left; every other failure leaves it, because the agent may be
  // working. A read-only round is cleared by its caller, once what it left behind is checked.
  let lock = null;
  let lockNoted = false;
  const dispatch = (agent, { id, doing, role, readOnly = false, capture = null }, prompt, timeoutMs, model = null) => {
    const kept = capture && countsFor(path.basename(capture)) ? show(capture) : null;
    lock?.setRound({ id, role: role || null, readOnly, persists: Boolean(capture), capture, agent: agent.name, pane: agent.pane });
    onDispatch({ id, doing, name: agent.name, pane: agent.pane, rel, ...(kept ? { capture: kept } : {}), ...(lock ? { lock: lock.file } : {}) });
    try {
      adapter.runPrompt(agent, prompt, timeoutMs, { id, model, paneGuard: state.paneGuard, settleAfterHuman: Boolean(lock) });
    } catch (e) {
      if (e instanceof Stop) {
        if (e.notSent) lock?.setRound(null);
        addNotes(e, { capture: kept, lock: lock?.round ? lock.file : null });
        lockNoted = true;
      }
      throw e;
    }
    if (lock && readOnly) return onDispatch({ lock: lock.file });
    lock?.setRound(null);
    onDispatch(null);
  };

  if (opts.dryRun) {
    const action = nextAction(state.task);
    const { host, binding } = route(action);
    const h = hosts[host];
    const args = argsFor(action, { host, binding });
    if (action.role !== "arbiter") {
      const arb = state.bindings?.[`arbiter.${action.reviewKind}`];
      log(`arbiter.${action.reviewKind}: ${arb ? `${arb.host}, ${arb.model} ${arb.effort}, after review ${maxCycles} without APPROVED` : "not bound; the run stops at the cycle limit"}`);
    }
    refuseRecorded(action);
    if (external) log(`roots: agents work in ${repo}; the task and its captures are in ${ops}`);
    if (roots.configured) {
      const file = lockPath(ops, taskNo);
      const taken = readLock(file);
      log(`lock: ${taken ? describeLock(taken, file) : "free"}`);
    }
    if (action.readOnly) logPhase(action, phaseState(action));
    log(`next: ${action.id} ${action.role} (${action.readOnly ? "read-only" : "writable"}) on ${host}${binding ? ` via AGENTS.md ${binding.binding}` : " via the handoff"}`);
    log(`launch: ${adapter.describeLaunch(names.for(sessionRole(action)), h.kind, args)}`);
    if (Object.keys(h.env || {}).length) log(`pane env: ${Object.keys(h.env).join(", ")}`);
    if (opts.paneGuard === false) log("pane guard: off; the relay will type into a pane whatever its screen shows");
    log(`prompt:\n${promptText(host, action.prompt)}`);
    return;
  }

  // The planner or implementer a round needs, in `state.producer`: the one in use when it fits,
  // else a live one, else a new one. A writable round needs its own role, host and model. A
  // review needs the author of the work under review, whatever that session runs on, to record
  // the verdict. One that does not fit is set aside for the rest of the run: closed when it is
  // the relay's own, and otherwise left open.
  let target = opts.producer; // counts once, for the first planner or implementer the run needs
  let atStart = true; // whether an earlier version's session can still be one the relay left
  const seat = (action, { host, binding }) => {
    const role = action.readOnly ? authorRole(action.reviewKind) : sessionRole(action);
    const wanted = binding ? `${binding.model}/${binding.effort}` : null;
    const setAsideUnlessFit = () => {
      const p = state.producer;
      if (!p || (p.role === role && (action.readOnly || (p.host === host && !(p.model && wanted && p.model !== wanted))))) return;
      state.producer = null;
      state.aside.push(p);
      if (p.owned) adapter.release(p);
      else log(`   ${whose(p)} ${p.host} session ${p.name} is not the ${role} ${action.id} needs; it stays open in pane ${p.pane}`);
    };
    setAsideUnlessFit();
    if (state.producer) return;
    state.producer = adapter.findProducer(state, { role, action, target, atStart });
    target = null;
    atStart = false;
    setAsideUnlessFit();
    if (state.producer) return;
    let row = binding;
    if (action.readOnly) {
      row = state.bindings?.[role];
      if (!row) throw new Stop(`no live ${role} session can record the result of ${action.id}, and AGENTS.md has no ${role} row that says which host, model and effort to open one with. Add the row, or name a live session with --producer <name|pane>`);
      log(`   no live ${role} session can record the result of ${action.id}, so the relay opens one`);
    }
    state.producer = adapter.startAgent(state, { host: action.readOnly ? resolveHost(hosts, row.host) : host, mode: "producer", role, binding: row });
  };
  // The same, confirmed right before something goes to that session. One that has gone since is
  // replaced once.
  const seatLive = (action, routed) => {
    seat(action, routed);
    const p = state.producer;
    const { state: seen, why } = adapter.confirm(p);
    if (seen === "live") return;
    if (seen === "unknown") throw new Stop(`the multiplexer could not say whether ${p.name} is still in pane ${p.pane} (${why}). Nothing was sent to it; run the same command again`);
    log(`!  ${p.name} is no longer in pane ${p.pane}; looking for another ${p.role}`);
    state.producer = null;
    seat(action, routed);
  };

  // Every round of the run, until something ends it.
  const relayRounds = () => {
    let completed = false;
    try {
      for (;;) {
        state.task = readTask(taskPath);
        const action = nextAction(state.task);
        const { host, binding } = route(action);
        argsFor(action, { host, binding }); // refuses before any session is closed or opened

        if (!action.readOnly) {
          // Any role but the two authors gets a session of its own for this one round, so that work
          // is not checked by the session that did it. The author's stays as it is.
          const author = isAuthor(action.role);
          if (author) seatLive(action, { host, binding });
          const session = author ? state.producer : adapter.startAgent(state, { host, mode: "producer", role: action.role, binding });
          atStart = false;
          log(`→  ${action.id} ${action.role} on ${host}`);
          dispatch(session, { id: action.id, doing: `the ${action.role} round`, role: action.role }, promptText(host, action.prompt), opts.producerTimeoutMs, binding?.model || null);
          const after = readTask(taskPath).meta;
          if (after.next_handoff_id === action.id && after.status === "active") {
            throw new Stop(`${action.role} finished but ${action.id} is still the outstanding handoff; read its pane ${session.pane}`);
          }
          if (!author) adapter.release(session);
          continue;
        }

        // Read-only review or arbitration round in a fresh session. Its place in the phase comes
        // from the captures on disk, so a restart resumes the budget and keeps an arbitrated phase
        // closed instead of starting the loop over.
        refuseRecorded(action);
        const arbiter = action.role === "arbiter";
        if (arbiter && !binding) throw new Stop(`next role is arbiter but AGENTS.md binds no arbiter.${action.reviewKind}`);
        const phase = phaseState(action);
        logPhase(action, phase);
        seatLive(action, { host, binding }); // first, so that a host that cannot open costs no review
        if (state.producer.host === host) log(`!  ${host} ${arbiter ? "arbitrates" : "reviews"} work produced on ${host}: separate session, same vendor`);
        const reviewer = adapter.startAgent(state, { host, mode: "reviewer", role: sessionRole(action), binding });
        const watched = { repo, taskPath, captures: path.join(ops, taskCaptures) };
        const before = readOnlyState(watched);
        log(`→  ${action.id} ${action.role} (${arbiter ? `${action.reviewKind} arbitration` : `${action.reviewKind} review ${phase.cycle}/${maxCycles}`}) on ${host}`);
        dispatch(
          reviewer,
          { id: action.id, doing: arbiter ? `the ${action.reviewKind} arbitration` : `the ${action.reviewKind} review`, role: action.role, readOnly: true },
          promptText(host, action.prompt, "End your response with one final line that reads SPARTAN-VERDICT: followed by that verdict."),
          opts.reviewTimeoutMs,
          binding?.model || null,
        );
        const output = adapter.readOutput(reviewer, { id: action.id });
        const changed = changedParts(before, readOnlyState(watched));
        if (lock) {
          // The agent has settled and what it left is known, so the round is over whatever it did.
          lock.setRound(null);
          onDispatch(null);
        }
        // What was saved or switched while the round ran may have been used, so the round counts for
        // nothing. It is asked after the comparison, which stands whatever this says.
        const refused = adapter.reviewRefusal(reviewer);
        const unsafe = refused && `${refused}. What the round was allowed to do is therefore not known, so nothing was captured or counted`;
        if (changed) throw new Stop(`the read-only ${action.role} changed ${changed}; inspect pane ${reviewer.pane} and git status${external ? ` in ${repo} and in ${ops}` : ""}${unsafe ? `. Also, ${unsafe}` : ""}`);
        if (unsafe) throw new Stop(`the ${action.role} round of ${action.id} is back in pane ${reviewer.pane}, which is left open, but ${unsafe}`);
        // A capture is created and never replaced. One that counts exists at most once per
        // handoff; one that does not count takes the next free name, so the earlier one stays.
        const write = (name) => {
          fs.mkdirSync(path.join(ops, taskCaptures), { recursive: true });
          for (let n = 1; ; n++) {
            const to = path.join(taskCaptures, countsFor(name) ? name : numberedName(name, n));
            try {
              fs.writeFileSync(path.join(ops, to), output, { flag: "wx" });
              return to;
            } catch (e) {
              if (e.code !== "EEXIST") throw e;
              if (countsFor(name)) throw new Stop(`a verdict for ${action.id} was captured in ${show(to)} while this round ran, and it is kept. This round's response is still on pane ${reviewer.pane}: read both, and decide which one the producer records.`);
            }
          }
        };
        // The capture is the round's result and its place in the review budget, so a read that
        // did not bring the response back is a failed capture, not a result. It is kept under a
        // name the budget ignores and the round is left to be run again, because handing the
        // producer a verdict with no findings behind it spends a cycle and corrects nothing.
        if (!capturedTheResponse(output)) {
          const lost = write(lostCaptureName(action.id, action.reviewKind, arbiter));
          throw new Stop(
            `${reviewer.name} worked, but the read of its pane holds ${captureBodyLines(output)} non-empty line(s) before the verdict: it returned ${host}'s collapsed pane, not the ${action.role} round's response. ${action.id} was not captured and did not count against the ${action.reviewKind} phase; what was read is in ${show(lost)}. The response is still on pane ${reviewer.pane}: read it there, then run the same command again to review ${action.id} once more.`,
          );
        }
        const verdict = lastVerdict(output);
        if (!verdict) throw new Stop(`no SPARTAN-VERDICT line found in ${reviewer.name}'s output; read pane ${reviewer.pane}`);
        // BLOCKED stops the phase for the human and reviews none of the work. The capture is
        // kept under a name the budget ignores, as a lost read is, so the counter stays a
        // reader of names. The producer still persists the verdict: that is what stops the task.
        const blocked = verdict === "BLOCKED";
        const capture = write(blocked ? blockedCaptureName(action.id, action.reviewKind, arbiter) : captureName(action.id, action.reviewKind, arbiter));
        // From here until the producer has recorded it, a rerun stops at this verdict, so a stop
        // says so. A BLOCKED round is left out: it does not count, and a rerun repeats it.
        const unrecorded = blocked ? null : show(capture);
        if (unrecorded) onDispatch({ capture: unrecorded });
        adapter.release(reviewer);
        log(blocked ? `←  BLOCKED (kept in ${show(capture)}; not counted against the ${action.reviewKind} phase)` : `←  ${verdict} (captured in ${show(capture)})`);

        const { authorization, next } = afterReview({
          verdict,
          arbiter,
          reviewKind: action.reviewKind,
          cycle: phase.cycle,
          maxCycles,
          arbiterBound: Boolean(state.bindings?.[`arbiter.${action.reviewKind}`]),
        });
        try {
          seatLive(action, { host, binding });
        } catch (e) {
          if (e instanceof Stop) addNotes(e, { capture: unrecorded });
          throw e;
        }
        log(`→  persist ${action.id} (${authorization}) on ${state.producer.host}`);
        dispatch(
          state.producer,
          { id: action.id, doing: "the round that persists it", role: state.producer.role, capture },
          promptText(state.producer.host, persistPrompt({ rel, action, verdict, capture, authorization, next, arbiter })),
          opts.producerTimeoutMs,
          state.producer.modelId || null,
        );
        const after = readTask(taskPath).meta;
        if (after.handoff_id !== action.id) throw new Stop(`the persist round did not adopt ${action.id} (handoff_id is ${after.handoff_id}); read pane ${state.producer.pane}${unrecorded ? `.${rerunNotes({ capture: unrecorded })}` : ""}`);
        if (blocked) throw new Stop(blockedStop({ id: action.id, reviewKind: action.reviewKind, capture: show(capture) }));
      }
    } catch (e) {
      completed = e instanceof Stop && e.ok;
      throw e;
    } finally {
      const { close, reason } = releasePolicy({ completed, producer: state.producer });
      if (reason && (!close || adapter.release(state.producer))) log(`   ${reason}`);
    }
  };

  adapter.requireEnvironment();
  captureDir(roots); // the captures are the relay's record: refuse to write them into the tree
  if (external) log(`   agents work in ${repo}; the task and its captures are in ${ops}`);
  if (roots.configured) {
    const owner = { opsRoot: ops, taskNo, task: rel, codeRoot: roots.codeReal };
    lock = acquireLock({ file: lockPath(ops, taskNo), owner, codeReal: roots.codeReal, taskPath, adapter, show });
  }
  // From here to the end of the run, whatever ends it, the lock is released unless a round is
  // out. Releasing it touches only a file, so a signal that is ending the run cannot stop it.
  try {
    state.task = readTask(taskPath);
    refuseRecorded(nextAction(state.task)); // validate before touching any pane
    relayRounds();
  } catch (e) {
    lockNoted = lockNoted || Boolean(stopSignalOf(e)); // the stop line names the lock itself
    throw e;
  } finally {
    if (!lock?.round) lock?.release();
    else if (!lockNoted) log(`!  ${rerunNotes({ lock: lock.file }).trim()}`);
  }
}
