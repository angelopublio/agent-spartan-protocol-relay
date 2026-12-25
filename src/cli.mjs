import { Stop, log } from "./core/errors.mjs";
import { STOP_EXIT, STOP_MARKER, installStopHandler, stopIfSignalled, stopMessage, stopSignalOf } from "./core/interrupt.mjs";
import { run } from "./core/relay.mjs";
import { repoRoot, resolveRoots } from "./core/roots.mjs";
import { agentNames, taskNumber, requireRole } from "./core/names.mjs";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { herdrAdapter, openWorkspace } from "./adapters/herdr/adapter.mjs";
import { doctor } from "./setup/doctor.mjs";
import { setup } from "./setup/setup.mjs";

export const USAGE = `spartan-relay — relays Agent Spartan Protocol handoffs between coding agents
running in terminal-multiplexer panes, so the human stops carrying prompts between hosts.

Usage (inside a herdr pane, from the target repository):
  spartan-relay <spartan/tasks/NNNN-slug.md> [--producer <agent-or-pane>]
                [--max-cycles <n>] [--producer-timeout-min 60]
                [--review-timeout-min 30] [--no-pane-guard] [--dry-run]
  spartan-relay agent-name <task> <role>
                                print the agent-session name for a task number and a
                                role, as the run will look for it:
                                sp-<repo-hash>-<task>-<role>. The roles are planner,
                                reviewer-plan, arbiter-plan, implementer,
                                reviewer-implementation and arbiter-implementation
  spartan-relay ops-root        print the operational root: the folder that holds this
                                repository's spartan/tasks/ and review captures
  spartan-relay setup [--yes]   install what is missing, asking before each step
  spartan-relay doctor          report what is ready and what is missing
  spartan-relay workspace [<dir>] [--label <name>]
                                focus the repository's herdr workspace, or create it
                                with a cockpit pane above a relay pane

Run it from the code repository the agents work in. To keep that repository's tasks in another
folder, set it there: git config --local spartan.opsRoot <absolute path>

Before typing into any agent pane it reads that pane, and refuses to type when the host has a
choice open over its input box, when the input box already holds unsent text, or when the
host's status line names a model other than the one AGENTS.md binds for the round.
A session the relay has just opened can ask a question first, such as whether you trust the
folder. The relay never answers it: it notifies you, waits, and goes on once you have answered.
--no-pane-guard turns all of that reading off, for a pane it misreads. Two checks of Antigravity
stay on: a round is finished only when its footer shows no subagent or task running, and a
read-only session is refused unless its footer names the mode plan and agy, as far as its files and
lists say, has nothing saved that could let it write: no such permission rule, MCP server, hook,
custom agent, plugin with a sign-in of its own, statusLine or title.

It reads the Next Handoff a Spartan round wrote into the task file, opens the bound host,
sends the prompt, waits, and carries a read-only reviewer's result back to the planner or
implementer that persists it. It never edits the task file, never decides a verdict, and
stops at every ambiguity. Host, model and effort per role come from the ## Agent hosts table
in AGENTS.md.

Each phase may take as many reviews as the "Review cycles" line under ## Spartan tasks in
AGENTS.md says, or 3 without that line. --max-cycles replaces that number for one run.

Supported backend: herdr.`;

function positiveInt(flag, value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new Stop(`${flag} must be a positive integer`);
  return n;
}

export function parseArgs(argv) {
  const opts = {
    task: null,
    producer: null,
    maxCycles: null, // not given: AGENTS.md or the default says it
    producerTimeoutMs: 60 * 60_000,
    reviewTimeoutMs: 30 * 60_000,
    dryRun: false,
    paneGuard: true,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Stop(`${a} needs a value`);
      return argv[++i];
    };
    if (a === "--producer") opts.producer = next();
    else if (a === "--max-cycles") opts.maxCycles = positiveInt(a, next());
    else if (a === "--producer-timeout-min") opts.producerTimeoutMs = positiveInt(a, next()) * 60_000;
    else if (a === "--review-timeout-min") opts.reviewTimeoutMs = positiveInt(a, next()) * 60_000;
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--no-pane-guard") opts.paneGuard = false;
    else if (a === "-h" || a === "--help") opts.help = true;
    else if (a.startsWith("-")) throw new Stop(`unknown option ${a}`);
    else if (opts.task) throw new Stop("give exactly one task file");
    else opts.task = a;
  }
  if (!opts.task && !opts.help) throw new Stop("usage: spartan-relay <spartan/tasks/NNNN-slug.md> [--producer <agent-or-pane>] [--dry-run]");
  return opts;
}

export function parseWorkspaceArgs(argv, cwd = process.cwd()) {
  let dir = null;
  let label = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--label") {
      if (i + 1 >= argv.length) throw new Stop("--label needs a value");
      label = argv[++i];
    } else if (a.startsWith("-")) throw new Stop(`unknown option ${a}`);
    else if (dir) throw new Stop("give at most one directory");
    else dir = a;
  }
  return { dir: path.resolve(cwd, dir || "."), label };
}

function workspace(argv) {
  const { dir, label } = parseWorkspaceArgs(argv);
  if (!fs.existsSync(dir)) throw new Stop(`${dir} does not exist`);
  let root = fs.realpathSync(dir);
  try {
    root = execFileSync("git", ["-C", root, "rev-parse", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    /* not a Git repository: use the folder itself */
  }
  openWorkspace(root, label || path.basename(root));
}

export function parseAgentNameArgs(argv) {
  const rest = [];
  for (const a of argv) {
    if (a.startsWith("-")) throw new Stop(`unknown option ${a}`);
    rest.push(a);
  }
  if (rest.length !== 2) throw new Stop("usage: spartan-relay agent-name <task> <role>");
  const [task, role] = rest;
  const taskNo = taskNumber(task);
  if (!taskNo) throw new Stop(`${task} does not name a task: give its four-digit number or its task file`);
  return { task, taskNo, role: requireRole(role) };
}

// Prints the one name a run will look for, so neither a human nor a cockpit has to build it.
// The repository is resolved exactly as a run resolves it, from the current directory, and a
// task file that a run from here would refuse is refused here too. A number alone needs no
// task folder, because the planner's session is named before its task file exists. Outside any
// repository there is no checkout to run in, so an existing task file stands for its own.
function agentName(argv) {
  const { task, taskNo, role } = parseAgentNameArgs(argv);
  const file = path.resolve(task);
  const given = fs.statSync(file, { throwIfNoEntry: false })?.isFile() ? file : null;
  let from = process.cwd();
  try {
    repoRoot(from);
  } catch (e) {
    stopIfSignalled(e);
    if (!given) throw new Stop(`${from} is not inside a Git repository; run this from the repository the task belongs to`);
    from = path.dirname(given);
  }
  const { code } = resolveRoots(from, { task: given, requireTasks: false });
  process.stdout.write(`${agentNames(herdrAdapter.namePrefix, code, taskNo).for(role)}\n`);
}

// Prints the operational root and nothing else, so a script can use the output as a path. A
// stop goes to stderr for the same reason: it must never be captured as one.
function opsRoot(argv) {
  try {
    if (argv.length) throw new Stop("usage: spartan-relay ops-root");
    process.stdout.write(`${resolveRoots(process.cwd()).ops}\n`);
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    process.stderr.write(`✋ ${e.message}\n`);
    process.exit(2);
  }
}

export function main(argv) {
  process.stdout.on("error", (e) => {
    if (e.code === "EPIPE") process.exit(0);
    throw e;
  });
  // The one thing an operator stop needs to read: the round the relay last dispatched. It
  // lives in this scope, which the run, the stop handler and the catch below already share,
  // rather than anywhere a third reader could reach it.
  let dispatch = null;
  try {
    if (argv[0] === "doctor") process.exit(doctor() ? 0 : 1);
    if (argv[0] === "workspace") return workspace(argv.slice(1));
    if (argv[0] === "agent-name") return agentName(argv.slice(1));
    if (argv[0] === "ops-root") return opsRoot(argv.slice(1));
    if (argv[0] === "setup") process.exit(setup({ yes: argv.includes("--yes") }) ? 0 : 1);
    const opts = parseArgs(argv);
    if (opts.help) {
      process.stdout.write(`${USAGE}\n`);
      return;
    }
    installStopHandler(() => dispatch); // for a stop with no child in flight to carry it
    run(opts, herdrAdapter, (d) => {
      dispatch = d;
    });
  } catch (e) {
    // A stop the failing call carried: the signal went to the whole foreground process group,
    // so the child the round was blocked in died of it and said so, synchronously, in the
    // same turn. This is checked before the Stop below because the failure that stop caused
    // arrives as an ordinary Stop, and reporting it would hide the stop behind a defect
    // nobody hit.
    const signal = stopSignalOf(e);
    if (signal) {
      log(`${STOP_MARKER} ${stopMessage(signal, dispatch)}`);
      process.exit(STOP_EXIT);
    }
    if (e instanceof Stop) {
      log(`${e.ok ? "■" : "✋"} ${e.message}`);
      process.exit(e.ok ? 0 : 2);
    }
    throw e;
  }
}
