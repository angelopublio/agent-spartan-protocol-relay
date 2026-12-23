// What `doctor` says about task files that are not safe in a remote yet, and the commands the
// cockpit skill gives for committing and pushing them. Every repository here is temporary, and
// every remote is a bare repository beside it.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { skillFileRefs } from "../src/setup/environment.mjs";
import { taskFileRows } from "../src/setup/task-files.mjs";

const file = (relative) => fileURLToPath(new URL(`../${relative}`, import.meta.url));
const BIN = file("bin/spartan-relay.mjs");
const SKILL = fs.readFileSync(file("skills/spartan-relay-cockpit/SKILL.md"), "utf8");

// Nothing of this machine's Git configuration, and no variable of the blocks under test.
const ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
for (const name of ["OPS", "HEADREF", "REMOTE", "BRANCH"]) delete ENV[name];
const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env: ENV, stdio: ["ignore", "pipe", "pipe"] }).trim();

const ROOT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "spartan-relay-task-files-")));
after(() => fs.rmSync(ROOT, { recursive: true, force: true }));
let worlds = 0;
const folder = () => {
  const dir = path.join(ROOT, `w${worlds++}`);
  fs.mkdirSync(dir);
  return dir;
};
const put = (name, text = "x\n") => {
  fs.mkdirSync(path.dirname(name), { recursive: true });
  fs.writeFileSync(name, text);
  return name;
};
function repository(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-b", "main");
  return dir;
}
// A repository with one commit, pushed to a bare one beside it.
function pushed(dir) {
  repository(dir);
  put(path.join(dir, "README.md"));
  git(dir, "add", ".");
  git(dir, "commit", "-m", "start");
  git(dir, "init", "--bare", "-b", "main", `${dir}.git`);
  git(dir, "remote", "add", "origin", `${dir}.git`);
  git(dir, "push", "-u", "origin", "main");
  return dir;
}
const task = (ops, number, text) => put(path.join(ops, "spartan", "tasks", `${number}-x.md`), text);
const commit = (dir, message = "tasks") => {
  git(dir, "add", ".");
  git(dir, "commit", "-m", message);
};

const SAFE = "✔ Task files are committed and pushed";
const NO_REMOTE = "• The repository that holds the task files has no remote (they have no backup)";
const UNKNOWN = "• Could not check whether the task files are committed and pushed";
// The rows as `doctor` prints them.
const said = (ops) => taskFileRows(ops).map((r) => {
  assert.ok(r.ok === true || r.ok === null, "a task-file row never needs attention");
  return `${r.ok ? "✔" : "•"} ${r.label}${r.hint ? ` (${r.hint})` : ""}`;
});

// Every file of a folder, `.git` included, with what it holds.
function snapshot(dir) {
  const files = {};
  for (const name of fs.readdirSync(dir, { recursive: true }).sort()) {
    const full = path.join(dir, name);
    if (fs.statSync(full).isFile()) files[name] = crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex");
  }
  return files;
}

for (const [layout, inside] of [["the code repository", true], ["another repository", false]]) {
  test(`doctor tells apart what is left behind when the tasks are in ${layout}`, () => {
    const repo = pushed(path.join(folder(), "repo"));
    const ops = inside ? repo : path.join(repo, "project");
    fs.mkdirSync(ops, { recursive: true });
    // Another project's files, in every state, are never this project's rows.
    const other = path.join(repo, "project-b");
    task(other, "0100");
    commit(repo, "another project, never pushed");
    task(other, "0101");
    git(repo, "add", ".");
    task(other, "0102");
    assert.deepEqual(said(ops), []);

    task(ops, "0001");
    assert.deepEqual(said(ops), ["• Task files not committed: 0001-x.md"]);
    git(ops, "add", "--", "spartan");
    assert.deepEqual(said(ops), ["• Task files not committed: 0001-x.md"]);
    git(ops, "commit", "-m", "task", "--", "spartan");
    assert.deepEqual(said(ops), ["• Task files committed but not pushed: 0001-x.md (as this checkout last knew the remote)"]);
    git(repo, "push");
    assert.deepEqual(said(ops), [SAFE]);

    // On a branch no remote has, a pushed commit still counts as pushed.
    git(repo, "checkout", "-b", "local");
    assert.deepEqual(said(ops), [SAFE]);

    task(ops, "0001", "changed\n");
    for (const number of ["0002", "0003", "0004", "0005"]) task(ops, number);
    put(path.join(ops, "spartan", "tasks", "old", "0009-x.md")); // only the files directly there
    put(path.join(ops, "spartan", "tasks", "notes.txt"));
    assert.deepEqual(said(ops), ["• Task files not committed: 0001-x.md, 0002-x.md, 0003-x.md and 2 more"]);
    git(ops, "add", "--", "spartan/tasks/0002-x.md");
    git(ops, "commit", "-m", "one", "--", "spartan/tasks/0002-x.md");
    put(path.join(repo, ".git", "info", "exclude"), "0005-x.md\n");
    assert.deepEqual(said(ops), [
      "• Task files not committed: 0001-x.md, 0003-x.md, 0004-x.md",
      "• Task files committed but not pushed: 0002-x.md (as this checkout last knew the remote)",
      "• Task files ignored by Git: 0005-x.md (they have no backup)",
    ]);
    git(repo, "remote", "remove", "origin");
    assert.deepEqual(said(ops), ["• Task files not committed: 0001-x.md, 0003-x.md, 0004-x.md", "• Task files ignored by Git: 0005-x.md (they have no backup)", NO_REMOTE]);

    // Ignored altogether, the repository's own state says nothing about them.
    const hidden = pushed(path.join(folder(), "repo"));
    put(path.join(hidden, ".git", "info", "exclude"), "spartan/\n");
    task(hidden, "0001");
    for (const remote of [true, false]) {
      if (!remote) git(hidden, "remote", "remove", "origin");
      assert.deepEqual(said(hidden), ["• Task files ignored by Git: 0001-x.md (they have no backup)"]);
    }
  });
}

test("a folder without tasks, a repository without a commit, and one Git cannot answer for do not break doctor", () => {
  const repo = repository(path.join(folder(), "repo"));
  assert.deepEqual(said(repo), []);
  fs.mkdirSync(path.join(repo, "spartan", "tasks"), { recursive: true });
  assert.deepEqual(said(repo), []);
  task(repo, "0001");
  assert.deepEqual(said(repo), ["• Task files not committed: 0001-x.md", NO_REMOTE]);
  git(repo, "remote", "add", "origin", path.join(repo, "..", "nowhere.git"));
  assert.deepEqual(said(repo), ["• Task files not committed: 0001-x.md"]);
  commit(repo);
  assert.deepEqual(said(repo), ["• Task files committed but not pushed: 0001-x.md (as this checkout last knew the remote)"]);

  const plain = folder();
  task(plain, "0001");
  assert.deepEqual(said(plain), [UNKNOWN]);
  // Git does not look behind a symbolic link, so nothing there may pass for committed.
  const linked = pushed(path.join(folder(), "repo"));
  fs.mkdirSync(path.join(linked, "spartan"));
  fs.symlinkSync(path.join(plain, "spartan", "tasks"), path.join(linked, "spartan", "tasks"));
  commit(linked);
  assert.deepEqual(said(linked), [UNKNOWN]);
});

// A code repository and a private one with this project's folder, both pushed, and a machine on
// which `doctor` finds everything it looks for.
function machine() {
  const dir = folder();
  const code = pushed(path.join(dir, "code"));
  const private_ = pushed(path.join(dir, "private"));
  const ops = path.join(private_, "project");
  task(ops, "0001");
  commit(private_);
  git(private_, "push");
  git(code, "config", "--local", "spartan.opsRoot", ops);
  const bin = path.join(dir, "bin");
  const home = path.join(dir, "home");
  const command = (name, body) => {
    put(path.join(bin, name), `#!/bin/sh\n${body}\n`);
    fs.chmodSync(path.join(bin, name), 0o755);
  };
  command("spartan-relay", `exec '${process.execPath}' '${BIN}' "$@"`);
  return { dir, code, private_, ops, bin, home, command, env: { ...ENV, PATH: `${bin}:${process.env.PATH}` } };
}

test("doctor changes nothing, asks no remote, and exits the same whatever it finds about task files", () => {
  const { dir, code, private_, ops, bin, home, command } = machine();
  command("herdr", `case "$1" in --version) echo "herdr 0.9.0" ;; *) echo '{"result":{"plugins":[{"plugin_id":"spartan-relay","version":"1.0.0"}]}}' ;; esac`);
  command("claude", "exit 0");
  for (const name of ["spartan", "spartan-relay-cockpit"]) put(path.join(home, ".claude", "skills", name, "SKILL.md"), `---\nname: ${name}\n---\n`);
  put(path.join(home, ".claude.json"), JSON.stringify({ projects: { [code]: { hasTrustDialogAccepted: true }, [private_]: { hasTrustDialogAccepted: true }, [ops]: { hasTrustDialogAccepted: true } } }));
  put(path.join(code, "AGENTS.md"), "# R\n\n## Agent hosts\n\n| Binding | Host | Client context | Model | Effort |\n| --- | --- | --- | --- | --- |\n| planner | Claude Code | personal | m | high |\n\n## Spartan tasks\n\nStorage: external\n");
  const doctor = () => spawnSync(process.execPath, [BIN, "doctor"], { cwd: code, encoding: "utf8", env: { HOME: home, XDG_CONFIG_HOME: home, PATH: `${bin}:/usr/bin:/bin`, HERDR_ENV: "1" } });

  const clean = doctor();
  assert.ok(clean.stdout.includes(SAFE), clean.stdout);
  assert.deepEqual([clean.status, /\nReady\.\n$/.test(clean.stdout)], [0, true], clean.stdout);

  task(ops, "0002");
  commit(private_);
  task(ops, "0003");
  // An index whose timestamps are out of date is what a plain `git status` would write again.
  const stale = new Date(Date.now() - 86_400_000);
  for (const name of [path.join(ops, "spartan", "tasks", "0001-x.md"), path.join(code, "README.md")]) fs.utimesSync(name, stale, stale);
  const before = [snapshot(code), snapshot(private_)];
  const rows = said(ops);
  assert.deepEqual(rows, ["• Task files not committed: 0003-x.md", "• Task files committed but not pushed: 0002-x.md (as this checkout last knew the remote)"]);
  const left = doctor();
  for (const row of rows) assert.ok(left.stdout.includes(row), left.stdout);
  assert.deepEqual([left.status, /\nReady\.\n$/.test(left.stdout)], [0, true], left.stdout);
  assert.deepEqual([snapshot(code), snapshot(private_)], before);

  // The remote is a folder here, so a call that contacted it would now fail or say otherwise.
  fs.renameSync(path.join(dir, "private.git"), path.join(dir, "away.git"));
  assert.deepEqual(said(ops), rows);

  // And that index was one a plain status does write.
  git(private_, "status");
  assert.notDeepEqual(snapshot(private_), before[1]);
});

// The skill's own text: the shell blocks of one section, without the list's indentation.
function blocks(section) {
  const text = SKILL.slice(SKILL.indexOf(`\n## ${section}\n`) + 1).split(/\n(?=## )/)[0];
  return [...text.matchAll(/^( *)```sh\n([\s\S]*?)^ *```$/gm)].map(([, indent, body]) => body.replaceAll(new RegExp(`^${indent}`, "gm"), ""));
}
const [LOOK, COMMIT, PUSH] = blocks("When a task ends");
const [LEFT_BEHIND] = blocks("Conducting a task");
const MESSAGE = COMMIT?.replace("<message>", "chore(project): record task 0002");

// Runs a block the way the skill says to: whole, in a shell of its own, from the checkout.
const sh = (m, block) => spawnSync("sh", ["-c", block], { cwd: m.code, encoding: "utf8", env: m.env });
const filesOf = (dir, commitish) => git(dir, "show", "--name-only", "--format=", commitish).split("\n").filter(Boolean).sort();
const status = (dir) => git(dir, "status", "--short", "--untracked-files=all").split("\n").filter(Boolean).map((l) => l.trim());
const remoteTree = (m) => git(`${m.private_}.git`, "ls-tree", "-r", "--name-only", "main").split("\n");

// This project's finished task beside another project's staged and untracked files, and one
// earlier commit of that project which was never pushed.
function pending(m, other = "project-b") {
  const b = path.join(m.private_, other);
  task(b, "0100");
  git(m.private_, "add", ".");
  git(m.private_, "commit", "-m", "chore(project-b): record task 0100");
  task(b, "0101");
  git(m.private_, "add", ".");
  task(b, "0102");
  task(m.ops, "0001", "finished\n");
  task(m.ops, "0002");
  put(path.join(m.ops, ".spartan-relay", "0002", "HX-002-plan-review.txt"));
  return m;
}

test("the skill has the three blocks, and names no file that is missing beside it", () => {
  assert.equal(blocks("When a task ends").length, 3);
  assert.match(LOOK, /git -C "\$OPS" fetch/);
  assert.match(COMMIT, /git -C "\$OPS" commit/);
  assert.match(PUSH, /git -C "\$OPS" push/);
  assert.doesNotMatch(COMMIT, /push/);
  for (const block of [LOOK, COMMIT, PUSH]) assert.doesNotMatch(block, /--force|-f\b|--no-verify/);
  assert.deepEqual(skillFileRefs(SKILL), ["references/herdr.md"]);
});

test("the look before a commit lists the whole repository, earlier commits and the push address", () => {
  const m = pending(machine());
  for (const relative of [null, "false"]) {
    if (relative) git(m.private_, "config", "status.relativePaths", relative);
    const index = fs.readFileSync(path.join(m.private_, ".git", "index"));
    const res = sh(m, LOOK);
    assert.equal(res.status, 0, res.stderr);
    const lines = res.stdout.split("\n");
    for (const line of ["A  ../project-b/spartan/tasks/0101-x.md", "?? ../project-b/spartan/tasks/0102-x.md", " M spartan/tasks/0001-x.md", "?? spartan/tasks/0002-x.md", "?? .spartan-relay/0002/HX-002-plan-review.txt", "0\t1", `${m.private_}.git`]) assert.ok(lines.includes(line), `${line}\n${res.stdout}`);
    assert.match(res.stdout, /^[0-9a-f]+ chore\(project-b\): record task 0100$/m);
    assert.deepEqual(fs.readFileSync(path.join(m.private_, ".git", "index")), index);
  }

  // The check before a task shows this project's files only, and writes no index either.
  const index = fs.readFileSync(path.join(m.private_, ".git", "index"));
  const before = sh(m, LEFT_BEHIND);
  assert.equal(before.status, 0, before.stderr);
  assert.match(before.stdout, /0002-x\.md/);
  assert.doesNotMatch(before.stdout, /project-b/);
  assert.deepEqual(fs.readFileSync(path.join(m.private_, ".git", "index")), index);

  // A remote with a commit this checkout lacks, made in a second clone.
  const clone = path.join(m.dir, "clone");
  git(m.dir, "clone", `${m.private_}.git`, clone);
  put(path.join(clone, "elsewhere.md"));
  commit(clone, "elsewhere");
  git(clone, "push");
  assert.ok(sh(m, LOOK).stdout.split("\n").includes("1\t1"));

  // A push onto it is rejected and leaves the remote as it was.
  assert.equal(sh(m, MESSAGE).status, 0);
  const remote = git(`${m.private_}.git`, "rev-parse", "main");
  assert.notEqual(sh(m, PUSH).status, 0);
  assert.equal(git(`${m.private_}.git`, "rev-parse", "main"), remote);

  // Without an upstream branch it ends before it contacts anything.
  git(m.private_, "branch", "--unset-upstream");
  fs.rmSync(path.join(m.private_, ".git", "FETCH_HEAD"), { force: true });
  for (const block of [LOOK, PUSH]) {
    const res = sh(m, block);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /no upstream branch/);
  }
  assert.equal(fs.existsSync(path.join(m.private_, ".git", "FETCH_HEAD")), false);
  assert.equal(git(`${m.private_}.git`, "rev-parse", "main"), remote);
});

test("the commit takes only this project's folder and pushes nothing, and the push leaves pending files behind", () => {
  const m = pending(machine());
  const remote = git(`${m.private_}.git`, "rev-parse", "main");
  const res = sh(m, MESSAGE);
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(filesOf(m.private_, "HEAD"), ["project/.spartan-relay/0002/HX-002-plan-review.txt", "project/spartan/tasks/0001-x.md", "project/spartan/tasks/0002-x.md"]);
  const others = ["A  project-b/spartan/tasks/0101-x.md", "?? project-b/spartan/tasks/0102-x.md"];
  assert.deepEqual(status(m.private_), others);
  assert.equal(git(`${m.private_}.git`, "rev-parse", "main"), remote);
  assert.equal(git(m.code, "log", "--oneline").split("\n").length, 1);

  // A push goes to the branch's own upstream whatever `push.default` says.
  git(m.private_, "config", "push.default", "nothing");
  const sent = sh(m, PUSH);
  assert.equal(sent.status, 0, sent.stderr);
  assert.equal(git(`${m.private_}.git`, "rev-parse", "main"), git(m.private_, "rev-parse", "HEAD"));
  const there = remoteTree(m);
  assert.ok(there.includes("project/spartan/tasks/0002-x.md") && there.includes("project-b/spartan/tasks/0100-x.md"));
  assert.ok(!there.some((name) => /010[12]-x\.md/.test(name)), there.join("\n"));
  assert.deepEqual(status(m.private_), others);
  assert.deepEqual(said(m.ops), [SAFE]);
});

test("another project's folder inside this one stays out of the commit with the exclusion", () => {
  const m = machine();
  git(m.code, "config", "--local", "spartan.opsRoot", m.private_);
  m.ops = m.private_;
  pending(m);
  const exclusion = MESSAGE.replaceAll("-- .", "-- . ':(exclude)project-b'");
  assert.equal(exclusion.split("':(exclude)project-b'").length, 3);
  const res = sh(m, exclusion);
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(filesOf(m.private_, "HEAD"), [".spartan-relay/0002/HX-002-plan-review.txt", "spartan/tasks/0001-x.md", "spartan/tasks/0002-x.md"]);
  assert.deepEqual(status(m.private_), ["A  project-b/spartan/tasks/0101-x.md", "?? project-b/spartan/tasks/0102-x.md"]);
});

test("with a setting that is not valid no block commits, pushes or touches the checkout", () => {
  const m = pending(machine());
  put(path.join(m.code, "work.md")); // what a command that ran in the checkout would take
  git(m.code, "config", "--local", "spartan.opsRoot", path.join(m.dir, "absent"));
  const heads = () => [m.code, m.private_, `${m.private_}.git`].map((dir) => git(dir, "rev-parse", "main"));
  const before = [heads(), status(m.code), status(m.private_)];
  for (const block of [LOOK, MESSAGE, PUSH]) {
    const res = sh(m, block);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /no operational root/);
  }
  assert.deepEqual([heads(), status(m.code), status(m.private_)], before);
});

test("the example is the same text in the skill, the document and this repository", () => {
  const section = fs.readFileSync(file("AGENTS.md"), "utf8").match(/^## Spartan tasks\n[\s\S]*?(?=\n## )/m)[0].trimEnd();
  assert.match(section, /^Storage: external\nReview cycles: 3$/m);
  const document = fs.readFileSync(file("docs/configure-a-project.md"), "utf8");
  for (const [name, text] of [["the skill", SKILL], ["the document", document]]) {
    assert.ok(text.includes(`\`\`\`markdown\n${section}\n\`\`\``), name);
  }
  assert.match(document, /^```markdown\n## Spartan tasks\n\nStorage: repository\nReview cycles: 3\n/m); // its second example
});
