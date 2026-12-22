// Which folders a run works in.
//
// The code root is the checkout the command runs in: the agents work there, and hosts,
// bindings and agent names come from it. The operational root is the folder that holds
// `spartan/` and `.spartan-relay/`: the task, its captures and the review budget come from it.
// They are the same folder unless the code repository sets `spartan.opsRoot`.
//
// Everything that needs either root resolves it here, so a run, `ops-root`, `agent-name` and
// `doctor` cannot answer differently. A wrong root sends a prompt that writes into the wrong
// repository, so nothing here guesses: a setting that is not valid stops, and never falls
// back to the checkout.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Stop } from "./errors.mjs";
import { stopIfSignalled } from "./interrupt.mjs";

export const OPS_SETTING = "spartan.opsRoot";
const SET_COMMAND = `git config --local ${OPS_SETTING} <absolute path>`;
const TASKS = path.join("spartan", "tasks");

function git(dir, args) {
  return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

// The Git top level of a folder, spelled as Git spells it. Agent names hash this string.
export function repoRoot(dir) {
  return git(dir, ["rev-parse", "--show-toplevel"]).trim();
}

// The spelling paths are compared in: symbolic links resolved, and on a file system that
// ignores letter case, the case the folder really has.
export function canonical(file) {
  return fs.realpathSync.native(file);
}

// A path that is the root itself or lies inside it. The trailing slash keeps a sibling folder
// whose name merely begins with the root's from counting as inside it.
export function inRepo(root, dir) {
  return Boolean(root) && Boolean(dir) && (dir === root || dir.startsWith(`${root}/`));
}

function isDirectory(dir) {
  return Boolean(fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory());
}

function canonicalRepoOf(dir) {
  try {
    return canonical(repoRoot(dir));
  } catch (e) {
    stopIfSignalled(e);
    return null;
  }
}

export function codeRoot(cwd) {
  try {
    return repoRoot(cwd);
  } catch (e) {
    stopIfSignalled(e);
    throw new Stop(`${cwd} is not inside a Git repository; run this from the code repository the agents work in`);
  }
}

// The configured operational root in canonical form, or null when the setting is absent. Only
// the repository's own configuration is read: a machine-wide value would silently redirect
// every checkout. Linked worktrees share that configuration, so they inherit the setting.
export function configuredOpsRoot(code) {
  let out;
  try {
    out = git(code, ["config", "--local", "-z", "--get-all", OPS_SETTING]);
  } catch (e) {
    stopIfSignalled(e);
    if (e.status === 1) return null; // the key is not set
    throw new Stop(`could not read ${OPS_SETTING} in ${code}: ${String(e.stderr || e.message).trim()}`);
  }
  const values = out.split("\0").slice(0, -1);
  const fix = `Set one valid folder with: ${SET_COMMAND}`;
  if (values.length !== 1) throw new Stop(`${OPS_SETTING} has ${values.length} values in ${code}: ${values.join(", ")}. Remove them with git config --local --unset-all ${OPS_SETTING}. ${fix}`);
  const [value] = values;
  if (!path.isAbsolute(value)) throw new Stop(`${OPS_SETTING} is "${value}", which is not an absolute path. ${fix}`);
  if (!isDirectory(value)) throw new Stop(`${OPS_SETTING} is "${value}", which is not an existing folder. ${fix}`);
  let inside = false;
  try {
    inside = git(value, ["rev-parse", "--is-inside-work-tree"]).trim() === "true";
  } catch (e) {
    stopIfSignalled(e);
  }
  if (!inside) throw new Stop(`${OPS_SETTING} is "${value}", which is not inside a Git work tree. ${fix}`);
  return canonical(value);
}

// Resolves both roots from the current directory and, when a task file is given, checks that
// it belongs to the operational root. `requireTasks` is false for a caller that only needs a
// name before the first task exists.
export function resolveRoots(cwd, { task = null, requireTasks = true } = {}) {
  const code = codeRoot(cwd);
  const codeReal = canonical(code);
  const configured = configuredOpsRoot(code);
  const taskReal = task ? canonical(task) : null;
  if (!configured && taskReal) {
    const owner = canonicalRepoOf(path.dirname(taskReal));
    if (owner !== codeReal) {
      throw new Stop(
        `${taskReal} belongs to ${owner ? `the Git repository ${owner}` : "no Git repository"}, not to ${codeReal}, and ${OPS_SETTING} is not set. Run this from the task's own repository, or, to keep this repository's tasks in another folder, run here: ${SET_COMMAND}`,
      );
    }
  }
  if (!configured && requireTasks && !isDirectory(path.join(codeReal, TASKS))) {
    throw new Stop(`${codeReal} has no spartan/tasks/ and ${OPS_SETTING} is not set. To keep this repository's tasks in another folder, run here: ${SET_COMMAND}`);
  }
  const ops = configured || codeReal;
  if (taskReal && path.dirname(taskReal) !== path.join(ops, TASKS)) {
    throw new Stop(
      `${taskReal} is not directly under ${path.join(ops, TASKS)}, the task folder of the ${configured ? "configured " : ""}operational root. Name a task there${configured ? ", or correct the setting" : ", or set the folder that holds this task's spartan/"}: ${SET_COMMAND}`,
    );
  }
  return { code, codeReal, ops, configured: Boolean(configured), external: ops !== codeReal, task: taskReal };
}

// Where a folder of the operational root sits in the code root, or null when it is outside.
// Only a folder inside it can enter the tree a reviewer is checked against.
export function insideCode({ codeReal, ops }, name) {
  return inRepo(codeReal, ops) ? path.relative(codeReal, path.join(ops, name)) : null;
}

// Why a live session must not be adopted for this checkout, or null when it may. Every folder
// the multiplexer reports for it has to have the code root as its Git top level, so a
// repository nested inside the checkout does not count, and neither does a session whose two
// folders disagree.
export function sessionMismatch(session, code) {
  const dirs = [session.cwd, session.foreground_cwd].filter(Boolean);
  if (!dirs.length) return "reports no working directory";
  const want = canonical(code);
  const elsewhere = dirs.find((dir) => canonicalRepoOf(dir) !== want);
  return elsewhere ? `works in ${elsewhere}` : null;
}
