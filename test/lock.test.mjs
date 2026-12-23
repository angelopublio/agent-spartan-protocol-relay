// The run lock as a file: one creator, one taker, and nobody else's lock ever touched.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Stop } from "../src/core/errors.mjs";
import { createLock, describeLock, lockPath, processAlive, readLock, refuseLiveLock, takeOverLock } from "../src/core/lock.mjs";
import { SETTLE_MS, agentState } from "../src/adapters/herdr/adapter.mjs";

const LOCK_MODULE = fileURLToPath(new URL("../src/core/lock.mjs", import.meta.url));
const OWNER = { opsRoot: "/ops", taskNo: "0042", task: "spartan/tasks/0042-x.md", codeRoot: "/code" };
const ROUND = { id: "HX-003", role: "implementer", readOnly: false, persists: false, capture: null, agent: "sp-a", pane: "w1:p7" };

function withDir(body) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "spartan-relay-lock-")));
  const clean = () => fs.rmSync(dir, { recursive: true, force: true });
  let result;
  try {
    result = body(dir);
  } catch (e) {
    clean();
    throw e;
  }
  return result instanceof Promise ? result.finally(clean) : clean();
}

test("the lock lives in the common Git directory and is keyed by operational root and task", () => {
  withDir((dir) => {
    const git = (...args) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { stdio: "ignore" });
    git("init");
    git("commit", "--allow-empty", "-m", "start");
    git("worktree", "add", path.join(dir, "tree"));
    fs.mkdirSync(path.join(dir, "a"));
    fs.mkdirSync(path.join(dir, "b"));
    const locks = path.join(dir, ".git", "spartan-relay", "locks");
    const paths = [lockPath(path.join(dir, "a"), "0042"), lockPath(path.join(dir, "b"), "0042"), lockPath(path.join(dir, "a"), "0043"), lockPath(path.join(dir, "tree"), "0042")];
    for (const p of paths) assert.equal(path.dirname(p), locks);
    assert.equal(new Set(paths).size, paths.length);
    assert.match(path.basename(paths[0]), /^[0-9a-f]{32}-0042\.json$/);
  });
});

test("a lock is created once, updated by its holder, and removed only by its holder", () => {
  withDir((dir) => {
    const file = path.join(dir, "locks", "k-0042.json");
    assert.equal(readLock(file), null);
    const lock = createLock(file, OWNER);
    assert.equal(createLock(file, OWNER), null);
    assert.deepEqual([readLock(file).pid, readLock(file).codeRoot, readLock(file).round], [process.pid, "/code", null]);

    lock.setRound(ROUND);
    assert.deepEqual(readLock(file).round, ROUND);
    assert.match(describeLock(readLock(file), file), /\/code .*running.*HX-003 is out with sp-a in pane w1:p7/);
    lock.setRound(null);
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ["k-0042.json"]); // no temporary file stays

    // Cleared by hand, and taken by another run: neither its record nor its removal is ours.
    fs.rmSync(file);
    assert.throws(() => lock.setRound(ROUND), /was removed or replaced/);
    assert.equal(lock.round, null); // nothing of this run's stays behind to be reported
    const other = createLock(file, { ...OWNER, codeRoot: "/other" });
    const bytes = fs.readFileSync(file, "utf8");
    assert.throws(() => lock.setRound(ROUND), /was removed or replaced/);
    lock.release();
    assert.equal(fs.readFileSync(file, "utf8"), bytes);
    other.release();
    assert.equal(fs.existsSync(file), false);
  });
});

test("a lock on a file system without hard links names the cause, and any other failure stays as it is", () => {
  withDir((dir) => {
    const file = path.join(dir, "k-0042.json");
    const link = fs.linkSync;
    const failing = (code) => {
      fs.linkSync = () => {
        throw Object.assign(new Error(`${code}: raw failure, link`), { code });
      };
      try {
        createLock(file, OWNER);
      } catch (e) {
        return e;
      } finally {
        fs.linkSync = link;
      }
      throw new Error("the lock was created");
    };
    for (const code of ["ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EPERM"]) {
      const e = failing(code);
      assert.ok(e instanceof Stop);
      assert.ok(e.message.includes(`could not create the run lock ${file}: its file system has no hard links (${code}), as on ExFAT and FAT`), e.message);
      assert.match(e.message, /Keep the repository that holds the operational root on a disk that has them/);
      assert.doesNotMatch(e.message, /raw failure/);
      assert.deepEqual(fs.readdirSync(dir), []);
    }
    assert.equal(failing("EIO").message, `could not create the run lock ${file}: EIO: raw failure, link`);
    assert.deepEqual(fs.readdirSync(dir), []);
  });
});

test("a lock that cannot be understood stops the run and is left alone", () => {
  withDir((dir) => {
    const file = path.join(dir, "k-0042.json");
    for (const text of ["", "{", "{}", '{"token":"t","codeRoot":"/code","pid":0,"round":null}', '{"token":"t","codeRoot":"/code","pid":5,"round":{"id":"HX-003"}}']) {
      fs.writeFileSync(file, text);
      assert.throws(() => readLock(file), (e) => e instanceof Stop && e.message.includes(`delete ${file}`), text);
      assert.equal(fs.readFileSync(file, "utf8"), text);
    }
  });
});

test("a takeover replaces only the lock that was judged, and a guard left behind is named", () => {
  withDir((dir) => {
    const file = path.join(dir, "k-0042.json");
    createLock(file, OWNER);
    const judged = readLock(file);
    const taken = takeOverLock(file, judged, OWNER);
    assert.notEqual(readLock(file).token, judged.token);
    assert.throws(() => takeOverLock(file, judged, OWNER), /changed while this run was checking it/);
    assert.equal(fs.existsSync(`${file}.takeover`), false);

    fs.writeFileSync(`${file}.takeover`, "");
    const now = fs.readFileSync(file, "utf8");
    assert.throws(() => takeOverLock(file, readLock(file), OWNER), (e) => e.message.includes(`delete ${file}.takeover`));
    assert.equal(fs.readFileSync(file, "utf8"), now);
    taken.release();
  });
});

test("another checkout is refused whether or not its process lives, and this one while it does", () => {
  const gone = spawnSync(process.execPath, ["-e", ""]).pid;
  assert.deepEqual([processAlive(process.pid), processAlive(gone)], [true, false]);
  const lock = (over) => ({ ...OWNER, token: "t", pid: gone, startedAt: "2026-01-01", round: null, ...over });
  const at = { file: "/locks/k.json", codeReal: "/code" };
  assert.throws(() => refuseLiveLock(lock({ codeRoot: "/other" }), at), /another checkout, \/other .*no longer running.*delete \/locks\/k\.json/);
  assert.throws(() => refuseLiveLock(lock({ codeRoot: "/other", pid: process.pid }), at), /another checkout, \/other .*still running/);
  assert.throws(() => refuseLiveLock(lock({ pid: process.pid }), at), /this checkout, \/code .*delete \/locks\/k\.json/);
  assert.doesNotThrow(() => refuseLiveLock(lock(), at));
});

// Separate processes, released at once by a file they all wait for.
async function race(dir, count, body) {
  const start = path.join(dir, "start");
  const script = `
    import fs from "node:fs";
    import { createLock, readLock, takeOverLock } from ${JSON.stringify(LOCK_MODULE)};
    const owner = ${JSON.stringify(OWNER)};
    process.stdout.write("ready\\n");
    while (!fs.existsSync(${JSON.stringify(start)})) {}
    ${body}
  `;
  const runs = Array.from({ length: count }, () => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    let ready;
    const isReady = new Promise((resolve) => (ready = resolve));
    child.stdout.on("data", (d) => {
      out += d;
      ready();
    });
    return { isReady, done: new Promise((resolve) => child.on("close", () => resolve(out.replace("ready\n", "").trim()))) };
  });
  await Promise.all(runs.map((r) => r.isReady));
  fs.writeFileSync(start, "");
  const results = await Promise.all(runs.map((r) => r.done));
  fs.rmSync(start);
  return results;
}

test("of several runs that create or take over one lock at once, exactly one wins", () =>
  withDir(async (dir) => {
    for (let i = 0; i < 5; i++) {
      const file = path.join(dir, `k-${i}.json`);
      const created = await race(dir, 6, `process.stdout.write(createLock(${JSON.stringify(file)}, owner) ? "won" : "lost");`);
      assert.deepEqual([...created].sort(), ["lost", "lost", "lost", "lost", "lost", "won"]);

      const abandoned = JSON.stringify(readLock(file));
      const taken = await race(dir, 6, `try { takeOverLock(${JSON.stringify(file)}, ${abandoned}, owner); process.stdout.write("won"); } catch (e) { process.stdout.write(e.constructor.name); }`);
      assert.deepEqual([...taken].sort(), ["Stop", "Stop", "Stop", "Stop", "Stop", "won"]);
      assert.equal(fs.existsSync(`${file}.takeover`), false);
    }
  }));

test("an agent is out of the way only when it is gone, or finished at both ends of the settling time", () => {
  const round = { agent: "sp-a", pane: "w1:p7" };
  const waits = [];
  const seen = (...lists) => agentState(round, { list: () => (lists.length > 1 ? lists.shift() : lists[0]), wait: (ms) => waits.push(ms) });
  const at = (agent_status, over = {}) => ({ name: "sp-a", pane_id: "w1:p7", agent_status, ...over });

  assert.equal(seen([]), "gone");
  assert.equal(seen([at("working", { name: "sp-b", pane_id: "w1:p8" })]), "gone");
  for (const status of ["working", "blocked", "unknown"]) assert.equal(seen([at(status)]), status);
  assert.equal(seen([at(undefined)]), "unknown");
  assert.deepEqual(waits, []); // nothing above needed a second look

  assert.equal(seen([at("idle")], [at("done")]), "settled");
  assert.equal(seen([at("idle")], [at("working")]), "working");
  assert.equal(seen([at("done")], []), "gone");
  assert.deepEqual(waits, [SETTLE_MS, SETTLE_MS, SETTLE_MS]);

  // Known by its pane alone, and never settled while anything it matches is busy.
  assert.equal(seen([at("working", { name: "renamed" })]), "working");
  assert.equal(seen([at("idle"), at("working", { name: "other" })]), "working");
});
