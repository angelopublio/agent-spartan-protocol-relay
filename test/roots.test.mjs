// Which folders a run works in: the setting, the stops around it, and the commands that answer
// from the same resolver. Every repository here is temporary.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Stop } from "../src/core/errors.mjs";
import { insideCode, resolveRoots, sessionMismatch } from "../src/core/roots.mjs";
import { agentNames } from "../src/core/names.mjs";

const BIN = fileURLToPath(new URL("../bin/spartan-relay.mjs", import.meta.url));
const git = (dir, ...args) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function repository(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init");
  git(dir, "commit", "--allow-empty", "-m", "start");
  return dir;
}

function taskIn(root, name = "0042-x.md") {
  const dir = path.join(root, "spartan", "tasks");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, "");
  return file;
}

// A code repository, and a private repository with one project folder in it.
function withRepositories(body) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "spartan-relay-roots-")));
  try {
    const code = repository(path.join(dir, "code"));
    const private_ = repository(path.join(dir, "private"));
    const ops = path.join(private_, "project");
    fs.mkdirSync(ops);
    body({ dir, code, private_, ops, set: (value) => git(code, "config", "--local", "spartan.opsRoot", value) });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const cli = (cwd, ...args) => spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: "utf8" });

test("without a setting the checkout is the operational root once it has a task folder", () => {
  withRepositories(({ code }) => {
    assert.throws(() => resolveRoots(code), (e) => e instanceof Stop && /git config --local spartan\.opsRoot <absolute path>/.test(e.message));
    const task = taskIn(code);
    const roots = resolveRoots(path.dirname(task), { task });
    assert.deepEqual(roots, { code, codeReal: code, ops: code, configured: false, external: false, task });
    assert.equal(insideCode(roots, ".spartan-relay"), ".spartan-relay");
  });
});

test("a configured folder is the operational root, before its first task exists and through a link", () => {
  withRepositories(({ dir, code, ops, set }) => {
    set(ops);
    const roots = resolveRoots(code);
    assert.equal(roots.ops, ops);
    assert.equal(roots.external, true);
    assert.equal(insideCode(roots, ".spartan-relay"), null);

    const link = path.join(dir, "link");
    fs.symlinkSync(ops, link);
    set(link);
    const task = taskIn(ops);
    assert.equal(resolveRoots(code, { task: path.join(link, "spartan", "tasks", "0042-x.md") }).task, task);
    assert.equal(resolveRoots(code).ops, ops);

    // Naming the checkout itself is configured, but not external.
    set(code);
    assert.deepEqual([resolveRoots(code).configured, resolveRoots(code).external], [true, false]);
  });
});

test("a linked worktree inherits the setting and stays the code root", () => {
  withRepositories(({ dir, code, ops, set }) => {
    set(ops);
    const worktree = path.join(dir, "worktree");
    git(code, "worktree", "add", worktree);
    const roots = resolveRoots(worktree);
    assert.equal(roots.codeReal, worktree);
    assert.equal(roots.ops, ops);
  });
});

test("only the repository's own configuration is read", () => {
  withRepositories(({ dir, code, ops }) => {
    taskIn(code);
    const home = path.join(dir, "home");
    fs.mkdirSync(home);
    fs.writeFileSync(path.join(home, ".gitconfig"), `[spartan]\n\topsRoot = ${ops}\n`);
    const res = spawnSync(process.execPath, [BIN, "ops-root"], { cwd: code, encoding: "utf8", env: { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig") } });
    assert.equal(res.stdout, `${code}\n`);
  });
});

test("ops-root prints one path, and a setting that is not valid never falls back to the checkout", () => {
  withRepositories(({ dir, code, private_, ops, set }) => {
    const missing = cli(code, "ops-root");
    assert.deepEqual([missing.status, missing.stdout], [2, ""]);
    assert.match(missing.stderr, /spartan\.opsRoot is not set/);

    taskIn(code); // the checkout could answer, and must not
    assert.deepEqual([cli(code, "ops-root").status, cli(code, "ops-root").stdout], [0, `${code}\n`]);
    set(ops);
    assert.deepEqual([cli(code, "ops-root").status, cli(code, "ops-root").stdout], [0, `${ops}\n`]);

    const plain = path.join(dir, "plain");
    fs.mkdirSync(plain);
    const file = path.join(private_, "file");
    fs.writeFileSync(file, "");
    for (const [value, says] of [
      [path.join(dir, "absent"), /not an existing folder/],
      [file, /not an existing folder/],
      [plain, /not inside a Git work tree/],
      [path.join(private_, ".git"), /not inside a Git work tree/],
      ["../private/project", /not an absolute path/],
      ["", /not an absolute path/],
    ]) {
      set(value);
      const res = cli(code, "ops-root");
      assert.deepEqual([res.status, res.stdout], [2, ""], value);
      assert.match(res.stderr, says);
    }
    set(ops);
    git(code, "config", "--local", "--add", "spartan.opsRoot", private_);
    const two = cli(code, "ops-root");
    assert.deepEqual([two.status, two.stdout], [2, ""]);
    assert.match(two.stderr, /has 2 values/);

    assert.equal(cli(dir, "ops-root").status, 2);
    assert.equal(cli(code, "ops-root", "extra").status, 2);
  });
});

test("a task has to sit directly in the operational root's task folder", () => {
  withRepositories(({ dir, code, private_, ops, set }) => {
    const mine = taskIn(ops);
    const local = taskIn(code);
    // Nothing configured: a task of another repository gets its own message.
    assert.throws(() => resolveRoots(code, { task: mine }), /belongs to the Git repository .*private, not to .*code/);

    set(ops);
    assert.equal(resolveRoots(code, { task: mine }).task, mine);
    const nested = path.join(ops, "spartan", "tasks", "old", "0042-x.md");
    fs.mkdirSync(path.dirname(nested));
    fs.writeFileSync(nested, "");
    const outside = path.join(dir, "0042-out.md");
    fs.writeFileSync(outside, "");
    const link = path.join(ops, "spartan", "tasks", "0043-link.md");
    fs.symlinkSync(outside, link);
    for (const task of [local, nested, link, taskIn(private_)]) assert.throws(() => resolveRoots(code, { task }), /is not directly under/, task);
  });
});

test("agent-name answers for the checkout it runs in, and refuses a task a run would refuse", () => {
  withRepositories(({ dir, code, ops, set }) => {
    // The planner is named before any task folder exists.
    assert.equal(cli(code, "agent-name", "0042", "owner").stdout, `${agentNames("sp", code, "0042").for("owner")}\n`);

    const task = taskIn(ops);
    assert.equal(cli(code, "agent-name", task, "owner").status, 2);
    set(ops);
    const worktree = path.join(dir, "worktree");
    git(code, "worktree", "add", worktree);
    const name = agentNames("sp", worktree, "0042").for("owner");
    assert.equal(cli(worktree, "agent-name", task, "owner").stdout, `${name}\n`);
    assert.equal(cli(worktree, "agent-name", "0042", "owner").stdout, `${name}\n`);

    set(path.join(dir, "absent"));
    const invalid = cli(code, "agent-name", "0042", "owner");
    assert.equal(invalid.status, 2);
    assert.match(invalid.stdout, /not an existing folder/);
  });
});

test("a session belongs to the checkout only when every folder it reports has it as Git top level", () => {
  withRepositories(({ code, private_ }) => {
    const sub = path.join(code, "src");
    fs.mkdirSync(sub);
    const nested = repository(path.join(code, "vendor", "nested"));
    assert.equal(sessionMismatch({ cwd: code, foreground_cwd: sub }, code), null);
    assert.equal(sessionMismatch({ foreground_cwd: sub }, code), null);
    assert.match(sessionMismatch({}, code), /no working directory/);
    assert.match(sessionMismatch({ cwd: nested }, code), /nested/);
    assert.match(sessionMismatch({ cwd: code, foreground_cwd: private_ }, code), /private/);
    assert.match(sessionMismatch({ cwd: path.join(code, "gone") }, code), /gone/);
  });
});
