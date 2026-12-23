// What `spartan-relay doctor` says about the task files Git does not have safe elsewhere: the
// ones not committed, committed and not pushed, ignored, or in a repository without a remote.
//
// It only reads. Every call leaves the index alone, contacts no remote, and looks only at the
// files directly in this project's `spartan/tasks/`, so another project in the same repository
// is never reported. None of these rows is a failure: committing is somebody else's decision.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const TASK_FILES = ":(glob)spartan/tasks/*.md";
const SHOWN = 3;

// `status` would otherwise refresh the index and could start a file monitor, and a partial
// clone would fetch what it lacks.
function git(ops, args) {
  return execFileSync("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "-C", ops, ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
    maxBuffer: 1 << 26,
    stdio: ["ignore", "pipe", "ignore"],
  });
}

const entries = (out) => out.split("\0").filter(Boolean);
const names = (files) => [...new Set(files.map((file) => path.basename(file)))].sort();

function hasCommit(ops) {
  try {
    git(ops, ["rev-parse", "-q", "--verify", "HEAD"]);
    return true;
  } catch (e) {
    if (e.status === 1) return false;
    throw e;
  }
}

function list(all) {
  const shown = all.slice(0, SHOWN).join(", ");
  return all.length > SHOWN ? `${shown} and ${all.length - SHOWN} more` : shown;
}

function filesIn(ops) {
  const dir = path.join(ops, "spartan", "tasks");
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => !e.isDirectory() && e.name.endsWith(".md")).map((e) => e.name);
}

function rows(ops) {
  // Each entry of a short status is two letters, a space and the path.
  const changed = names(entries(git(ops, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--", TASK_FILES])).map((e) => e.slice(3)));
  const ignored = names(entries(git(ops, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--", TASK_FILES])));
  const tracked = new Set(names(entries(git(ops, ["ls-files", "-z", "--", TASK_FILES]))));
  const remote = Boolean(git(ops, ["remote"]).trim());
  // A commit counts as pushed when any branch this checkout knows of a remote contains it.
  const unpushed = remote && hasCommit(ops) ? names(entries(git(ops, ["log", "-z", "--no-show-signature", "--name-only", "--format=", "HEAD", "--not", "--remotes", "--", TASK_FILES]))) : [];

  const files = filesIn(ops);
  const kept = files.filter((name) => !ignored.includes(name));
  // A file Git lists nowhere, as behind a symbolic link, must not pass for a committed one.
  if (kept.some((name) => !tracked.has(name) && !changed.includes(name))) throw new Error("a task file is outside what Git lists");

  const out = [];
  const add = (label, hint = "") => out.push({ ok: null, label, hint });
  if (changed.length) add(`Task files not committed: ${list(changed)}`);
  if (unpushed.length) add(`Task files committed but not pushed: ${list(unpushed)}`, "as this checkout last knew the remote");
  if (ignored.length) add(`Task files ignored by Git: ${list(ignored)}`, "they have no backup");
  if (!remote && (kept.length || changed.length)) add("The repository that holds the task files has no remote", "they have no backup");
  if (!out.length && files.length) out.push({ ok: true, label: "Task files are committed and pushed", hint: "" });
  return out;
}

export function taskFileRows(ops) {
  try {
    return rows(ops);
  } catch {
    return [{ ok: null, label: "Could not check whether the task files are committed and pushed", hint: "" }];
  }
}
