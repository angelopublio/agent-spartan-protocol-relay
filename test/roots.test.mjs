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
import { insideCode, operationalRoot, resolveRoots, sessionMismatch } from "../src/core/roots.mjs";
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

// `ops-root` in a checkout: the folder it prints, or what it says when it stops. A stop prints
// nothing on stdout, where a script would read a folder.
function opsRootIn(cwd) {
  const res = cli(cwd, "ops-root");
  if (res.status === 0) return res.stdout.replace(/\n$/, "");
  assert.deepEqual([res.status, res.stdout], [2, ""], res.stderr);
  return res.stderr;
}
const agents = (dir, ...lines) => fs.writeFileSync(path.join(dir, "AGENTS.md"), ["# R", "", "## Spartan tasks", "", ...lines, "", "## Other", "", "Storage: other", ""].join("\n"));
const SET = "git config --local spartan.opsRoot <absolute path>";
const UNSET = "git config --local --unset-all spartan.opsRoot";

// Every folder the tasks can be in, and the two things that say so. The checkout always has a
// `spartan/tasks/` of its own, so an answer that fell back to it would show.
function withStorage(body) {
  withRepositories(({ dir, code, private_, ops, set }) => {
    taskIn(code);
    const sub = path.join(code, "packages", "part");
    fs.mkdirSync(sub, { recursive: true });
    const tree = path.join(dir, "tree");
    git(code, "worktree", "add", tree);
    // The commands a message names, run as a human would run them.
    const run = (command, value) => execFileSync("sh", ["-c", command.replace("<absolute path>", `'${value}'`)], { cwd: code });
    const reset = (line, value = null) => {
      spawnSync("git", ["-C", code, "config", "--local", "--unset-all", "spartan.opsRoot"]);
      if (value !== null) set(value);
      agents(code, ...(line === null ? [] : [line]));
    };
    body({ dir, code, private_, ops, sub, tree, set, run, reset });
  });
}

test("AGENTS.md and the setting together say where the tasks are", () => {
  withStorage(({ code, ops, sub, tree, reset }) => {
    for (const [line, value, want, storage] of [
      ["Storage: external", ops, ops, "external"],
      ["Storage: repository", null, code, "repository"],
      [null, null, code, null],
      [null, ops, ops, null],
      [null, sub, sub, null],
      [null, tree, tree, null],
    ]) {
      reset(line, value);
      assert.equal(opsRootIn(code), want);
      const { ops: found, configured } = resolveRoots(code);
      assert.deepEqual([found, configured], [want, value !== null]);
      assert.deepEqual(operationalRoot(code), { ops: want, configured: value !== null, storage });
    }

    // Without the section, and without the file.
    reset(null);
    for (const change of [() => fs.writeFileSync(path.join(code, "AGENTS.md"), "# R\n\nStorage: external\n"), () => fs.rmSync(path.join(code, "AGENTS.md"))]) {
      change();
      assert.equal(operationalRoot(code).storage, null);
      assert.equal(opsRootIn(code), code);
    }
  });
});

test("a run, ops-root and agent-name stop when AGENTS.md and the setting do not agree", () => {
  withStorage(({ dir, code, ops, sub, tree, set, run, reset }) => {
    const stops = (says) => {
      const told = opsRootIn(code);
      assert.match(told, says);
      assert.throws(() => resolveRoots(code), (e) => e instanceof Stop && says.test(e.message));
      assert.throws(() => resolveRoots(code, { task: path.join(code, "spartan", "tasks", "0042-x.md") }), (e) => e instanceof Stop && says.test(e.message));
      return told;
    };

    // `external` with nothing set, as on a new machine.
    reset("Storage: external");
    const unset = stops(/"Storage: external", and spartan\.opsRoot is not set/);
    assert.ok(unset.includes(SET) && !unset.includes(code), unset);
    assert.equal(cli(code, "agent-name", "0042", "planner").status, 2);
    run(SET, ops);
    assert.equal(opsRootIn(code), ops);

    // `external` with a folder of this same repository.
    for (const folder of [sub, tree, code]) {
      reset("Storage: external", folder);
      const same = stops(/belongs to this same repository/);
      assert.ok(same.includes(`"${folder}"`) && same.includes("remove the Storage line") && same.includes(SET), same);
      agents(code);
      assert.equal(opsRootIn(code), folder);
      agents(code, "Storage: external");
      run(SET, ops);
      assert.equal(opsRootIn(code), ops);
    }

    // `repository` with any value, valid or not.
    const absent = path.join(dir, "absent");
    for (const value of [ops, sub, absent, "relative", ""]) {
      reset("Storage: repository", value);
      const both = stops(/"Storage: repository", and spartan\.opsRoot is ".*": the two disagree/);
      assert.ok(both.includes(`is "${value}"`) && both.includes(UNSET) && !both.includes(SET), both);
      run(UNSET);
      assert.equal(opsRootIn(code), code);
    }
    reset("Storage: repository", ops);
    git(code, "config", "--local", "--add", "spartan.opsRoot", sub);
    stops(/the two disagree/);
    run(UNSET);
    assert.equal(opsRootIn(code), code);
    // The other way out: keep the folder and correct AGENTS.md.
    reset("Storage: repository", ops);
    agents(code, "Storage: external");
    assert.equal(opsRootIn(code), ops);
    reset("Storage: repository", sub);
    agents(code);
    assert.equal(opsRootIn(code), sub);
    // With a folder that does not exist, that way leads on to a valid one.
    reset("Storage: external", absent);
    stops(/not an existing folder.*Set one valid folder/);
    set(ops);
    assert.equal(opsRootIn(code), ops);
  });
});

test("a Storage value that is neither of the two stops, and every way out it names leads out", () => {
  withStorage(({ code, ops, sub, tree, run, reset }) => {
    for (const value of [null, ops]) {
      for (const [line, shown] of [["Storage: elsewhere", "elsewhere"], ["Storage:", "Storage:"], ["Storage", "Storage"], ["Storage: external.", "external."], ["Storage external", "Storage external"], ["Storage = external", "Storage = external"], ["Storage: external\nStorage: external", "and"], ["Storage: external\n- Storage: repository", "repository"]]) {
        reset(line, value);
        const told = opsRootIn(code);
        assert.match(told, /under ## Spartan tasks, and it needs one line with one of two values/, line);
        assert.ok(told.includes(shown) && !told.includes(code), told);
      }
      const told = opsRootIn(code);
      for (const way of ['"Storage: external"', '"Storage: repository"', "no Storage line", SET, UNSET]) assert.ok(told.includes(way), told);

      agents(code, "Storage: external");
      run(SET, ops);
      assert.equal(opsRootIn(code), ops);
      agents(code, "Storage: repository");
      run(UNSET);
      assert.equal(opsRootIn(code), code);
      for (const folder of [sub, tree]) {
        agents(code);
        run(SET, folder);
        assert.equal(opsRootIn(code), folder);
      }
    }
  });
});

test("a Storage line is read in the spellings Markdown gives it, and only in its section", () => {
  withStorage(({ code, reset }) => {
    reset(null);
    const says = (...lines) => {
      agents(code, ...lines);
      return operationalRoot(code).storage;
    };
    for (const line of ["Storage: repository", "storage:repository", "- Storage: Repository", "* **Storage:** repository", "+ **Storage**: `repository`", "`Storage: repository`", "  Storage : REPOSITORY  ", "Storage: repository\r"]) assert.equal(says(line), "repository", line);
    for (const line of ["The storage: external", "Storages: external", "<!-- Storage: external -->", "| Commit | ask | ask |"]) assert.equal(says(line), null, line);
    for (const heading of ["## Spartan tasks  ", "## spartan tasks", "## Spartan tasks ##"]) {
      fs.writeFileSync(path.join(code, "AGENTS.md"), `${heading}\nStorage: repository\n`);
      assert.equal(operationalRoot(code).storage, "repository", heading);
    }
    fs.writeFileSync(path.join(code, "AGENTS.md"), "## Spartan tasks\n\n### Where\n\nStorage: repository\n\n# Next\n\nStorage: external\n");
    assert.equal(operationalRoot(code).storage, "repository");
  });
});

test("with Storage: repository no message advises a folder that would disagree with it", () => {
  withStorage(({ code, ops, sub, reset }) => {
    reset("Storage: repository");
    const refused = (task) => {
      let message = null;
      assert.throws(() => resolveRoots(code, { task }), (e) => e instanceof Stop && Boolean((message = e.message)));
      assert.ok(!message.includes("git config"), message);
      return message;
    };
    assert.match(refused(taskIn(ops)), /belongs to the Git repository .*private, not to .*Storage: repository/);
    assert.match(refused(taskIn(sub)), /is not directly under .*Name a task there$/);
    fs.rmSync(path.join(code, "spartan"), { recursive: true });
    assert.match(refused(null), /has no spartan\/tasks\/ yet/);
    assert.match(opsRootIn(code), /has no spartan\/tasks\/ yet/);
    // The planner is still named before the first task exists.
    assert.equal(cli(code, "agent-name", "0042", "planner").status, 0);
  });
});

test("AGENTS.md is read in the worktree a command runs in, and the setting is shared", () => {
  withStorage(({ code, ops, tree, reset }) => {
    taskIn(tree);
    reset("Storage: external", ops);
    assert.deepEqual([operationalRoot(code).storage, operationalRoot(tree).storage], ["external", null]);
    assert.deepEqual([opsRootIn(code), opsRootIn(tree)], [ops, ops]);
    reset("Storage: external");
    assert.match(opsRootIn(code), /is not set/);
    assert.equal(opsRootIn(tree), tree);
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
    assert.equal(cli(code, "agent-name", "0042", "planner").stdout, `${agentNames("sp", code, "0042").for("planner")}\n`);

    const task = taskIn(ops);
    assert.equal(cli(code, "agent-name", task, "planner").status, 2);
    set(ops);
    const worktree = path.join(dir, "worktree");
    git(code, "worktree", "add", worktree);
    const name = agentNames("sp", worktree, "0042").for("planner");
    assert.equal(cli(worktree, "agent-name", task, "planner").stdout, `${name}\n`);
    assert.equal(cli(worktree, "agent-name", "0042", "planner").stdout, `${name}\n`);

    set(path.join(dir, "absent"));
    const invalid = cli(code, "agent-name", "0042", "planner");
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
