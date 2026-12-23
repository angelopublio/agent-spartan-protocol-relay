// Which folders a run works in.
//
// The code root is the checkout the command runs in: the agents work there, and hosts,
// bindings and agent names come from it. The operational root is the folder that holds
// `spartan/` and `.spartan-relay/`: the task, its captures and the review budget come from it.
// They are the same folder unless the code repository sets `spartan.opsRoot`. `Storage` in the
// `## Spartan tasks` section of AGENTS.md says which of the two a project expects, and never
// names the folder, because that file is published and the folder is private to the machine.
//
// Everything that needs either root resolves it here, so a run, `ops-root`, `agent-name` and
// `doctor` cannot answer differently. A wrong root sends a prompt that writes into the wrong
// repository, so nothing here guesses: a setting that is not valid, or that disagrees with
// `Storage`, stops, and never falls back to the checkout.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Stop } from "./errors.mjs";
import { stopIfSignalled } from "./interrupt.mjs";

export const OPS_SETTING = "spartan.opsRoot";
const SET_COMMAND = `git config --local ${OPS_SETTING} <absolute path>`;
const UNSET_COMMAND = `git config --local --unset-all ${OPS_SETTING}`;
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

// Every `Storage` line of the `## Spartan tasks` section, as the value it gives. A line that
// begins with the word and gives no value after a colon counts as well, with the text it has:
// read as absent, it could send a task to the checkout that was meant to stay out of it.
function storageValues(text) {
  const values = [];
  let inside = false;
  for (const line of text.split(/\r\n|\r|\n/)) {
    if (/^ {0,3}##?\s/.test(line)) {
      inside = /^ {0,3}##\s+Spartan tasks[\s#]*$/i.test(line);
      continue;
    }
    if (!inside) continue;
    const plain = line.replace(/[*_`]/g, "").replace(/^\s*(?:[-+]\s)?\s*/, "").trim();
    const found = plain.match(/^storage(?=[\s:=|]|$)\s*(:?)\s*(.*)$/i);
    if (found) values.push({ value: found[1] ? found[2] : "", text: plain });
  }
  return values;
}

// What AGENTS.md at the top of a checkout says about where its tasks are: "external",
// "repository", or null when it says nothing.
function readStorage(code) {
  const file = path.join(code, "AGENTS.md");
  if (!fs.existsSync(file)) return null;
  const values = storageValues(fs.readFileSync(file, "utf8"));
  if (!values.length) return null;
  const value = values[0].value.toLowerCase();
  if (values.length === 1 && ["external", "repository"].includes(value)) return value;
  const says = values.map((v) => `"${v.text}"`).join(" and ");
  throw new Stop(
    `AGENTS.md says ${says} under ## Spartan tasks, and it needs one line with one of two values. For tasks in another repository, write "Storage: external" and set the folder with: ${SET_COMMAND}. For tasks in this repository's own spartan/tasks/, write "Storage: repository" and leave ${OPS_SETTING} not set; ${UNSET_COMMAND} removes it. For tasks in another folder of this repository, such as a subfolder or another worktree, write no Storage line and set that folder with the first command`,
  );
}

// The values of the setting, in the order Git lists them. Only the repository's own
// configuration is read: a machine-wide value would silently redirect every checkout. Linked
// worktrees share that configuration, so they inherit the setting.
function settingValues(code) {
  try {
    return git(code, ["config", "--local", "-z", "--get-all", OPS_SETTING]).split("\0").slice(0, -1);
  } catch (e) {
    stopIfSignalled(e);
    if (e.status === 1) return []; // the key is not set
    throw new Stop(`could not read ${OPS_SETTING} in ${code}: ${String(e.stderr || e.message).trim()}`);
  }
}

// The one folder the setting names, in canonical form.
function configuredFolder(code, values) {
  const fix = `Set one valid folder with: ${SET_COMMAND}`;
  if (values.length !== 1) throw new Stop(`${OPS_SETTING} has ${values.length} values in ${code}: ${values.join(", ")}. Remove them with ${UNSET_COMMAND}. ${fix}`);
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

// Whether two folders belong to one repository. A subfolder and a linked worktree do; a
// repository nested inside the other one does not.
export function sameRepository(a, b) {
  const [one, other] = [a, b].map((dir) => canonical(path.resolve(dir, git(dir, ["rev-parse", "--git-common-dir"]).replace(/\n$/, ""))));
  return one === other;
}

// Where a checkout's tasks are, from the setting and what AGENTS.md says about it. `configured`
// tells a folder the setting names from the checkout itself, and `storage` is what AGENTS.md
// says, or null.
export function operationalRoot(code) {
  const storage = readStorage(code);
  const values = settingValues(code);
  if (storage === "repository" && values.length) {
    throw new Stop(
      `AGENTS.md says "Storage: repository", and ${OPS_SETTING} is ${values.map((v) => `"${v}"`).join(" and ")}: the two disagree about where the tasks are. For tasks in this repository's own spartan/tasks/, remove the setting with: ${UNSET_COMMAND}. For tasks in that folder, change AGENTS.md: write "Storage: external" when the folder is in another repository, or remove the Storage line when it is in this one`,
    );
  }
  const configured = values.length ? configuredFolder(code, values) : null;
  if (storage === "external" && !configured) {
    throw new Stop(`AGENTS.md says "Storage: external", and ${OPS_SETTING} is not set, as on a new machine. Set the folder that holds this project's spartan/, in another repository, with: ${SET_COMMAND}`);
  }
  if (storage === "external" && sameRepository(code, configured)) {
    throw new Stop(
      `AGENTS.md says "Storage: external", and ${OPS_SETTING} is "${configured}", which belongs to this same repository. To keep the tasks there, remove the Storage line from AGENTS.md and keep the setting. Otherwise set a folder in another repository with: ${SET_COMMAND}`,
    );
  }
  return { ops: configured || canonical(code), configured: Boolean(configured), storage };
}

// Resolves both roots from the current directory and, when a task file is given, checks that
// it belongs to the operational root. `requireTasks` is false for a caller that only needs a
// name before the first task exists.
export function resolveRoots(cwd, { task = null, requireTasks = true } = {}) {
  const code = codeRoot(cwd);
  const codeReal = canonical(code);
  const { ops, configured, storage } = operationalRoot(code);
  const here = storage === "repository"; // no message then advises a setting that would disagree
  const taskReal = task ? canonical(task) : null;
  if (!configured && taskReal) {
    const owner = canonicalRepoOf(path.dirname(taskReal));
    if (owner !== codeReal) {
      const belongs = `${taskReal} belongs to ${owner ? `the Git repository ${owner}` : "no Git repository"}, not to ${codeReal}`;
      throw new Stop(
        here
          ? `${belongs}, whose AGENTS.md says "Storage: repository". Run this from the task's own repository`
          : `${belongs}, and ${OPS_SETTING} is not set. Run this from the task's own repository, or, to keep this repository's tasks in another folder, run here: ${SET_COMMAND}`,
      );
    }
  }
  if (!configured && requireTasks && !isDirectory(path.join(codeReal, TASKS))) {
    throw new Stop(
      here
        ? `${codeReal} has no spartan/tasks/ yet, and its AGENTS.md says "Storage: repository". The first Spartan round creates that folder`
        : `${codeReal} has no spartan/tasks/ and ${OPS_SETTING} is not set. To keep this repository's tasks in another folder, run here: ${SET_COMMAND}`,
    );
  }
  if (taskReal && path.dirname(taskReal) !== path.join(ops, TASKS)) {
    const under = `${taskReal} is not directly under ${path.join(ops, TASKS)}, the task folder of the ${configured ? "configured " : ""}operational root. Name a task there`;
    throw new Stop(here ? under : `${under}${configured ? ", or correct the setting" : ", or set the folder that holds this task's spartan/"}: ${SET_COMMAND}`);
  }
  return { code, codeReal, ops, configured, external: ops !== codeReal, task: taskReal };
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
