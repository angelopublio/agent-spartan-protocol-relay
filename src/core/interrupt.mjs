// What the relay does when it is stopped from outside, mid-round.
//
// An operator stop is a third outcome beside the two in errors.mjs: a completed task prints
// `■` and exits 0, a run that stopped on a defect prints `✋` and exits 2. A stop is neither.
// Nothing was found wrong with the run and nothing was finished, so it carries its own marker
// and 130, the conventional exit code for a process ended by SIGINT. Without a line of its
// own a stop is indistinguishable from a hang: the process disappears and whatever is watching
// the pane keeps waiting on a marker that cannot arrive.
//
// How the relay learns it was stopped matters as much as what it prints. A JavaScript signal
// handler cannot run while the main thread is inside a synchronous call, and the relay spends
// a round inside one: the stop goes to the whole foreground process group, kills the child
// process the round is blocked in, and fails that call long before any handler could run. So
// the stop is read out of the failure itself — `execFileSync` reports which signal killed the
// child, synchronously, in the same turn — and the handler is only the fallback for a stop
// that arrives with no child in flight. Nothing here depends on when the event loop next
// runs, or on the order it runs things in, because that order is not a contract Node holds
// across versions: it changed between Node 20 and 22, and a relay that bet on it reported the
// failure the stop caused instead of the stop.
import { log } from "./errors.mjs";

export const STOP_MARKER = "⏹";
export const STOP_EXIT = 130;

// SIGTERM takes the same path as SIGINT. Closing the pane the relay runs in, or killing the
// process by any other means, sends SIGTERM, and for the human reading that pane it is the
// same event: the relay ended from outside while an agent was working.
export const STOP_SIGNALS = ["SIGINT", "SIGTERM"];

// A run ended from outside, raised where the relay noticed: either by the stop handler's
// caller or by a child process dying of the signal. It carries the signal, so it answers
// `stopSignalOf` like the raw failure it was built from.
export class StoppedBySignal extends Error {
  constructor(signal) {
    super(`stopped by ${signal}`);
    this.name = "StoppedBySignal";
    this.signal = signal;
  }
}

// The stop signal a failure carries, or null when it carries none. `execFileSync` sets
// `signal` on the error when the child was killed by one, which is the whole fact the relay
// needs: the child shared the relay's process group, so a signal that killed it stopped the
// relay too.
export function stopSignalOf(error) {
  const signal = error?.signal;
  return STOP_SIGNALS.includes(signal) ? signal : null;
}

// Turns such a failure into the relay's own stop, and leaves every other failure alone. Call
// it first in any catch around a child process, before the failure is classified as something
// else: a killed child looks like an ordinary non-zero exit to everything downstream.
export function stopIfSignalled(error) {
  const signal = stopSignalOf(error);
  if (signal) throw error instanceof StoppedBySignal ? error : new StoppedBySignal(signal);
}

// What a rerun meets after a round that did not come back, in the words a stop line and a
// defect line share. `capture` is a verdict already on disk that counts for its handoff; a
// caller leaves it out when the capture does not count, because then a rerun repeats the round.
// `lock` is a run lock that stays behind.
export function rerunNotes({ capture = null, lock = null } = {}) {
  const notes = [];
  if (capture) notes.push(`The verdict is already captured in ${capture}, so the next run stops there until the producer records it in the task file or you rename that capture to run the round again.`);
  if (lock) notes.push(`The run lock ${lock} stays in place, and the next run checks the agent it names before it sends anything.`);
  return notes.map((n) => ` ${n}`).join("");
}

// The four things that make a stop readable, because the confusion this answers is a human
// reading a pane and not knowing what died: that the relay stopped and not the agent, which
// handoff is still outstanding, where the dispatched agent is still working, and that the same
// command picks the task up again. `dispatch` is null between rounds, when there is no agent
// to name and nothing of the run to lose. A record without a handoff is also between rounds,
// and says what the finished round left behind.
export function stopMessage(signal, dispatch) {
  if (!dispatch?.id) {
    return `stopped by ${signal}: the relay stopped between rounds, so no agent was signalled. Run the same command again to resume from the task file.${rerunNotes(dispatch || {})}`;
  }
  const { id, doing, name, pane, rel } = dispatch;
  return (
    `stopped by ${signal}: the relay stopped, not the agent. ${id} is still the outstanding handoff — ` +
    `${name} is running ${doing} in pane ${pane} and was not signalled. ` +
    `Run the same command again to resume ${rel} from the task file.${rerunNotes(dispatch)}`
  );
}

// Installs the fallback handler for both signals, for a stop that arrives when no child
// process is in flight to carry it: while the relay is between rounds, or before it has
// started one. `currentDispatch` is read when a signal arrives, not when this is called, so
// the handler always names the round that was in flight. The handler writes one line and
// exits; it signals nothing and writes no file, because the dispatched agent keeps working in
// its own pane and its round is often worth keeping, and because the relay never writes the
// task artifact.
//
// It takes both listeners off before it writes anything, so a second signal arriving while
// it runs falls through to Node's default disposition and ends the process at once instead of
// being swallowed by a handler that is already running.
export function installStopHandler(currentDispatch, hooks = {}) {
  const {
    on = (signal, handler) => process.on(signal, handler),
    off = (signal, handler) => process.removeListener(signal, handler),
    exit = (code) => process.exit(code),
    write = log,
  } = hooks;
  const handler = (signal) => {
    for (const s of STOP_SIGNALS) off(s, handler);
    write(`${STOP_MARKER} ${stopMessage(signal, currentDispatch())}`);
    exit(STOP_EXIT);
  };
  for (const s of STOP_SIGNALS) on(s, handler);
  return handler;
}
