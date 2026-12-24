// The operator-stop path: the line a stop prints, the fact it is read from, the seam that
// carries the in-flight round into it, and the whole thing end to end under real signals.
//
// The end-to-end cases run the real binary against a stand-in for the `herdr` CLI, so the
// adapter, the relay and the command-line entry point are the ones that ship. A stand-in is
// enough because what the relay has to notice is not anything herdr does: it is that the
// signal which stopped the relay also killed the child process the round was blocked in.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Stop } from "../src/core/errors.mjs";
import { run } from "../src/core/relay.mjs";
import { STOP_EXIT, STOP_MARKER, STOP_SIGNALS, StoppedBySignal, installStopHandler, stopIfSignalled, stopMessage } from "../src/core/interrupt.mjs";
import { agentNames } from "../src/core/names.mjs";

const BIN = fileURLToPath(new URL("../bin/spartan-relay.mjs", import.meta.url));

const TASK = `---
status: active
task_type: implementation
next_role: implementer
next_handoff_id: HX-003
handoff_id: HX-002
current_role: implementer
---

# Task

## Next Handoff

\`\`\`text
Recommended execution (human decides):
- Host: Claude Code
- Role: implementer
- Handoff: HX-003
- Permission: writable
\`\`\`

\`\`\`text
Open \`spartan/tasks/0003-x.md\` (handoff HX-003).

Act as implementer. Apply the plan.
\`\`\`
`;

// A repository the relay accepts: a Git checkout, `.spartan-relay/` git-ignored so the
// captures cannot enter the tree, and one active task whose next round is writable.
function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spartan-relay-interrupt-"));
  execFileSync("git", ["-C", dir, "init"], { stdio: "ignore" });
  const repo = execFileSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  fs.writeFileSync(path.join(repo, ".gitignore"), ".spartan-relay/\n");
  fs.mkdirSync(path.join(repo, "spartan", "tasks"), { recursive: true });
  const task = path.join(repo, "spartan", "tasks", "0003-x.md");
  fs.writeFileSync(task, TASK);
  return { dir, repo, task };
}

const OPTS = (task) => ({
  task,
  cwd: path.dirname(task),
  producer: null,
  maxCycles: 3,
  producerTimeoutMs: 60_000,
  reviewTimeoutMs: 60_000,
  dryRun: false,
  help: false,
});

const PRODUCER = { name: "sp-test-0003-producer", pane: "w1:p7", host: "Claude Code", owned: true, role: "implementer" };

test("the stop line says the relay stopped, which handoff is outstanding, where the agent still works, and how to resume", () => {
  const line = stopMessage("SIGINT", {
    id: "HX-003",
    doing: "the implementer round",
    name: "sp-9kq2-0003-producer",
    pane: "w1:p7",
    rel: "spartan/tasks/0003-x.md",
  });
  assert.match(line, /stopped by SIGINT/);
  assert.match(line, /the relay stopped, not the agent/);
  assert.match(line, /HX-003 is still the outstanding handoff/);
  assert.match(line, /sp-9kq2-0003-producer is running the implementer round in pane w1:p7/);
  assert.match(line, /was not signalled/);
  assert.match(line, /run the same command again to resume spartan\/tasks\/0003-x\.md from the task file/i);

  // Between rounds there is no agent to name, and the line must not invent one.
  const idle = stopMessage("SIGTERM", null);
  assert.match(idle, /stopped by SIGTERM/);
  assert.match(idle, /no agent was signalled/);
  assert.doesNotMatch(idle, /pane|outstanding handoff/);
});

// The fact the whole mechanism rests on, taken from a real child process killed by a real
// signal rather than from a hand-made error object: `execFileSync` reports which signal it
// was, in the same turn, so the relay never has to wait for the event loop to find out.
test("a child killed by a stop signal is classified from the failure itself, synchronously", () => {
  for (const signal of STOP_SIGNALS) {
    assert.throws(
      () => {
        try {
          execFileSync("/bin/sh", ["-c", `kill -${signal.slice(3)} $$`], { stdio: "ignore" });
        } catch (e) {
          assert.equal(e.signal, signal); // what execFileSync hands over
          stopIfSignalled(e);
          throw new Error("the killed child was not classified as a stop");
        }
        throw new Error("the child did not die");
      },
      (e) => e instanceof StoppedBySignal && e.signal === signal,
    );
  }

  // Anything else is left exactly as it was, including a child that simply failed.
  assert.doesNotThrow(() => stopIfSignalled(new Stop("an ordinary failure")));
  assert.doesNotThrow(() => stopIfSignalled({ status: 1, signal: null }));
  assert.doesNotThrow(() => stopIfSignalled({ signal: "SIGUSR1" }));
  assert.doesNotThrow(() => stopIfSignalled(undefined));
});

test("the stop handler reads the round in flight when the signal arrives, not when it is installed", () => {
  const written = [];
  const exits = [];
  const listeners = new Map();
  let dispatch = null;
  installStopHandler(() => dispatch, {
    on: (signal, handler) => listeners.set(signal, handler),
    off: (signal) => listeners.delete(signal),
    exit: (code) => exits.push(code),
    write: (line) => written.push(line),
  });
  assert.deepEqual([...listeners.keys()], STOP_SIGNALS);

  dispatch = { id: "HX-007", doing: "the plan review", name: "sp-9kq2-0003-reviewer", pane: "w1:p4", rel: "spartan/tasks/0003-x.md" };
  listeners.get("SIGTERM")("SIGTERM");

  assert.equal(written.length, 1);
  assert.match(written[0], new RegExp(`^${STOP_MARKER} stopped by SIGTERM: `));
  assert.match(written[0], /HX-007 is still the outstanding handoff — sp-9kq2-0003-reviewer is running the plan review in pane w1:p4/);
  assert.deepEqual(exits, [STOP_EXIT]);

  // Both listeners are gone before the line is written, so a second signal arriving while the
  // handler runs takes Node's default disposition and ends the process at once.
  assert.deepEqual([...listeners.keys()], []);
});

// The seam. A stop can only name the agent that is still working if the run publishes each
// round before its prompt goes out and withdraws it as soon as the round is back.
test("run publishes the round it dispatches and withdraws it when the agent is done", () => {
  const { dir, task } = fixture();
  const xdg = process.env.XDG_CONFIG_HOME;
  const out = process.stdout.write;
  process.env.XDG_CONFIG_HOME = dir; // no machine-wide hosts.json may reach this run
  process.stdout.write = () => true;
  try {
    const adapter = (runPrompt) => ({
      namePrefix: "sp",
      requireEnvironment() {},
      describeLaunch: () => "",
      confirm: () => ({ state: "live" }),
      findProducer: () => ({ ...PRODUCER }),
      startAgent() {
        throw new Error("the live producer should have been reused");
      },
      runPrompt,
      readOutput: () => "",
      release() {},
    });

    // A round the agent finishes: published, then withdrawn, so a stop between rounds names
    // no pane. The run then stops because the task file still holds the same handoff.
    let published = [];
    assert.throws(() => run(OPTS(task), adapter(() => {}), (d) => published.push(d)), Stop);
    assert.equal(published.length, 2);
    assert.deepEqual(published[0], {
      id: "HX-003",
      doing: "the implementer round",
      name: PRODUCER.name,
      pane: PRODUCER.pane,
      rel: path.join("spartan", "tasks", "0003-x.md"),
    });
    assert.equal(published[1], null);
    // And what was published is enough to build the whole stop line.
    assert.match(stopMessage("SIGINT", published[0]), /HX-003 is still the outstanding handoff — sp-test-0003-producer is running the implementer round in pane w1:p7/);

    // A round that fails stays published. The signal that stops the relay kills the child
    // process the round is blocked in, so the round fails first; withdrawing it there would
    // leave the stop with no agent to name in the one case it exists for.
    published = [];
    assert.throws(
      () =>
        run(
          OPTS(task),
          adapter(() => {
            assert.deepEqual(published, [published[0]]); // published before the prompt, not after
            throw new Stop("prompting failed");
          }),
          (d) => published.push(d),
        ),
      /prompting failed/,
    );
    assert.equal(published.length, 1);
    assert.match(stopMessage("SIGINT", published.at(-1)), /sp-test-0003-producer is running the implementer round in pane w1:p7/);
  } finally {
    process.stdout.write = out;
    if (xdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = xdg;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A stand-in for the herdr CLI, enough for one writable round. `block` leaves the prompt
// running in the foreground, which is where a stop usually lands; `settle` answers the prompt
// at once, which leaves the relay in the ten-second wait it gives a finished round. It logs
// every call it is given, so a test can say what the relay did and did not ask herdr to do.
function fakeHerdr(dir, { producer, repo, mode }) {
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin, { recursive: true });
  const log = path.join(dir, "herdr-calls.log");
  const ready = path.join(dir, "ready");
  fs.writeFileSync(
    path.join(bin, "herdr"),
    `#!/bin/sh
echo "$@" >> ${JSON.stringify(log)}
case "$1 $2" in
  "api snapshot")
    printf '{"result":{"snapshot":{"panes":[],"agents":[{"name":"%s","pane_id":"w1:p7","agent":"claude","cwd":"%s","workspace_id":"w1"}]}}}\\n' ${JSON.stringify(producer)} ${JSON.stringify(repo)}
    ;;
  "agent prompt")
    : > ${JSON.stringify(ready)}
    if [ ${JSON.stringify(mode)} = settle ]; then
      printf '{"result":{"agent":{"agent_status":"done"}}}\\n'
    else
      # \`exec\` so this process *is* the wait: the stop kills it, and the relay's own
      # execFileSync is told which signal did it.
      exec sleep 30
    fi
    ;;
  "agent get") printf '{"result":{"agent":{"agent_status":"done"}}}\\n' ;;
  *) printf '{}\\n' ;;
esac
`,
    { mode: 0o755 },
  );
  return { bin, log, ready };
}

// Replaces the relay's own signal handler with one that does nothing, leaving the failing
// call as the only thing that can report a stop.
function neuteredHandler(dir) {
  const wrapper = path.join(dir, "no-handler.mjs");
  fs.writeFileSync(
    wrapper,
    `const on = process.on.bind(process);
process.on = (signal, handler) => (${JSON.stringify(STOP_SIGNALS)}.includes(signal) ? on(signal, () => {}) : on(signal, handler));
await import(${JSON.stringify(BIN)});
`,
  );
  return wrapper;
}

// Starts the real binary on the fixture, in its own process group so one signal reaches the
// child the round is blocked in, exactly as `C-c` in the relay pane does.
function startRun({ dir, repo, task, mode = "block", entry = BIN }) {
  const producer = agentNames("sp", repo, "0003").for("implementer");
  const fake = fakeHerdr(dir, { producer, repo, mode });
  const child = spawn(process.execPath, [entry, task], {
    cwd: repo,
    detached: true,
    env: { ...process.env, PATH: `${fake.bin}:${process.env.PATH}`, HERDR_ENV: "1", HERDR_PANE_ID: undefined, XDG_CONFIG_HOME: dir },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const out = { stdout: "", stderr: "" };
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (d) => (out.stdout += d));
  child.stderr.on("data", (d) => (out.stderr += d));
  const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
  return { child, out, exited, producer, ...fake };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// The prompt has reached the stand-in, so the process that must take the signal is running.
async function untilPrompted(runner) {
  for (let left = 30_000; left > 0; left -= 50) {
    if (fs.existsSync(runner.ready)) return;
    if (runner.child.exitCode !== null) break; // it ended without ever dispatching a round
    await wait(50);
  }
  throw new Error(`the run never dispatched a round: ${runner.out.stdout}${runner.out.stderr}`);
}

function assertStopped(runner, ended, signal) {
  const { stdout, stderr } = runner.out;
  const where = `: ${stdout}${stderr}`;
  assert.equal(ended.signal, null, `the run was killed by ${ended.signal} instead of reporting its own stop${where}`);
  assert.equal(ended.code, STOP_EXIT, `expected exit ${STOP_EXIT}, got ${ended.code}${where}`);
  assert.match(stdout, new RegExp(`${STOP_MARKER} stopped by ${signal}: the relay stopped, not the agent\\.`));
  assert.match(stdout, /HX-003 is still the outstanding handoff/);
  assert.match(stdout, new RegExp(`${runner.producer} is running the implementer round in pane w1:p7 and was not signalled`));
  assert.match(stdout, /resume spartan\/tasks\/0003-x\.md from the task file/);
  assert.equal(stdout.match(new RegExp(STOP_MARKER, "g")).length, 1, `the stop was reported more than once${where}`);
  // The failure the stop caused must never be reported as one of the relay's own ends.
  assert.doesNotMatch(stdout, /✋/);
  assert.doesNotMatch(stdout, /herdr_failed/);
  // Nothing was done to the dispatched agent or its pane.
  const calls = fs.readFileSync(runner.log, "utf8");
  assert.doesNotMatch(calls, /pane close|agent stop|agent kill/);
}

for (const signal of STOP_SIGNALS) {
  test(`a run stopped by ${signal} mid-round reports the stop, not the failure the stop caused`, async () => {
    const fx = fixture();
    const runner = startRun(fx);
    try {
      await untilPrompted(runner);
      process.kill(-runner.child.pid, signal); // the pane's C-c: the whole foreground group
      assertStopped(runner, await runner.exited, signal);
      // The relay writes no task file and no capture, and a stop changes neither.
      assert.equal(fs.readFileSync(fx.task, "utf8"), TASK);
      assert.equal(fs.existsSync(path.join(fx.repo, ".spartan-relay")), false);
    } finally {
      try {
        process.kill(-runner.child.pid, "SIGKILL");
      } catch {
        /* already gone */
      }
      fs.rmSync(fx.dir, { recursive: true, force: true });
    }
  });
}

// The regression guard. An implementation that learns about the stop from a signal handler —
// by deferring its own exit a turn, or several, and betting the handler runs first — passes
// the cases above on some Node versions and fails them on others, because the order a
// pending signal and a queued callback run in is not a contract Node holds: Node 20 runs the
// callback first, Node 22 and 24 the signal. Here the relay's handler is replaced by one that
// does nothing, so the only thing that can report the stop is the failing call itself.
test("the stop is reported with no signal handler of the relay's own, so it cannot depend on the event loop", async () => {
  const fx = fixture();
  const runner = startRun({ ...fx, entry: neuteredHandler(fx.dir) });
  try {
    await untilPrompted(runner);
    process.kill(-runner.child.pid, "SIGINT");
    assertStopped(runner, await runner.exited, "SIGINT");
  } finally {
    try {
      process.kill(-runner.child.pid, "SIGKILL");
    } catch {
      /* already gone */
    }
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
});

// The relay also waits without an agent prompt in flight: ten seconds after every round it
// reads as finished, to be sure the reading holds. Those waits block in a child process too,
// so a stop that lands in one is reported the same way. A wait that parked this thread
// instead could neither die of the signal nor see it, and the stop would be lost entirely.
test("a run stopped while it waits for a round to settle reports the stop", async () => {
  const fx = fixture();
  const runner = startRun({ ...fx, mode: "settle" });
  try {
    await untilPrompted(runner);
    await wait(500); // the prompt is answered; the relay is now inside the settle wait
    process.kill(-runner.child.pid, "SIGINT");
    const ended = await runner.exited;
    assert.equal(ended.code, STOP_EXIT, `expected exit ${STOP_EXIT}, got ${ended.code}: ${runner.out.stdout}${runner.out.stderr}`);
    assert.match(runner.out.stdout, new RegExp(`${STOP_MARKER} stopped by SIGINT: the relay stopped, not the agent\\.`));
    assert.doesNotMatch(runner.out.stdout, /✋/);
  } finally {
    try {
      process.kill(-runner.child.pid, "SIGKILL");
    } catch {
      /* already gone */
    }
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
});
