// What `doctor` says about folders a host does not trust yet, and about a disk without hard
// links. Every home folder here is temporary, and its files hold generic content.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { withoutHardLinks } from "../src/setup/environment.mjs";
import { folderTrust, trustCommand } from "../src/setup/trust.mjs";

const BIN = fileURLToPath(new URL("../bin/spartan-relay.mjs", import.meta.url));
const WRAPPER = fileURLToPath(new URL("../examples/agent-profiles/wrap-official-client", import.meta.url));
const ROOT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "spartan-relay-trust-")));
after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

const git = (dir, ...args) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { stdio: "ignore" });
function repository(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init");
  git(dir, "commit", "--allow-empty", "-m", "start");
  return dir;
}
const put = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
};

const CODE = repository(path.join(ROOT, "code"));
const NESTED = repository(path.join(CODE, "nested"));
const TREE = path.join(ROOT, "tree");
git(CODE, "worktree", "add", TREE);

const FILES = { claude: ".claude.json", grok: ".grok/trusted_folders.toml", codex: ".codex/config.toml" };
const KINDS = Object.keys(FILES);
const AGY_FILE = ".gemini/antigravity-cli/settings.json"; // JSON, with a list of its own form
const entry = {
  claude: (dir, trusted = true) => JSON.stringify({ projects: { [dir]: { hasTrustDialogAccepted: trusted } } }),
  grok: (dir, trusted = true) => `[folders."${dir}"]\ntrusted = ${trusted}\n`,
  codex: (dir, trusted = true) => `[projects."${dir}"]\ntrust_level = "${trusted ? "trusted" : "untrusted"}"\n`,
};

let homes = 0;
// The answer for one folder, with `text` as the host's file in a home folder of its own. HOME is
// given the way a hosts.json `env` would give it, and every configuration variable is empty.
function answer(kind, text, { folder = CODE, env = {}, at = FILES[kind] } = {}) {
  const home = path.join(ROOT, `home-${homes++}`);
  fs.mkdirSync(home);
  if (text !== null) put(path.join(home, at), text);
  const vars = Object.fromEntries(Object.entries(env).map(([k, v]) => [k, v.replace("~", home)]));
  const found = folderTrust({ kind, folder, env: { HOME: home, CLAUDE_CONFIG_DIR: "", GROK_HOME: "", CODEX_HOME: "", ...vars } });
  assert.deepEqual(Object.keys(found), ["state", "file"]);
  return { ...found, file: path.relative(home, found.file) };
}
const state = (...args) => answer(...args).state;

// No account wrapper of this machine may reach these checks.
const PATH = process.env.PATH;
process.env.PATH = "/usr/bin:/bin";
after(() => (process.env.PATH = PATH));

test("trusted, not trusted and could not check are told apart for every host", () => {
  for (const kind of KINDS) {
    assert.deepEqual(answer(kind, entry[kind](CODE)), { state: "trusted", file: FILES[kind] });
    assert.equal(state(kind, entry[kind](CODE, false)), "not trusted");
    assert.equal(state(kind, entry[kind]("/path/to/other")), "not trusted");
    assert.deepEqual(answer(kind, null), { state: "could not check", file: FILES[kind] });
    for (const text of ["{", "[", "x", '[folders."', '"""', '{"projects": []}', '{"projects": {', "[]", "null"]) assert.equal(state(kind, text), "could not check", `${kind}: ${text}`);
  }
  // A folder where the file should be, and one that may not be read.
  const home = path.join(ROOT, "unreadable");
  for (const kind of KINDS) {
    const file = path.join(home, FILES[kind]);
    fs.mkdirSync(file, { recursive: true });
    const ask = () => folderTrust({ kind, folder: CODE, env: { HOME: home, CLAUDE_CONFIG_DIR: "", GROK_HOME: "", CODEX_HOME: "" } }).state;
    assert.equal(ask(), "could not check");
    fs.rmdirSync(file);
    put(file, entry[kind](CODE));
    assert.equal(ask(), "trusted");
    fs.chmodSync(file, 0);
    if (process.getuid() !== 0) assert.equal(ask(), "could not check"); // root reads it all the same
  }
});

test("an entry in another shape is not an answer", () => {
  const claude = (projects) => JSON.stringify(projects === undefined ? {} : { projects });
  for (const projects of [undefined, null, [], "x", { [CODE]: true }, { [CODE]: [] }, { [CODE]: { hasTrustDialogAccepted: "true" } }, { [CODE]: { hasTrustDialogAccepted: 1 } }]) {
    assert.equal(state("claude", claude(projects)), "could not check", JSON.stringify(projects));
  }
  assert.equal(state("claude", claude({})), "not trusted");
  assert.equal(state("claude", claude({ [CODE]: {} })), "not trusted");
  assert.equal(state("claude", claude({ [CODE]: { hasTrustDialogAccepted: true }, "/path/to/other": 1 })), "trusted");

  // A Codex configuration holds other things and may name no project; Grok's file holds nothing else.
  assert.equal(state("codex", 'model = "m"\n\n[tui]\nx = 1\n'), "not trusted");
  assert.equal(state("codex", ""), "not trusted");
  assert.equal(state("grok", ""), "could not check");
  assert.equal(state("grok", "[other]\nx = 1\n"), "could not check");
});

test("the TOML reader follows the two table shapes and answers nothing for any other form of them", () => {
  const forms = [
    ["grok", "folders", "trusted", "true"],
    ["codex", "projects", "trust_level", '"trusted"'],
  ];
  for (const [kind, root, field, yes] of forms) {
    const table = `[${root}."${CODE}"]`;
    const good = `${table}\n${field} = ${yes}\n`;
    for (const text of [
      good.replaceAll("\n", "\r\n"),
      `# [${root}\n  [ ${root} . '${CODE}' ]  # note = "\n\t"${field}"=${yes} # and more\n`,
      `[${root}]\n${good}`,
      `a = "[${root}]" # x\nb = 'it''s'\n`.replace("it''s", "its") + good,
      `a = [\n  "one", # ]\n  { b = 1 },\n]\nc = { d = "}" }\ne = 2026-01-01 00:00:00Z\nf = -1.5e3\n${good}`,
      `a = """\none \\""" two\n"quoted" [x]\n""""\n${good}`,
      `a = '''one''' # x\n${good}[after]\nz = ""\n`,
      `[[list]]\nx = 1\n[[list]]\nx = 2\n${good}`,
      `${table}\nother = 1\nmore.${field} = 2\n${field} = ${yes}\n`,
    ]) assert.equal(state(kind, text), "trusted", `${kind}:\n${text}`);

    for (const text of [
      `${good}${good}`, // a repeated table
      `${table}\n${field} = ${yes}\n${field} = ${yes}\n`,
      `[${root}]\n"${CODE}" = { ${field} = ${yes} }\n`,
      `[${root}]\n"${CODE}".${field} = ${yes}\n`,
      `${root} = { "${CODE}" = { ${field} = ${yes} } }\n`,
      `${root}."${CODE}".${field} = ${yes}\n`,
      `[[${root}]]\n${field} = ${yes}\n`,
      `[[${root}."${CODE}"]]\n${field} = ${yes}\n`,
      `[${root}."${CODE}".more]\n${field} = ${yes}\n`,
      `${table}\n${field}.x = ${yes}\n`,
      `${table}\n${field} = 1\n`,
      `${table}\n${field} = [${yes}]\n`,
      `${table}\n${field} = """${yes.replaceAll('"', "")}"""\n`,
      `${table}\n${field} = ${kind === "grok" ? '"true"' : "true"}\n`,
      `a = """\n${good}"""\n`, // text in a multi-line string
      `a = '''\n${good}'''\n${good}`,
      `a = [\n[${root}."x"],\n]\n${good}`,
      `${good}a = """\n`, // left open
      `${good}a = [\n`,
      `${good}a = "x\n`,
      `${good}a =\n`,
      `${good}a = @\n`,
      `${good}a = "x" y\n`,
      `${good}a = 1 ]\n`,
      `${good}just words\n`,
      `${good}[open\n`,
      `${good}[a]]\n`,
      `${good}[a] b\n`,
      `${good}["a\\q"]\n`,
    ]) assert.equal(state(kind, text), "could not check", `${kind}:\n${text}`);
  }
  // A path is written with its escapes, and only this one is asked about.
  const odd = repository(path.join(ROOT, 'a "b" = [c] #é'));
  const escaped = odd.replaceAll('"', '\\"').replace("é", "\\u00e9");
  assert.equal(state("grok", entry.grok(escaped), { folder: odd }), "trusted");
  assert.equal(state("codex", `[projects.'${odd}']\ntrust_level = 'trusted'\n`, { folder: odd }), "trusted");
  assert.equal(state("grok", `${entry.grok("/path/to/other")}[folders."${CODE}"]\n`), "not trusted");
});

test("trust is looked up for the repository each host keys it on", () => {
  for (const kind of KINDS) {
    // A repository nested in a trusted one is not covered, and a subfolder is.
    assert.equal(state(kind, entry[kind](CODE), { folder: NESTED }), "not trusted");
    const sub = path.join(CODE, "sub");
    fs.mkdirSync(sub, { recursive: true });
    assert.equal(state(kind, entry[kind](CODE), { folder: sub }), "trusted");
    assert.equal(state(kind, entry[kind](sub), { folder: sub }), "not trusted");
    // Not in a repository at all.
    assert.equal(state(kind, entry[kind](ROOT), { folder: ROOT }), "could not check");
  }
  // A linked worktree: Claude Code asks about the main checkout. For the other two that is not
  // established, so only an entry of the worktree's own is an answer.
  assert.equal(state("claude", entry.claude(CODE), { folder: TREE }), "trusted");
  assert.equal(state("claude", entry.claude(TREE), { folder: TREE }), "not trusted");
  for (const kind of ["grok", "codex"]) {
    assert.equal(state(kind, entry[kind](CODE), { folder: TREE }), "could not check");
    assert.equal(state(kind, entry[kind](TREE), { folder: TREE }), "trusted");
    assert.equal(state(kind, entry[kind](TREE, false) + entry[kind](CODE), { folder: TREE }), "not trusted");
    assert.equal(state(kind, entry[kind]("/path/to/other"), { folder: TREE }), "not trusted");
  }
});

test("the configuration variables move the file, and the account wrapper hides it", () => {
  const variables = { claude: "CLAUDE_CONFIG_DIR", grok: "GROK_HOME", codex: "CODEX_HOME" };
  for (const kind of KINDS) {
    const file = path.basename(FILES[kind]);
    const moved = { at: `moved/${file}`, env: { [variables[kind]]: "~/moved" } };
    assert.deepEqual(answer(kind, entry[kind](CODE), moved), { state: "trusted", file: `moved/${file}` });
    assert.equal(state(kind, entry[kind](CODE), { env: moved.env }), "could not check"); // the usual place is not looked at
    assert.equal(trustCommand({ kind, folder: "/a b/it's", env: { [variables[kind]]: "/c d" } }), `cd '/a b/it'\\''s' && ${variables[kind]}='/c d' ${kind}`);
    assert.equal(trustCommand({ kind, folder: "/a", env: { [variables[kind]]: "" } }), `cd /a && ${kind}`);
  }

  const bin = path.join(ROOT, "wrapped");
  fs.mkdirSync(bin);
  fs.copyFileSync(WRAPPER, path.join(bin, "wrap-official-client"));
  for (const kind of KINDS) fs.symlinkSync("wrap-official-client", path.join(bin, kind));
  const plain = process.env.PATH;
  process.env.PATH = `${bin}:${plain}`;
  try {
    for (const kind of ["claude", "codex"]) {
      const found = folderTrust({ kind, folder: CODE, env: { HOME: ROOT, [variables[kind]]: "" } });
      assert.deepEqual(found, { state: "could not check", file: path.join(bin, kind) });
      assert.equal(state(kind, entry[kind](CODE), { at: `moved/${path.basename(FILES[kind])}`, env: { [variables[kind]]: "~/moved" } }), "trusted");
    }
    assert.equal(state("grok", entry.grok(CODE)), "trusted"); // the wrapper does not move Grok's folder
  } finally {
    process.env.PATH = plain;
  }
});

test("Antigravity's one list of folders answers for the checkout itself and for nothing around it", () => {
  const agy = (text, opts = {}) => answer("agy", text === null || typeof text === "string" ? text : JSON.stringify(text), { at: AGY_FILE, ...opts });
  const listed = (...dirs) => ({ theme: "x", trustedWorkspaces: dirs });
  assert.deepEqual(agy(listed("/path/to/other", CODE)), { state: "trusted", file: AGY_FILE });
  for (const text of [{}, { theme: "x" }, listed(), listed("/path/to/other"), listed(`${CODE}-beside`), listed(NESTED)]) assert.equal(agy(text).state, "not trusted", JSON.stringify(text));
  for (const text of [null, "", "{", "null", "[]", '"x"', "1", { trustedWorkspaces: CODE }, { trustedWorkspaces: null }, { trustedWorkspaces: { [CODE]: true } }, listed(CODE, 1), listed(CODE, null)]) assert.equal(agy(text).state, "could not check", JSON.stringify(text));
  // It is not known whether a trusted folder covers what is below it, or its linked worktrees.
  for (const dir of [ROOT, `${ROOT}/`, "/"]) assert.equal(agy(listed(dir)).state, "could not check", dir);
  assert.equal(agy(listed(CODE), { folder: NESTED }).state, "could not check");
  assert.equal(agy(listed(CODE), { folder: TREE }).state, "could not check");
  assert.equal(agy(listed(TREE), { folder: TREE }).state, "trusted");
  assert.equal(agy(listed("/path/to/other"), { folder: TREE }).state, "not trusted");
  assert.equal(agy({}, { folder: TREE }).state, "not trusted");
  assert.equal(trustCommand({ kind: "agy", folder: "/a b" }), "cd '/a b' && agy");
});

// The real `doctor` in a repository that binds `hosts`, with nothing of this machine in reach.
function doctor({ home, code = CODE, hosts = ["Claude Code", "Grok", "Codex", "Cursor"], opsRoot = null, overrides = null, mount = null, env = {} }) {
  const bin = path.join(home, "bin");
  put(path.join(bin, "herdr"), "#!/bin/sh\nexit 1\n");
  put(path.join(bin, "mount"), `#!/bin/sh\ncat <<'EOF'\n${mount ?? ""}\nEOF\n`);
  for (const name of ["herdr", "mount"]) fs.chmodSync(path.join(bin, name), 0o755);
  const roles = ["planner", "reviewer.plan", "implementer", "reviewer.implementation"];
  put(path.join(code, "AGENTS.md"), `# R\n\n## Agent hosts\n\n| Binding | Host | Client context | Model | Effort |\n| --- | --- | --- | --- | --- |\n${hosts.map((h, i) => `| ${roles[i]} | ${h} | personal | m | high |\n`).join("")}`);
  spawnSync("git", ["-C", code, "config", "--local", "--unset-all", "spartan.opsRoot"]);
  if (opsRoot) git(code, "config", "--local", "spartan.opsRoot", opsRoot);
  const config = path.join(home, "config");
  if (overrides) put(path.join(config, "spartan-relay", "hosts.json"), JSON.stringify(overrides));
  const res = spawnSync(process.execPath, [BIN, "doctor"], { cwd: code, encoding: "utf8", env: { HOME: home, XDG_CONFIG_HOME: config, PATH: `${bin}:/usr/bin:/bin`, HERDR_ENV: "1", ...env } });
  return { ...res, all: `${res.stdout}${res.stderr}`, rows: res.stdout.split("\n").filter((l) => /trusts? /.test(l) && !/^ /.test(l)) };
}
const attention = (res) => Number(res.stdout.match(/(\d+) item\(s\) need attention/)?.[1] || 0);

test("doctor has one row per bound host and folder, and only a folder that is not trusted needs attention", () => {
  const home = path.join(ROOT, "rows");
  const ops = path.join(repository(path.join(ROOT, "private")), "project");
  fs.mkdirSync(ops);
  const file = Object.fromEntries(KINDS.map((k) => [k, path.join(home, FILES[k])]));
  put(file.claude, entry.claude(CODE));
  put(file.grok, entry.grok(CODE));
  put(file.codex, entry.codex(CODE));

  const settled = doctor({ home });
  assert.deepEqual(settled.rows, [`✔ Claude Code trusts ${CODE} (${file.claude})`, `✔ Grok trusts ${CODE} (${file.grok})`, `✔ Codex trusts ${CODE} (${file.codex})`]);

  put(file.claude, entry.claude("/path/to/other"));
  put(file.grok, entry.grok(CODE, false));
  fs.rmSync(file.codex);
  const open = doctor({ home });
  assert.equal(open.rows[0], `✖ Claude Code does not trust ${CODE} yet (${file.claude})`);
  assert.ok(open.stdout.includes(`→ to settle it, run \`cd ${CODE} && claude\` and answer there\n`), open.stdout);
  assert.equal(open.rows[1], `✖ Grok does not trust ${CODE} yet (${file.grok})`);
  assert.match(open.stdout, /&& grok` and answer there; start it without a sandbox, .* if it opens without asking, nothing is needed there\n/);
  assert.equal(open.rows[2], `• Could not check whether Codex trusts ${CODE} (looked at ${file.codex}; to settle it, run \`cd ${CODE} && codex\` and answer there)`);
  assert.equal(attention(open), attention(settled) + 2);
  assert.equal(open.status, 1);

  // Bound twice is one row. The operational root has a row for Claude Code alone, and only
  // when it is another folder.
  const twice = ["Claude Code", "Claude Code", "Codex", "Grok"];
  const away = doctor({ home, hosts: twice, opsRoot: ops });
  assert.equal(away.rows.length, 4, away.stdout);
  assert.deepEqual(away.rows.filter((r) => r.includes(ops)), [`✖ Claude Code does not trust ${ops} yet (${file.claude})`]);
  assert.equal(doctor({ home, hosts: twice, opsRoot: CODE }).rows.length, 3);

  // A variable from hosts.json wins over the process, and is part of the command.
  const given = path.join(home, "given");
  put(path.join(given, "config.toml"), entry.codex(CODE, false));
  put(path.join(home, "own", "config.toml"), entry.codex(CODE));
  const env = { CODEX_HOME: path.join(home, "own") };
  assert.match(doctor({ home, hosts: ["Codex"], env }).rows[0], /^✔ Codex trusts /);
  const moved = doctor({ home, hosts: ["Codex"], env, overrides: { Codex: { env: { CODEX_HOME: given } } } });
  assert.equal(moved.rows[0], `✖ Codex does not trust ${CODE} yet (${path.join(given, "config.toml")})`);
  assert.ok(moved.stdout.includes(`&& CODEX_HOME=${given} codex\``), moved.stdout);
});

test("doctor accepts Grok as reviewer when the tasks are elsewhere, and names only the checkout for it", () => {
  const home = path.join(ROOT, "grok-reviews");
  const ops = path.join(repository(path.join(ROOT, "private-grok")), "project");
  fs.mkdirSync(ops);
  put(path.join(home, FILES.grok), entry.grok(CODE));
  fs.chmodSync(put(path.join(home, "bin", "grok"), "#!/bin/sh\nexit 0\n"), 0o755);

  const res = doctor({ home, hosts: ["Claude Code", "Grok", "Claude Code", "Grok"], opsRoot: ops });
  const lines = res.stdout.split("\n");
  for (const role of ["reviewer.plan", "reviewer.implementation"]) assert.ok(lines.includes(`✔ ${role}: Grok, m high`), res.stdout);
  const rows = lines.filter((l) => /Grok/.test(l));
  assert.deepEqual(rows.filter((l) => /trusts? /.test(l)), [`✔ Grok trusts ${CODE} (${path.join(home, FILES.grok)})`]);
  assert.deepEqual(rows.filter((l) => l.includes(ops)), []);
});

test("doctor accepts Antigravity in every role when the tasks are elsewhere, with one trust row and no other value of its file", () => {
  const home = path.join(ROOT, "agy-roles");
  const ops = path.join(repository(path.join(ROOT, "private-agy")), "project");
  fs.mkdirSync(ops);
  const ran = path.join(home, "ran");
  fs.chmodSync(put(path.join(home, "bin", "agy"), `#!/bin/sh\necho x > '${ran}'\n`), 0o755);
  const file = path.join(home, AGY_FILE);
  for (const [dirs, sign, says] of [[[CODE], "✔", "Antigravity trusts"], [["/MARKER/other"], "✖", "Antigravity does not trust"], [[ROOT, "/MARKER"], "•", "Could not check whether Antigravity trusts"]]) {
    put(file, JSON.stringify({ MARKER: "MARKER", trustedWorkspaces: dirs, permissions: { allow: ["command(MARKER)"] } }));
    const before = fs.readFileSync(file);
    const res = doctor({ home, hosts: Array(4).fill("Antigravity"), opsRoot: ops });
    const rows = res.stdout.split("\n");
    for (const role of ["planner", "reviewer.plan", "implementer", "reviewer.implementation"]) assert.ok(rows.includes(`✔ ${role}: Antigravity, m high`), res.stdout);
    assert.equal(res.rows.length, 1, res.stdout);
    assert.ok(res.rows[0].startsWith(`${sign} ${says} ${CODE}`), res.rows[0]);
    assert.ok(res.rows[0].includes(file), res.rows[0]);
    assert.ok(!res.all.includes("MARKER"), res.all);
    assert.ok(fs.readFileSync(file).equals(before));
  }
  assert.equal(fs.existsSync(ran), false); // doctor never starts it
});

test("nothing else in those files reaches doctor's output, and they are left as they were", () => {
  const mark = "MARKER";
  const good = {
    claude: JSON.stringify({ [`${mark}-key`]: `${mark}-value`, account: { [`${mark}-id`]: mark }, projects: { [`/${mark}/other`]: { hasTrustDialogAccepted: true, [mark]: mark }, [CODE]: { hasTrustDialogAccepted: true, [`${mark}-field`]: [mark] } } }),
    grok: `# ${mark}\n[folders."/${mark}/other"]\ntrusted = true\n${mark} = "${mark}"\n[folders."${CODE}"]\ntrusted = true\nat = "${mark}"\n`,
    codex: `${mark} = "${mark}"\nnote = """\n${mark}\n"""\n[${mark}]\nx = '${mark}'\n[projects."/${mark}/other"]\ntrust_level = "${mark}"\n[projects."${CODE}"]\ntrust_level = "trusted"\n`,
  };
  const variants = [
    ["trusted", (kind) => good[kind], "✔"],
    ["not trusted", (kind) => good[kind].replaceAll(CODE, `/${mark}/elsewhere`), "✖"],
    ["cut short", (kind) => `${good[kind].slice(0, -4)}\n"${mark}`, "•"],
    ["malformed at once", () => `${mark} { ${mark}`, "•"],
    ["another type", (kind) => (kind === "claude" ? JSON.stringify({ projects: { [CODE]: { hasTrustDialogAccepted: mark } } }) : good[kind].replace(/(trusted|trust_level) = (true|"trusted")\n(?=at|$)/, `$1 = ["${mark}"]\n`)), "•"],
  ];
  for (const [what, text, sign] of variants) {
    const home = path.join(ROOT, `marked-${what.replaceAll(" ", "-")}`);
    const files = KINDS.map((kind) => put(path.join(home, FILES[kind]), text(kind)));
    const before = files.map((f) => fs.readFileSync(f));
    const res = doctor({ home });
    assert.equal(res.rows.length, 3, res.all);
    for (const row of res.rows) assert.ok(row.startsWith(sign), `${what}: ${row}`);
    assert.ok(!res.all.includes(mark), `${what}: ${res.all}`);
    files.forEach((f, i) => assert.ok(fs.readFileSync(f).equals(before[i]), f));
    assert.deepEqual(fs.readdirSync(path.join(home, ".codex")), ["config.toml"]);
  }
});

test("a disk without hard links is found from the list of mounts, and nothing is said when it cannot be told", () => {
  const at = path.join(ROOT, "private");
  const mac = (type, where = at) => `/dev/disk3s1 on / (apfs, sealed, local, journaled)\nmap auto_home on /System/Volumes/Data/home (autofs, automounted)\n/dev/disk4s1 on ${where} (${type}, local, nodev, nosuid, noowners)`;
  const linux = (type, where = at) => `proc on /proc type proc (rw,nosuid)\n/dev/sda1 on / type ext4 (rw,relatime)\n/dev/sdb1 on ${where} type ${type} (rw,nosuid,uid=1000)`;
  for (const form of [mac, linux]) {
    for (const type of ["exfat", "msdos", "vfat"]) assert.equal(withoutHardLinks(path.join(at, "not", "there", "yet"), form(type)), type);
    for (const type of ["apfs", "ext4", "fuseblk"]) assert.equal(withoutHardLinks(at, form(type)), null);
    assert.equal(withoutHardLinks(at, form("exfat", `${at}-beside`)), null);
    assert.equal(withoutHardLinks(at, `${form("exfat", ROOT)}\n${form("apfs").split("\n").at(-1)}`), null); // the longest one holds it
    assert.equal(withoutHardLinks(at, `${form("exfat")}\n${form("apfs").split("\n").at(-1)}`), null); // the later one hides it
    assert.equal(withoutHardLinks(at, form("exfat", "/")), "exfat");
  }
  for (const text of ["", null, "nothing like it", `${at} exfat`]) assert.equal(withoutHardLinks(at, text), null);

  const home = path.join(ROOT, "mounts");
  const locks = path.join(at, ".git", "spartan-relay", "locks");
  const says = (opts) => doctor({ home, opsRoot: at, ...opts }).stdout.split("\n").filter((l) => /hard links/.test(l));
  assert.deepEqual(says({ mount: mac("exfat") }), [`✖ The run lock's folder ${locks} is on a file system without hard links (exfat)`]);
  assert.equal(says({ mount: linux("vfat") }).length, 1);
  assert.deepEqual(says({ mount: mac("apfs") }), []);
  assert.deepEqual(says({ mount: "unreadable" }), []);
  assert.deepEqual(says({ mount: mac("exfat", ROOT), opsRoot: null }), []); // without the setting there is no lock
  assert.equal(fs.existsSync(path.join(at, ".git", "spartan-relay")), false); // and nothing was written
});
