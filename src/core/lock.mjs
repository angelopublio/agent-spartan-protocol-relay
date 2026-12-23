// The run lock: one relay per task, and a record of the round that relay has out.
//
// The lock exists because a relay that died proves nothing about the agent it prompted. While
// a round is out the file names its handoff, agent and pane, and it stays behind when the run
// ends with that round still out, so the next run can check the agent before it types into
// the same task again. A run that ends with no round out removes it.
//
// It is a file in the Git common directory of the repository that holds the operational root,
// so it is never versioned and every worktree of that repository sees the same one. This
// module only reads and writes that file: what the agent is doing arrives from the caller.
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Stop } from "./errors.mjs";
import { stopIfSignalled } from "./interrupt.mjs";

const KEY_LENGTH = 32;

export function lockPath(ops, taskNo) {
  let common;
  try {
    common = execFileSync("git", ["-C", ops, "rev-parse", "--git-common-dir"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch (e) {
    stopIfSignalled(e);
    throw new Stop(`could not find the Git directory of ${ops} for the run lock: ${String(e.stderr || e.message).trim()}`);
  }
  const key = crypto.createHash("sha256").update(ops).digest("hex").slice(0, KEY_LENGTH);
  return path.join(path.resolve(ops, common), "spartan-relay", "locks", `${key}-${taskNo}.json`);
}

export function clearByHand(file) {
  return `To clear the lock by hand, make sure no relay and no agent is still working on this task, then delete ${file}`;
}

function isRound(round) {
  return round === null || (typeof round === "object" && typeof round.id === "string" && typeof round.readOnly === "boolean" && typeof round.agent === "string" && typeof round.pane === "string");
}

// The lock's content, or null when there is none. A file that cannot be understood stops the
// run: it may be the only record of an agent that is still working.
export function readLock(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw new Stop(`cannot read the run lock ${file}: ${e.message}. ${clearByHand(file)}.`);
  }
  let lock = null;
  try {
    lock = JSON.parse(text);
  } catch {
    /* reported below */
  }
  if (typeof lock?.token !== "string" || typeof lock.codeRoot !== "string" || !Number.isInteger(lock.pid) || lock.pid < 1 || !isRound(lock.round)) {
    throw new Stop(`the run lock ${file} is not readable as a lock. ${clearByHand(file)}.`);
  }
  return lock;
}

// Whether a process still exists. Not being allowed to signal it means it does.
export function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code !== "ESRCH";
  }
}

// Writes the content beside the lock and hands the temporary file to `place`, so a lock is
// only ever seen complete.
function placed(file, content, place) {
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, `${JSON.stringify(content, null, 2)}\n`, { flag: "wx" });
    return place(temp);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

// The lock this process holds. Every write checks that the file still carries this run's
// token, because a human may have cleared it by hand and another run may have started since.
function held(file, content) {
  let current = content;
  return {
    file,
    get round() {
      return current.round;
    },
    setRound(round) {
      if (readLock(file)?.token !== content.token) {
        current = { ...current, round: null }; // whatever is there now, it is not this run's record
        throw new Stop(`the run lock ${file} was removed or replaced while this run held it, so another run may be working on the same task. Check that none is, then run the same command again.`);
      }
      const next = { ...current, round };
      placed(file, next, (temp) => fs.renameSync(temp, file));
      current = next;
    },
    release() {
      let lock = null;
      try {
        lock = readLock(file);
      } catch {
        /* not this run's file any more */
      }
      if (lock?.token === content.token) fs.rmSync(file, { force: true });
    },
  };
}

// What a file system without hard links answers to `link`. Linux uses EPERM for it.
const NO_HARD_LINKS = new Set(["ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EPERM"]);

function linkLock(temp, file) {
  try {
    fs.linkSync(temp, file);
  } catch (e) {
    if (!NO_HARD_LINKS.has(e.code)) throw e;
    throw new Stop(`could not create the run lock ${file}: its file system has no hard links (${e.code}), as on ExFAT and FAT disks, and the lock needs them. Keep the repository that holds the operational root on a disk that has them, then run the same command again.`);
  }
}

function fresh(owner) {
  return { token: crypto.randomUUID(), ...owner, pid: process.pid, startedAt: new Date().toISOString(), round: null };
}

// Takes the lock when nobody holds it, and returns null when somebody does. A hard link either
// creates the final name with its whole content or fails because the name exists.
export function createLock(file, owner) {
  const content = fresh(owner);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    return placed(file, content, (temp) => {
      linkLock(temp, file);
      return held(file, content);
    });
  } catch (e) {
    if (e instanceof Stop) throw e;
    if (e.code === "EEXIST") return null;
    throw new Stop(`could not create the run lock ${file}: ${e.message}`);
  }
}

// Replaces a lock the caller has found to be abandoned. The guard file makes "read again,
// compare, replace" one step, so of two runs that both judged the same lock abandoned only one
// replaces it.
export function takeOverLock(file, abandoned, owner) {
  const guard = `${file}.takeover`;
  try {
    fs.writeFileSync(guard, `${process.pid}\n`, { flag: "wx" });
  } catch (e) {
    if (e.code !== "EEXIST") throw new Stop(`could not take over the run lock ${file}: ${e.message}`);
    throw new Stop(`another run is taking over the lock of this task, or died while it did. If no other run is starting, delete ${guard} and run the same command again. The lock itself is ${file}.`);
  }
  try {
    if (readLock(file)?.token !== abandoned.token) throw new Stop(`the run lock ${file} changed while this run was checking it, so another run took this task. Run the same command again once that run has ended.`);
    const content = fresh(owner);
    placed(file, content, (temp) => fs.renameSync(temp, file));
    return held(file, content);
  } finally {
    fs.rmSync(guard, { force: true });
  }
}

const ownerOf = (lock) => `process ${lock.pid}, started ${lock.startedAt || "at an unknown time"}`;

// One line about a held lock, for a dry run that reports it and takes nothing.
export function describeLock(lock, file) {
  const round = lock.round ? `${lock.round.id} is out with ${lock.round.agent} in pane ${lock.round.pane}` : "no round is out";
  return `held by the checkout ${lock.codeRoot} (${ownerOf(lock)}, ${processAlive(lock.pid) ? "running" : "gone"}); ${round}; ${file}`;
}

// The stops that need nothing but the lock: another checkout's, whether or not its process
// lives, and this checkout's own while its process does.
export function refuseLiveLock(lock, { file, codeReal }) {
  if (lock.codeRoot !== codeReal) {
    throw new Stop(`this task is locked by a run from another checkout, ${lock.codeRoot} (${ownerOf(lock)}, ${processAlive(lock.pid) ? "still running" : "no longer running"}). Continue the task there. ${clearByHand(file)}.`);
  }
  if (processAlive(lock.pid)) {
    throw new Stop(`this task is locked by another run from this checkout, ${lock.codeRoot} (${ownerOf(lock)}), and that process is still running. Let it finish or stop it. ${clearByHand(file)}.`);
  }
}

// The agent of an abandoned round is not known to have finished.
export function busyAgentStop(round, file, seen) {
  return new Stop(`${round.id} was sent to ${round.agent} in pane ${round.pane} by a run that ended before the round was back, and ${seen}. Read that pane and let the agent finish, then run the same command again. ${clearByHand(file)}.`);
}
