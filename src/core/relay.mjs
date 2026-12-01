import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Stop, log } from "./errors.mjs";
import { stopIfSignalled } from "./interrupt.mjs";
import { loadHosts, resolveHost, withToken, CONFIG_NAME } from "./hosts.mjs";
import { readBindings, bindingFor, modelArgs } from "./bindings.mjs";
import { readTask, nextAction, lastVerdict, captureBodyLines, capturedTheResponse } from "./task.mjs";
import { readHistory, reviewCycle, captureName, lostCaptureName, blockedCaptureName } from "./history.mjs";
import { agentNames, taskNumber } from "./names.mjs";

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

// Review captures go to a git-ignored folder, so they never enter the tree a reviewer is
// checked against. They are also the relay's durable convergence record; see history.mjs.
export function captureDir(repo) {
  if (!isIgnored(repo, CAPTURES)) throw new Stop(`add ${CAPTURES}/ to .gitignore first; review captures must not enter the tree the reviewer is checked against`);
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
// the human, and a session the human started is never closed.
export function releasePolicy({ completed, producer }) {
  if (!producer) return { close: false, reason: null };
  if (!producer.owned) return { close: false, reason: `your ${producer.host} session ${producer.name} stays open in pane ${producer.pane}` };
  if (!completed) return { close: false, reason: `producer ${producer.name} stays open in pane ${producer.pane}` };
  return { close: true, reason: `the task is complete, so producer ${producer.name}'s pane ${producer.pane} is closed` };
}

// The repository a path belongs to. `agent-name` resolves it with this same function, so
// the name it prints is the name a run started from the same checkout looks for.
export function repoRoot(dir) {
  return execFileSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

// `onDispatch` is the seam an operator stop reads: the run reports the round it is handing to
// an agent, and null as soon as that round is back. It is a parameter rather than state this
// module keeps, so only the caller that installed the stop handler can see it.
export function run(opts, adapter, onDispatch = () => {}) {
  const taskPath = path.resolve(opts.task);
  if (!fs.existsSync(taskPath)) throw new Stop(`${opts.task} does not exist`);
  const repo = repoRoot(path.dirname(taskPath));
  const hosts = loadHosts(repo);
  const rel = path.relative(repo, taskPath);
  const taskNo = taskNumber(taskPath);
  if (!taskNo) throw new Stop("task file name must start with its four-digit number");
  // Agent names carry a digest of this repository as well as the task number; see names.mjs.
  const names = agentNames(adapter.namePrefix, repo, taskNo);
  const state = { hosts, repo, rel, taskNo, names, task: readTask(taskPath), producer: null, bindings: readBindings(repo) };
  // Where this task's captures live. They carry the review budget and the arbitration record,
  // so both are read from disk per round rather than held in this process.
  const taskCaptures = path.join(CAPTURES, taskNo);
  const phaseState = (action) => {
    const history = readHistory(repo, taskCaptures, action.reviewKind);
    const cycle = reviewCycle(history, {
      reviewKind: action.reviewKind,
      id: action.id,
      maxCycles: opts.maxCycles,
      arbiter: action.role === "arbiter",
      dir: taskCaptures,
    });
    return { history, cycle };
  };
  const logPhase = (action, { history, cycle }) => {
    const spent = history.reviews.length ? history.reviews.join(", ") : "none";
    log(`${action.reviewKind} phase: ${action.role === "arbiter" ? "arbitration" : `review ${cycle} of ${opts.maxCycles}`}; captured so far: ${spent}`);
    if (history.legacy.length) log(`!  ${history.legacy.join(", ")} in ${taskCaptures} name no phase; counted against the ${action.reviewKind} phase`);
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
  const dispatch = (agent, record, prompt, timeoutMs, model = null) => {
    onDispatch({ ...record, name: agent.name, pane: agent.pane, rel });
    adapter.runPrompt(agent, prompt, timeoutMs, { id: record.id, model, paneGuard: opts.paneGuard !== false });
    onDispatch(null);
  };

  if (opts.dryRun) {
    const action = nextAction(state.task);
    const { host, binding } = route(action);
    const h = hosts[host];
    const mode = action.readOnly ? "reviewer" : "producer";
    if (action.role !== "arbiter") {
      const arb = state.bindings?.[`arbiter.${action.reviewKind}`];
      log(`arbiter.${action.reviewKind}: ${arb ? `${arb.host}, ${arb.model} ${arb.effort}, after review ${opts.maxCycles} without APPROVED` : "not bound; the run stops at the cycle limit"}`);
    }
    if (action.readOnly) logPhase(action, phaseState(action));
    log(`next: ${action.id} ${action.role} (${action.readOnly ? "read-only" : "writable"}) on ${host}${binding ? ` via AGENTS.md ${binding.binding}` : " via the handoff"}`);
    log(`launch: ${adapter.describeLaunch(names.for(action.role === "arbiter" ? "arbiter" : mode), h.kind, [...h[mode], ...modelArgs(h.kind, binding)])}`);
    if (Object.keys(h.env || {}).length) log(`pane env: ${Object.keys(h.env).join(", ")}`);
    if (opts.paneGuard === false) log("pane guard: off; the relay will type into a pane whatever its screen shows");
    log(`prompt:\n${withToken(hosts, host, action.prompt)}`);
    return;
  }
  adapter.requireEnvironment();
  captureDir(repo); // the captures are the relay's record: refuse to write them into the tree
  nextAction(state.task); // validate before touching any pane
  state.producer = adapter.findProducer(state, opts.producer, { required: false });

  let completed = false;
  try {
    for (;;) {
      state.task = readTask(taskPath);
      const action = nextAction(state.task);
      const { host, binding } = route(action);

      if (!action.readOnly) {
        // Writable producer round: reuse the live producer only for the same host, role and model.
        const wanted = binding ? `${binding.model}/${binding.effort}` : null;
        const p = state.producer;
        if (p && (p.host !== host || p.role !== action.role || (p.model && wanted && p.model !== wanted))) {
          adapter.release(p);
          if (!p.owned) log(`   your ${p.host} session ${p.name} is not the ${action.role} ${action.id} needs; it stays open in pane ${p.pane}`);
          state.producer = null;
        }
        if (!state.producer) {
          state.producer = adapter.startAgent(state, host, "producer", names.for("producer"), binding);
          state.producer.role = action.role;
        }
        log(`→  ${action.id} ${action.role} on ${host}`);
        dispatch(state.producer, { id: action.id, doing: `the ${action.role} round` }, withToken(hosts, host, action.prompt), opts.producerTimeoutMs, binding?.model || null);
        const after = readTask(taskPath).meta;
        if (after.next_handoff_id === action.id && after.status === "active") {
          throw new Stop(`${action.role} finished but ${action.id} is still the outstanding handoff; read its pane ${state.producer.pane}`);
        }
        continue;
      }

      // Read-only review or arbitration round in a fresh session. Its place in the phase comes
      // from the captures on disk, so a restart resumes the budget and keeps an arbitrated phase
      // closed instead of starting the loop over.
      const arbiter = action.role === "arbiter";
      if (arbiter && !binding) throw new Stop(`next role is arbiter but AGENTS.md binds no arbiter.${action.reviewKind}`);
      const phase = phaseState(action);
      logPhase(action, phase);
      if (!state.producer) state.producer = adapter.findProducer(state, opts.producer, { required: true });
      if (state.producer.host === host) log(`!  ${host} ${arbiter ? "arbitrates" : "reviews"} work produced on ${host}: separate session, same vendor`);
      const reviewer = adapter.startAgent(state, host, "reviewer", names.for(arbiter ? "arbiter" : "reviewer"), binding);
      const before = treeFingerprint(repo);
      log(`→  ${action.id} ${action.role} (${arbiter ? `${action.reviewKind} arbitration` : `${action.reviewKind} review ${phase.cycle}/${opts.maxCycles}`}) on ${host}`);
      dispatch(
        reviewer,
        { id: action.id, doing: arbiter ? `the ${action.reviewKind} arbitration` : `the ${action.reviewKind} review` },
        withToken(hosts, host, `${action.prompt}\n\nEnd your response with one final line that reads SPARTAN-VERDICT: followed by that verdict.`),
        opts.reviewTimeoutMs,
        binding?.model || null,
      );
      const output = adapter.readOutput(reviewer);
      if (treeFingerprint(repo) !== before) throw new Stop(`the read-only ${action.role} changed the working tree; inspect pane ${reviewer.pane} and git status`);
      const write = (name) => {
        const to = path.join(taskCaptures, name);
        fs.mkdirSync(path.join(repo, path.dirname(to)), { recursive: true });
        fs.writeFileSync(path.join(repo, to), output);
        return to;
      };
      // The capture is the round's result and its place in the review budget, so a read that
      // did not bring the response back is a failed capture, not a result. It is kept under a
      // name the budget ignores and the round is left to be run again, because handing the
      // producer a verdict with no findings behind it spends a cycle and corrects nothing.
      if (!capturedTheResponse(output)) {
        const lost = write(lostCaptureName(action.id, action.reviewKind, arbiter));
        throw new Stop(
          `${reviewer.name} worked, but the read of its pane holds ${captureBodyLines(output)} non-empty line(s) before the verdict: it returned ${host}'s collapsed pane, not the ${action.role} round's response. ${action.id} was not captured and did not count against the ${action.reviewKind} phase; what was read is in ${lost}. The response is still on pane ${reviewer.pane}: read it there, then run the same command again to review ${action.id} once more.`,
        );
      }
      const verdict = lastVerdict(output);
      if (!verdict) throw new Stop(`no SPARTAN-VERDICT line found in ${reviewer.name}'s output; read pane ${reviewer.pane}`);
      // BLOCKED stops the phase for the human and reviews none of the work. The capture is
      // kept under a name the budget ignores, as a lost read is, so the counter stays a
      // reader of names. The producer still persists the verdict: that is what stops the task.
      const blocked = verdict === "BLOCKED";
      const capture = write(blocked ? blockedCaptureName(action.id, action.reviewKind, arbiter) : captureName(action.id, action.reviewKind, arbiter));
      adapter.release(reviewer);
      log(blocked ? `←  BLOCKED (kept in ${capture}; not counted against the ${action.reviewKind} phase)` : `←  ${verdict} (captured in ${capture})`);

      const { authorization, next } = afterReview({
        verdict,
        arbiter,
        reviewKind: action.reviewKind,
        cycle: phase.cycle,
        maxCycles: opts.maxCycles,
        arbiterBound: Boolean(state.bindings?.[`arbiter.${action.reviewKind}`]),
      });
      log(`→  persist ${action.id} (${authorization}) on ${state.producer.host}`);
      dispatch(
        state.producer,
        { id: action.id, doing: "the round that persists it" },
        withToken(hosts, state.producer.host, persistPrompt({ rel, action, verdict, capture, authorization, next, arbiter })),
        opts.producerTimeoutMs,
        state.producer.modelId || null,
      );
      const after = readTask(taskPath).meta;
      if (after.handoff_id !== action.id) throw new Stop(`the persist round did not adopt ${action.id} (handoff_id is ${after.handoff_id}); read pane ${state.producer.pane}`);
      if (blocked) throw new Stop(blockedStop({ id: action.id, reviewKind: action.reviewKind, capture }));
    }
  } catch (e) {
    completed = e instanceof Stop && e.ok;
    throw e;
  } finally {
    const { close, reason } = releasePolicy({ completed, producer: state.producer });
    if (close) adapter.release(state.producer);
    if (reason) log(`   ${reason}`);
  }
}
