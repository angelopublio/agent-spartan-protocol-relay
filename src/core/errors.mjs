// A Stop ends the run with a message for the human. `ok` marks a normal end, such as a
// completed task, which prints `■` and exits 0; every other Stop prints `✋`, exits 2 and
// leaves the panes open. A run stopped from outside is neither, and ends through
// interrupt.mjs: `⏹` and exit 130.
//
// `notSent` marks a round that failed before its prompt left the relay, so nothing is running.
// Only a caller certain of that sets it: a failure without the mark counts as a round that
// may be out.
export class Stop extends Error {
  constructor(message, { ok = false, notSent = false } = {}) {
    super(message);
    this.ok = ok;
    this.notSent = notSent;
  }
}

export function log(line) {
  process.stdout.write(`${new Date().toTimeString().slice(0, 8)} ${line}\n`);
}
