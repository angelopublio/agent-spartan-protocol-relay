// What a read-only Antigravity session is judged by besides agy's own lists: the files agy saves on
// the machine and those it would load from a repository. Each case changes one thing in a home
// folder, a checkout and an operational repository of its own.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { hasKeyTwice, savedState } from "../src/core/agy-saved.mjs";
import { PROJECT, SAVED, saveIn } from "./herdr-stand-in.mjs";

const TOP = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "spartan-relay-saved-")));
after(() => fs.rmSync(TOP, { recursive: true, force: true }));
const SETTINGS = "antigravity-cli/settings.json";
const CONFIG = "config/config.json";

let n = 0;
function machine() {
  const dir = path.join(TOP, String(n++));
  const m = { dir, home: path.join(dir, "home"), code: path.join(dir, "code"), top: path.join(dir, "private"), ops: path.join(dir, "private", "group", "project") };
  for (const repo of [m.code, m.top]) fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  fs.mkdirSync(m.ops, { recursive: true });
  m.own = path.join(m.home, ".gemini");
  saveIn(m.own, SAVED);
  return m;
}
// Runs a case, and checks that no refusal shows a secret or a path, whatever it is about.
function look(change = () => {}, places = (m) => m) {
  const m = machine();
  change(m);
  const res = savedState(places(m));
  assert.ok(Boolean(res.why) !== Boolean(res.seen));
  if (res.why) assert.ok(!/secret/i.test(res.why) && !res.why.includes(TOP), res.why);
  return { ...res, m };
}
const passes = (change, what) => assert.equal(look(change).why, undefined, what);
const refuses = (change, says, what) => {
  const { why } = look(change);
  assert.match(why || "", says, what);
  return why;
};
const save = (name, value) => (m) => saveIn(m.own, { [name]: typeof value === "string" ? value : JSON.stringify(value) });
// What each file holds when these are its rules.
const HOLDS = {
  global: [SETTINGS, (rules) => ({ model: "x", permissions: rules })],
  shared: [CONFIG, (rules) => ({ plugins: {}, userSettings: { globalPermissionGrants: rules } })],
  project: [PROJECT, (rules) => ({ id: "a", name: "b", projectResources: {}, permissionGrants: { permissionGrants: rules } })],
};
const rules = (scope, value) => save(HOLDS[scope][0], HOLDS[scope][1](value));
const FORM = /could not be read in a form the relay knows\. Start agy once in the checkout/;
const UNREADABLE = process.getuid?.() !== 0; // root may read everything

test("a saved rule that allows anything but reading is refused in each scope", () => {
  passes();
  for (const scope of Object.keys(HOLDS)) {
    for (const value of [{}, { allow: [], ask: [], deny: [] }, { allow: ["read_file(/a (b)/c)"], ask: ["command(*)"], deny: ["mcp(x/y)"] }]) passes(rules(scope, value), scope);
    for (const action of ["write_file", "read_url", "execute_url", "download_url", "command", "unsandboxed", "mcp"]) {
      const why = refuses(rules(scope, { allow: ["read_file(/a)", `${action}(made-up-secret)`], deny: [`${action}(*)`] }), /`\/permissions` in agy and remove it/);
      assert.ok(why.includes(`\`${action}(…)\` in \`${scope}\``), why);
    }
    for (const list of ["allow", "ask", "deny"]) {
      for (const rule of ["secret(x)", "Command(x)", "read_file()", "read_file", "secret read_file(a)", "read_file(a) secret", " read_file(a)", "", 1, null, ["read_file(a)"]]) refuses(rules(scope, { [list]: [rule] }), FORM, `${scope} ${list} ${rule}`);
      for (const value of ["read_file(a)", null, { a: "read_file(a)" }, true]) refuses(rules(scope, { [list]: value }), FORM);
    }
    for (const value of [null, [], "secret", 1, { secret: [] }, { Allow: [] }, { allow: [], secret: {} }]) refuses(rules(scope, value), FORM);
  }
});

test("a file that is missing, broken, unreadable or in another form", () => {
  for (const name of [SETTINGS, CONFIG]) passes((m) => fs.rmSync(path.join(m.own, name)), name);
  passes((m) => fs.rmSync(path.join(m.own, "antigravity-cli"), { recursive: true }));
  refuses((m) => fs.rmSync(path.join(m.own, PROJECT)), FORM);
  refuses((m) => fs.rmSync(path.join(m.own, "config"), { recursive: true }), FORM);
  for (const name of [SETTINGS, CONFIG, PROJECT]) {
    const at = (m) => path.join(m.own, name);
    for (const text of ["", "secret", '{"secret"', "null", "[]", '"secret"', "{}{}", "{} secret", '\ufeff{}']) refuses(save(name, text), FORM, `${name} ${text}`);
    refuses(save(name, `{"a":"${"x".repeat(1 << 20)}"}`), FORM);
    refuses((m) => (fs.rmSync(at(m)), fs.mkdirSync(at(m))), FORM);
    if (UNREADABLE) refuses((m) => fs.chmodSync(at(m), 0), FORM);
    // A link to a good file passes, and one that leads nowhere is not a missing file.
    passes((m) => (fs.renameSync(at(m), path.join(m.dir, "good")), fs.symlinkSync(path.join(m.dir, "good"), at(m))));
    refuses((m) => (fs.rmSync(at(m)), fs.symlinkSync(path.join(m.dir, "secret"), at(m))), FORM);
  }
  for (const folder of ["antigravity-cli", "config", "config/projects"]) {
    refuses((m) => (fs.rmSync(path.join(m.own, folder), { recursive: true }), fs.symlinkSync("secret", path.join(m.own, folder))), FORM, folder);
  }
});

test("a key given twice is refused at every level, and only then", () => {
  for (const [name, text] of [
    [SETTINGS, '{"model":"a","model":"b"}'],
    [SETTINGS, '{"permissions":{"allow":["command(secret)"]},"permissions":{}}'],
    [SETTINGS, '{"permissions":{"allow":["command(secret)"],"allow":[]}}'],
    [SETTINGS, '{"permissions":{},"p\\u0065rmissions":{}}'],
    [SETTINGS, '{"other":[{"a":{"b":1,"b":2}}]}'],
    [CONFIG, '{"userSettings":{"globalPermissionGrants":{"allow":["command(secret)"]},"globalPermissionGrants":{}}}'],
    [CONFIG, '{"plugins":{"a":1,"a":2}}'],
    [PROJECT, '{"permissionGrants":{"permissionGrants":{"allow":["command(secret)"]}},"permissionGrants":{}}'],
  ]) refuses(save(name, text), FORM, text);
  for (const text of ['{"a":{"b":1},"b":{"a":1}}', '[{"a":1},{"a":1}]', '{"a":"a","b":"\\"a\\":"}', '{"a":["a","a"],"b\\\\":"c"}', '{"a":"{\\"a\\":1}"}', '{"\u2028":"\u2028:"}']) assert.equal(hasKeyTwice(text), false, text);
  for (const text of ['{"a" : 1, "a"\n:2}', '{"\u2028":1,"\\u2028":2}', '[[{"":1,"":2}]]']) assert.equal(hasKeyTwice(text), true, text);
});

test("a key nobody has looked at is refused in the App's files, with the keys that may be there", () => {
  for (const value of [true, 1, "secret", null, { secret: 1 }]) {
    for (const file of [{ secretKey: value }, { userSettings: { secretKey: value } }, { plugins: {}, userSettings: { globalPermissionGrants: {}, secretKey: value } }]) {
      const why = refuses(save(CONFIG, file), /setting of the Antigravity app/);
      for (const name of ["~/.gemini/config/config.json", "plugins", "userSettings", "globalPermissionGrants", "bind another host as reviewer"]) assert.ok(why.includes(name), why);
    }
    for (const file of [{ secretKey: value }, { permissionGrants: { secretKey: value } }, { permissionGrants: { permissionGrants: {}, secretKey: value } }, { projectResources: { secretKey: value } }]) {
      const why = refuses(save(PROJECT, file), /project of the Antigravity app/);
      for (const name of ["~/.gemini/config/projects", "id", "name", "projectResources", "permissionGrants"]) assert.ok(why.includes(name), why);
    }
  }
  passes(save(CONFIG, { plugins: { permissions: { allow: ["command(x)"] }, sandbox: false } }));
  passes(save(CONFIG, { plugins: [] }));
  passes(save(CONFIG, {}));
  passes(save(PROJECT, {}));
  for (const file of [{ userSettings: null }, { userSettings: [] }]) refuses(save(CONFIG, file), FORM);
  for (const file of [{ id: 1 }, { name: null }, { name: {} }, { projectResources: null }, { projectResources: [] }, { permissionGrants: null }, { permissionGrants: "secret" }]) refuses(save(PROJECT, file), FORM);
});

test("every project file is judged, and the default one has to be there", () => {
  const other = "config/projects/secret.json";
  passes(save(other, { id: "b", name: "c" }));
  refuses(save(other, HOLDS.project[1]({ allow: ["mcp(secret/x)"] })), /`mcp\(…\)` in `project`/);
  refuses(save(other, { projectResources: { folders: ["/secret"] } }), /project of the Antigravity app/);
  refuses(save("config/projects/SECRET.JSON", "secret"), FORM);
  refuses((m) => fs.symlinkSync("nowhere", path.join(m.own, other)), FORM);
  passes(save("config/projects/notes.txt", "secret"));
});

test("statusLine and title are refused by presence, and permissions count in any letter case", () => {
  for (const [key, spellings] of [["statusLine", ["statusLine", "statusline", "STATUSLINE", "\u017FtatusLine"]], ["title", ["title", "Title", "TITLE"]]]) {
    for (const name of spellings) {
      for (const value of [{ command: "secret", enabled: true }, { enabled: false }, true, false, null, ""]) {
        const why = refuses(save(SETTINGS, { model: "x", [name]: value }), /runs a command by itself, also while a review runs\. Take that key out/);
        assert.ok(why.startsWith(`\`${key}\` in \`~/.gemini/antigravity-cli/settings.json\``), why);
      }
    }
  }
  passes(save(SETTINGS, { colorScheme: "dark", editor: "vim", sharedServer: "attach", disableSlashCommands: true, terminalTitle: ["status"], showHeadlessSessions: false }));
  for (const name of ["Permissions", "PERMISSIONS", "permi\u017F\u017Fions"]) {
    refuses(save(SETTINGS, { [name]: { allow: ["command(secret)"] } }), /`command\(…\)` in `global`/);
    passes(save(SETTINGS, { [name]: { allow: ["read_file(/a)"] } }));
    refuses(save(SETTINGS, { permissions: {}, [name]: { allow: ["command(secret)"] } }), FORM);
  }
});

const FOLDERS = [".agents", ".agent", "_agents", "_agent"];
// Every folder agy takes customizations from, and how a refusal names it.
const WALK = [
  ...FOLDERS.flatMap((name) => [
    [(m) => path.join(m.code, name), "in this repository"],
    [(m) => path.join(m.ops, name), "in the operational repository"],
    [(m) => path.join(m.ops, "..", name), "in the operational repository"],
    [(m) => path.join(m.top, name), "in the operational repository"],
  ]),
  [(m) => path.join(m.own, "config"), "in agy's own folder"],
];
const PLACES = WALK.flatMap(([base, where]) => [[base, where], [(m) => path.join(base(m), "plugins", "secret-plugin"), `of a plugin ${where}`]]);

test("hooks, custom agents and manifests are refused by presence in every folder of the walk", () => {
  for (const [base, where] of PLACES) {
    for (const name of ["hooks.json", "agents", "agents.json", "plugins.json"]) {
      const why = refuses((m) => saveIn(base(m), { [name]: "" }), /Remove it if it is not needed, .* or bind another host as reviewer/);
      assert.ok(why.startsWith(`there is \`${name}\` ${where}, and `), why);
    }
    passes((m) => saveIn(base(m), { "skills/a/SKILL.md": "x", "rules/a.md": "x", "plugin.json": "{}" }), where);
  }
  const hooks = (m) => path.join(m.code, ".agents", "hooks.json");
  for (const put of [(at) => fs.writeFileSync(at, '{"h":{"enabled":false}}'), (at) => fs.writeFileSync(at, "secret"), (at) => fs.mkdirSync(at), (at) => fs.symlinkSync("nowhere", at)]) {
    refuses((m) => (fs.mkdirSync(path.dirname(hooks(m))), put(hooks(m))), /there is `hooks\.json` in this repository/);
  }
  for (const [dir, where] of [["code", "this"], ["ops", "the operational"], ["top", "the operational"]]) refuses((m) => saveIn(m[dir], { ".gemini/config.json": "{}" }), new RegExp(`there is \`\\.gemini/config\\.json\` in ${where} repository`));
  // Above the repositories nothing counts, and neither does a folder below the checkout.
  passes((m) => saveIn(m.dir, { ".agents/hooks.json": "{}" }));
  passes((m) => saveIn(m.code, { "sub/.agents/hooks.json": "{}" }));
});

test("a plugin with a sign-in of its own is refused by presence, and that file is never opened", (t) => {
  const opened = [];
  const { openSync } = fs;
  t.mock.method(fs, "openSync", (file, ...rest) => (opened.push(path.basename(file)), openSync(file, ...rest)));
  const plugin = (base) => (m) => path.join(base(m), "plugins", "secret-plugin");
  for (const [name, source] of [["auth.json", "by Antigravity's documentation "], ["remote_auth.json", "Antigravity's changelog names it "]]) {
    for (const [base, where] of WALK) {
      const why = refuses((m) => saveIn(plugin(base)(m), { "plugin.json": "{}", [name]: '{"providers":{"secret":{}}}' }), /Remove it if it is not needed, .* or bind another host as reviewer$/);
      assert.ok(why.startsWith(`there is \`${name}\` of a plugin ${where}, and ${source}`), why);
      passes((m) => saveIn(base(m), { [name]: "{}" }), where); // only a plugin has this one
    }
    const at = (m) => path.join(plugin(WALK[0][0])(m), name);
    const puts = [(f) => fs.writeFileSync(f, ""), (f) => fs.mkdirSync(f), (f) => fs.symlinkSync("nowhere", f), (f) => (fs.writeFileSync(f, "secret"), fs.chmodSync(f, 0))];
    for (const put of puts) assert.ok(refuses((m) => (fs.mkdirSync(path.dirname(at(m)), { recursive: true }), put(at(m))), /of a plugin in this repository/).startsWith(`there is \`${name}\``));
    assert.ok(opened.includes("config.json") && !opened.includes(name));
  }
});

test("no file that is refused by presence or size is opened through another file that leads to it", (t) => {
  // Which files are opened, by what they are and not by their name.
  const which = (file) => ((s) => `${s.dev}:${s.ino}`)(fs.statSync(file));
  let opened = [];
  const { openSync } = fs;
  t.mock.method(fs, "openSync", (file, ...rest) => (opened.push(which(file)), openSync(file, ...rest)));
  const readers = [SETTINGS, CONFIG, PROJECT, "config/projects/other.json", "config/mcp_config.json"].map((name) => (m) => path.join(m.own, name));
  for (const [base, where] of WALK) {
    const plugin = (m) => path.join(base(m), "plugins", "secret-plugin");
    for (const [name, text, says] of [["auth.json", "{}", /there is `auth\.json` of a plugin/], ["remote_auth.json", "{}", /there is `remote_auth\.json` of a plugin/], ["mcp.json", `{"x":"${"secret".repeat(9)}"}`, /`mcp(?:_config)?\.json` .* is not empty/]]) {
      for (const reader of readers) {
        for (const link of [fs.symlinkSync, fs.linkSync]) {
          opened = [];
          const { why, m } = look((at) => {
            saveIn(plugin(at), { [name]: text });
            fs.rmSync(reader(at), { force: true });
            link(path.join(plugin(at), name), reader(at));
          });
          assert.match(why || "", says, where);
          assert.ok(!opened.includes(which(path.join(plugin(m), name))), `${name} ${where} through ${reader(m)}`);
        }
      }
    }
  }
  // The same record sees a good file that is reached through a link.
  opened = [];
  const { why, m } = look((at) => (fs.renameSync(readers[0](at), path.join(at.dir, "good")), fs.symlinkSync(path.join(at.dir, "good"), readers[0](at))));
  assert.equal(why, undefined);
  assert.ok(opened.includes(which(path.join(m.dir, "good"))));
});

test("a look stops as soon as its time is over", (t) => {
  let opened = 0;
  const { openSync } = fs;
  t.mock.method(fs, "openSync", (...args) => (opened++, openSync(...args)));
  const m = machine();
  saveIn(m.code, { ".agents/plugins/a/plugin.json": "{}", ".agents/plugins/b/mcp.json": "{}" });
  let asked = 0;
  assert.ok(savedState(m, () => (asked++, 1)).seen);
  const [all, files] = [asked, opened];
  assert.ok(all > files && files === 5, `${all} ${files}`);
  for (let n = 0; n < all; n++) {
    asked = opened = 0;
    assert.deepEqual(savedState(m, () => (asked++ < n ? 1 : 0)), { why: "agy's saved settings could not be looked at in time. Run the same command again" });
    assert.equal(asked, n + 1);
    assert.equal(opened, Math.max(0, n - (all - files)));
  }
});

test("an empty folder of plugins passes, and is the same as none", () => {
  for (const [base, where] of WALK) {
    const { m, seen } = look();
    fs.mkdirSync(path.join(base(m), "plugins"), { recursive: true });
    assert.deepEqual(savedState(m), { seen }, where);
    fs.mkdirSync(path.join(base(m), "plugins", "secret-plugin"));
    assert.notEqual(savedState(m).seen, seen, where);
  }
});

test("the walk follows links, and stops at what it cannot read", () => {
  const agents = (m) => path.join(m.code, ".agents");
  // The folder itself, the folder of the plugins, and one plugin, each as a link.
  for (const inside of ["", "plugins", "plugins/secret"]) {
    const link = (m) => path.join(agents(m), inside);
    const brings = inside ? (inside === "plugins" ? "p/hooks.json" : "hooks.json") : "hooks.json";
    refuses((m) => (saveIn(path.join(m.dir, "else"), { [brings]: "{}" }), fs.mkdirSync(path.dirname(link(m)), { recursive: true }), fs.symlinkSync(path.join(m.dir, "else"), link(m))), /there is `hooks\.json`/, inside);
    refuses((m) => (fs.mkdirSync(path.dirname(link(m)), { recursive: true }), fs.symlinkSync("nowhere", link(m))), FORM, inside);
  }
  refuses((m) => fs.writeFileSync(agents(m), "secret"), FORM);
  refuses((m) => saveIn(agents(m), { plugins: "secret" }), FORM);
  passes((m) => saveIn(agents(m), { "plugins/notes.txt": "secret" }));
  if (UNREADABLE) {
    for (const folder of [".agents", ".agents/plugins", ".agents/plugins/secret"]) {
      let closed;
      refuses((m) => (saveIn(m.code, { ".agents/plugins/secret/a": "" }), (closed = path.join(m.code, folder)), fs.chmodSync(closed, 0)), FORM, folder);
      fs.chmodSync(closed, 0o700);
    }
  }
  // The checkout alone, and a root inside it: each folder is looked at once.
  assert.ok(look((m) => saveIn(m.ops, { ".agents/hooks.json": "" }), (m) => ({ ...m, ops: null })).seen);
  assert.match(look((m) => saveIn(m.code, { "tasks/.agents/hooks.json": "" }), (m) => ({ ...m, ops: path.join(m.code, "tasks") })).why, /in the operational repository/);
});

const SHORTEST = '{"mcpServers":{"a":{"url":"b"}}}';
const server = (value) => JSON.stringify({ mcpServers: { secret: value } });

test("an MCP server is refused in every folder of the walk, and an empty file passes", () => {
  assert.equal(SHORTEST.length, 32);
  const EMPTY = ["", "\n", "{}", " {\n}\n", '{"mcpServers":{}}', '{\n  "mcpServers": {}\n}\n', '{\n    "mcpServers": {\n    }\n}\n'];
  for (const [base, where] of PLACES) {
    for (const name of where.startsWith("of a plugin") ? ["mcp_config.json", "mcp.json"] : ["mcp_config.json"]) {
      const why = refuses((m) => saveIn(base(m), { [name]: SHORTEST }), /bind another host as reviewer$/);
      assert.ok(why.startsWith(`\`${name}\` ${where} is not empty`), why);
      for (const text of EMPTY) passes((m) => saveIn(base(m), { [name]: text }), `${where} ${text}`);
    }
  }
  const at = (text) => (m) => saveIn(m.own, { "config/mcp_config.json": text });
  for (const text of [server({ command: "secret" }), server({ url: "https://secret.invalid" }), server({ command: "secret", disabled: true }), '{"mcpServers":{"x":{}}}', "secret", "[]", "null", "{", '{"other":{}}', " ".repeat(32)]) refuses(at(text), /an MCP server may be configured/, text);
  refuses(at('{\r\n    "mcpServers": {\r\n    }\r\n}\r\n'), /an MCP server may be configured/); // 34 bytes
  passes((m) => saveIn(m.code, { ".agents/mcp.json": SHORTEST })); // only a plugin has this one
  passes((m) => fs.rmSync(path.join(m.own, "config/mcp_config.json")));
  for (const put of [(f) => fs.mkdirSync(f), (f) => fs.symlinkSync("nowhere", f)]) refuses((m) => (fs.rmSync(path.join(m.own, "config/mcp_config.json")), put(path.join(m.own, "config/mcp_config.json"))), FORM);
});

test("a file large enough for a server is never opened, and a smaller one is read within its size", (t) => {
  const opened = [];
  const { openSync, fstatSync, readSync } = fs;
  t.mock.method(fs, "openSync", (file, ...rest) => (opened.push(path.basename(file)), openSync(file, ...rest)));
  const at = (m) => path.join(m.own, "config", "mcp_config.json");
  for (const text of [SHORTEST, " ".repeat(32), server({ env: { TOKEN: "secret" } })]) {
    refuses((m) => fs.writeFileSync(at(m), text), /does not read which one it is/);
    assert.ok(!opened.includes("mcp_config.json"), text);
  }
  if (UNREADABLE) refuses((m) => (fs.writeFileSync(at(m), SHORTEST), fs.chmodSync(at(m), 0)), /does not read which one it is/);
  assert.ok(!opened.includes("mcp_config.json"));
  passes();
  assert.ok(opened.includes("mcp_config.json"));

  // It grows, or is another file, between the look and the opening, and between that and the read.
  let file = null;
  let most = 0;
  const only = (fd) => file && fstatSync(fd).ino === fs.statSync(file).ino;
  t.mock.method(fs, "readSync", (fd, bytes, ...rest) => {
    if (only(fd)) most = Math.max(most, bytes.length);
    return readSync(fd, bytes, ...rest);
  });
  const during = (method, change) => {
    const { mock } = t.mock.method(fs, method, function (...args) {
      const mine = method === "openSync" ? args[0] === file : only(args[0]);
      const before = method === "openSync" && mine ? change() : null;
      const result = method === "openSync" ? openSync(...args) : fstatSync(...args);
      if (method !== "openSync" && mine) change();
      return before ?? result;
    });
    refuses((m) => ((file = at(m)), fs.writeFileSync(file, "{}")), FORM, method);
    file = null;
    mock.restore();
  };
  const grow = () => void fs.appendFileSync(file, server({ env: { TOKEN: "secret" } }));
  const replace = () => (fs.renameSync(file, `${file}.old`), fs.writeFileSync(file, "{}"), null);
  during("openSync", grow);
  during("openSync", replace);
  during("fstatSync", grow);
  assert.ok(most > 0 && most < 32, `asked for ${most} bytes`);
});

test("what a look returns changes with anything it read", () => {
  const m = machine();
  const first = savedState(m).seen;
  assert.equal(savedState(m).seen, first);
  for (const change of [save(SETTINGS, { model: "y" }), rules("project", { allow: ["read_file(/b)"] }), (at) => saveIn(at.code, { ".agents/plugins/p/plugin.json": "{}" })]) {
    const before = savedState(m).seen;
    change(m);
    assert.notEqual(savedState(m).seen, before);
  }
});
