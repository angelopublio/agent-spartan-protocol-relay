import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { skillFileRefs, skillPresent, skillInstalled } from "../src/setup/environment.mjs";
import { checks, skillCheck } from "../src/setup/doctor.mjs";

const SKILL = [
  "---",
  "name: spartan",
  "---",
  "",
  "Read [references/protocol.md](references/protocol.md) before acting.",
  "Copy [assets/readme.md](assets/readme.md).",
  "See [review-persistence.md](references/routing.md).",
  "The site is [docs](https://example.com/skill) and [section](#local).",
  "Read `references/extra.md` too.",
  "A repository path `spartan/README.md` is not part of the skill.",
  "",
  "```text",
  "Read [references/fenced.md](references/fenced.md).",
  "```",
  "",
].join("\n");

const REQUIRED = ["assets/readme.md", "references/extra.md", "references/protocol.md", "references/routing.md"];

function writeSkill(dir, { text = SKILL, files = REQUIRED } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), text);
  for (const rel of files) {
    const file = path.join(dir, ...rel.split("/"));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "example\n");
  }
}

test("skillFileRefs reads relative links and skill-local backtick paths", () => {
  assert.deepEqual(skillFileRefs(SKILL), REQUIRED);
  const more = [
    "[a](references/protocol.md#section)",
    "[b](<assets/readme.md>)",
    "[c](https://example.com/x)",
    "[d](#local)",
    "[e](../outside.md)",
    "[f](references/protocol.md \"title\")",
    "See `agents/openai.yaml` and `~/.agents/skills/spartan`.",
    "[g]: assets/note.md",
  ].join("\n");
  assert.deepEqual(skillFileRefs(more), ["agents/openai.yaml", "assets/note.md", "assets/readme.md", "references/protocol.md"]);
});

test("a skill whose referenced files are missing is not usable", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "spartan-relay-skill-"));
  try {
    const skills = path.join(root, "skills");
    writeSkill(path.join(skills, "spartan"), { files: [] });
    assert.equal(skillPresent(skills, "spartan"), true);
    const report = skillInstalled(skills, "spartan");
    assert.equal(report.usable, false);
    assert.deepEqual(report.installations[0].missing, REQUIRED);
    const row = skillCheck(skills, "spartan", ["Codex"]);
    assert.equal(row.ok, false);
    assert.match(row.label, /is not usable$/);
    assert.match(row.hint, /missing assets\/readme.md, references\/extra.md, references\/protocol.md, references\/routing.md/);
    assert.doesNotMatch(row.hint, /example\.com/);
    assert.doesNotMatch(row.hint, /fenced\.md/);
    assert.doesNotMatch(row.hint, /spartan\/README\.md/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a complete skill passes, and a nested incomplete copy of the same name is reported", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "spartan-relay-skill-"));
  try {
    const real = path.join(root, "real-spartan");
    writeSkill(real);
    // A copy inside the linked skill must not be walked into: the link is the installation.
    writeSkill(path.join(real, "nested", "spartan"), { files: [] });
    const skills = path.join(root, "skills");
    fs.mkdirSync(path.join(skills, "synced", "bucket"), { recursive: true });
    fs.symlinkSync(real, path.join(skills, "spartan"), "dir");
    writeSkill(path.join(skills, "synced", "bucket", "spartan"), { files: [] });

    const alone = skillCheck(skills, "spartan", ["Claude Code"]);
    assert.equal(alone.ok, false);
    assert.match(alone.label, /installed 2 times/);
    assert.match(alone.hint, new RegExp(`${path.join("synced", "bucket", "spartan")} is incomplete, missing`));
    assert.match(alone.hint, new RegExp(`${path.join(skills, "spartan")} is usable`));
    assert.match(alone.hint, /does not follow symlinks/);
    assert.match(alone.hint, /Remove the incomplete installation/);

    const report = skillInstalled(skills, "spartan");
    assert.equal(report.installations.length, 2);
    assert.equal(report.installations.find((i) => i.symlink).usable, true);
    assert.equal(report.installations.find((i) => !i.symlink).usable, false);

    fs.rmSync(path.join(skills, "synced"), { recursive: true, force: true });
    const one = skillCheck(skills, "spartan", ["Codex", "Cursor"]);
    assert.equal(one.ok, true);
    assert.match(one.label, /skill spartan in/);
    assert.match(one.label, /Codex, Cursor/);
    assert.equal(skillPresent(skills, "spartan"), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a skill directory is also found by its frontmatter name", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "spartan-relay-skill-"));
  try {
    const skills = path.join(root, "skills");
    const text = SKILL.replace("name: spartan", "name: spartan-relay-cockpit");
    writeSkill(path.join(skills, "synced", "bucket", "other"), { text, files: ["references/herdr.md"] });
    const report = skillInstalled(skills, "spartan-relay-cockpit");
    assert.equal(report.installations.length, 1);
    assert.equal(report.usable, false);
    assert.deepEqual(report.installations[0].missing, ["assets/readme.md", "references/extra.md", "references/protocol.md", "references/routing.md"]);
    assert.equal(skillPresent(skills, "spartan-relay-cockpit"), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("doctor shows the operational root, why one is not valid, and a binding that cannot reach it", () => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "spartan-relay-doctor-")));
  const xdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = dir; // no machine-wide hosts.json may reach these checks
  try {
    const git = (repo, ...args) => execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" });
    const [code, other] = ["code", "private"].map((name) => {
      fs.mkdirSync(path.join(dir, name));
      git(path.join(dir, name), "init");
      return path.join(dir, name);
    });
    const ops = path.join(other, "project");
    fs.mkdirSync(path.join(ops, "spartan", "tasks"), { recursive: true });
    const rows = "| implementer | Codex | personal | m | high |\n| planner | Claude Code | personal | m | high |\n| reviewer.plan | Codex | personal | m | high |\n| arbiter.plan | Cursor | personal | m | none |\n";
    fs.writeFileSync(path.join(code, "AGENTS.md"), `# R\n\n## Agent hosts\n\n| Binding | Host | Client context | Model | Effort |\n| --- | --- | --- | --- | --- |\n${rows}`);
    const row = (start) => checks({ cwd: code }).find((r) => r.label.startsWith(start));
    const refused = (binding) => /is not supported while the tasks are kept outside the checkout/.test(row(`${binding}:`).hint);

    assert.deepEqual([row("Operational root").ok, row("Operational root").label], [true, "Operational root: this checkout"]);
    assert.equal(row("spartan/tasks/ exists").ok, null);
    assert.equal(row(".spartan-relay/ is git-ignored").ok, false);
    assert.equal(refused("implementer"), false);

    git(code, "config", "--local", "spartan.opsRoot", ops);
    assert.deepEqual([row("Operational root").ok, row("Operational root").label], [true, `Operational root: ${ops} (spartan.opsRoot)`]);
    assert.equal(row("spartan/tasks/ exists in the operational root").ok, true);
    assert.equal(row(".spartan-relay/"), undefined); // its captures never enter this checkout
    assert.deepEqual(["implementer", "planner", "reviewer.plan", "arbiter.plan"].map(refused), [true, false, false, true]);
    assert.equal(row("implementer:").ok, false);

    // The suggestion is only for a folder in another repository, and only until AGENTS.md says it.
    const suggested = () => row("AGENTS.md does not say where the tasks are");
    const says = (text) => fs.writeFileSync(path.join(code, "AGENTS.md"), `# R\n\n## Spartan tasks\n\n${text}\n`);
    assert.deepEqual([suggested().ok, suggested().hint], [null, "add Storage: external under ## Spartan tasks"]);
    const sub = path.join(code, "sub");
    fs.mkdirSync(sub);
    git(code, "config", "--local", "spartan.opsRoot", sub);
    assert.equal(suggested(), undefined);
    git(code, "config", "--local", "spartan.opsRoot", ops);
    says("Storage: external");
    assert.equal(suggested(), undefined);
    assert.equal(row("Operational root").ok, true);

    // Where a run would stop, doctor needs attention for the same reason and checks nothing in its place.
    const refusedRoot = (hint) => {
      assert.deepEqual([row("Operational root").ok, row("spartan/tasks/ exists"), row("Task files")], [false, undefined, undefined]);
      assert.match(row("Operational root").hint, hint);
    };
    for (const [text, hint] of [["Storage: repository", /the two disagree/], ["Storage: other", /one of two values/]]) {
      says(text);
      refusedRoot(hint);
    }
    says("Storage: external");
    git(code, "config", "--local", "spartan.opsRoot", sub);
    refusedRoot(/belongs to this same repository/);
    git(code, "config", "--local", "--unset-all", "spartan.opsRoot");
    assert.equal(suggested(), undefined);
    refusedRoot(/is not set, as on a new machine/);
    says("Storage: repository");
    assert.equal(row("Operational root").label, "Operational root: this checkout");
    says("");

    git(code, "config", "--local", "spartan.opsRoot", path.join(dir, "absent"));
    assert.equal(row("Operational root").ok, false);
    assert.match(row("Operational root").hint, /not an existing folder/);
    assert.equal(row("spartan/tasks/ exists"), undefined); // the checkout is not checked in its place
  } finally {
    if (xdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = xdg;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("doctor shows the review limit in use, and a line that is not valid needs attention", () => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "spartan-relay-doctor-")));
  try {
    execFileSync("git", ["-C", dir, "init"], { stdio: "ignore" });
    const says = (text) => fs.writeFileSync(path.join(dir, "AGENTS.md"), `# R\n\n## Spartan tasks\n\n${text}\n`);
    const row = (start) => checks({ cwd: dir }).find((r) => r.label.startsWith(start));
    assert.deepEqual(row("Review limit"), { ok: true, label: "Review limit: 3 per phase (default)", hint: "" });
    says("Review cycles: 5");
    assert.deepEqual(row("Review limit"), { ok: true, label: "Review limit: 5 per phase (AGENTS.md)", hint: "" });

    // Neither row depends on the other.
    for (const storage of ["Storage: repository", "Storage: external"]) {
      says(`${storage}\nReview cycles: three`);
      const rows = checks({ cwd: dir });
      const at = rows.findIndex((r) => r.label === "Review limit");
      assert.equal(rows[at].ok, false);
      assert.match(rows[at].hint, /says "Review cycles: three" .*Write one line such as "Review cycles: 3"/);
      assert.ok(rows[at - 1].label.startsWith("Operational root"));
      assert.equal(rows[at - 1].ok, storage === "Storage: repository");
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
