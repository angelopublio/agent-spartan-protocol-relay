// A read-only Antigravity session through a whole run of the relay: what is saved on the machine,
// agy's version and lists, and the mode its footer names, at each of the three checkpoints. agy's
// own list of rules says nothing of what is saved, as the real one does not.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { judgeEmpty } from "../src/core/agy-permissions.mjs";
import { modeRefusal } from "../src/core/host-screen.mjs";
import * as S from "./agy-screens.mjs";
import {
  COUNTED, DONE, HX3_DONE, PROJECT, REVIEW, WRITABLE, assertStop, becomes, captureNames, failure, listed, lockText, notified, q, relay,
  runScenarios, saveIn, scenario, session, status, typed,
} from "./herdr-stand-in.mjs";

const MODEL = "gemini-4-neon";
const ROLES = [["reviewer", "reviewer.implementation"], ["arbiter", "arbiter.implementation"]];
const SETTINGS = "antigravity-cli/settings.json";
const CONFIG = "config/config.json";
const lines = (res, start) => res.calls.split("\n").filter((l) => l.startsWith(start));
const asked = (res) => res.calls.split("\n").filter((l) => /^(?:asks )?agy /.test(l)).map((l) => l.replace(/^asks /, "").split(" ").slice(1).join(" ").trim());
const ONE_CHECK = ["--version", "-p /permissions", "-p /hooks", "-p /agents"];
const sent = (res) => typed(res).filter((l) => !l.startsWith("pane run "));

// A review or an arbitration on Antigravity, in a world where nothing is saved.
function round(make, [role, binding] = ROLES[0], opts = {}) {
  const w = make({ agy: true, task: { role }, ...opts });
  fs.writeFileSync(path.join(w.code, "AGENTS.md"), `# x\n\n## Agent hosts\n\n| Binding | Host | Client context | Model | Effort |\n| --- | --- | --- | --- | --- |\n| ${binding} | Antigravity | personal | ${MODEL} | high |\n`);
  w.own = path.join(w.home, ".gemini");
  w.reviews = (over = {}) => relay(w, { agents: [session(w)], screen: S.IDLE, prompts: [":", becomes(w, DONE)], ...over });
  // What a call does when a file of agy's is saved right then.
  w.saves = (name, value) => {
    const from = path.join(w.dir, `saved-${Math.random().toString(36).slice(2)}`);
    fs.writeFileSync(from, typeof value === "string" ? value : JSON.stringify(value));
    return `cp ${q(from)} ${q(path.join(w.own, name))}`;
  };
  // What a call does when the session's screen is another one from then on.
  w.shows = (screen) => `printf '%s' ${q(screen)} > "$F/screen-sp-${session(w).name.split("-")[1]}-0042-${role}-impl"`;
  return w;
}
// `typed` says that the prompt is in the pane, where the lock keeps naming the round.
function assertKeptOut(w, res, says, { typed = false } = {}) {
  assertStop(res, says);
  assert.deepEqual(captureNames(w), []);
  if (!typed) assert.equal(lockText(w), null);
  assert.doesNotMatch(`${res.out}${notified(res).join("\n")}`, /secret/i);
}
const STARTED = /no agy session was started as sp-/;
const NOT_SENT = /HX-002 was not sent to \S+, whose pane w1:p9 is left open: /;
const BACK = /round of HX-002 is back in pane w1:p9, which is left open, but /;

// Where agy saves an allowed rule, by scope.
const RULE = {
  global: (rule) => [SETTINGS, { model: "x", permissions: { allow: [rule] } }],
  shared: (rule) => [CONFIG, { plugins: {}, userSettings: { globalPermissionGrants: { allow: [rule] } } }],
  project: (rule) => [PROJECT, { id: "a", name: "b", projectResources: {}, permissionGrants: { permissionGrants: { allow: [rule] } } }],
};

for (const [scope, holds] of Object.entries(RULE)) {
  scenario(`a rule saved in ${scope}, which agy does not list, is refused at each checkpoint`, async (make) => {
    for (const [i, rule] of ["mcp(made-up-secret/x)", "command(made-up-secret)"].entries()) {
      const says = new RegExp(`${rule.split("(")[0]}\\(…\\)\` in \`${scope}\``);
      const args = i ? ["--no-pane-guard"] : [];
      let w = round(make, ROLES[i]);
      const [name, value] = holds(rule);
      saveIn(w.own, { [name]: JSON.stringify(value) });
      let res = await w.reviews({ args });
      assertKeptOut(w, res, says);
      assert.match(res.out, STARTED);
      assert.deepEqual([asked(res), lines(res, "agent start "), lines(res, "pane close ")], [["--version"], [], ["pane close w1:p9"]]);

      w = round(make, ROLES[i]);
      res = await w.reviews({ args, starts: [`${w.saves(name, value)}; ${failure("agent_not_ready", "asks")}`] });
      assertKeptOut(w, res, says);
      assert.match(res.out, NOT_SENT);
      assert.deepEqual([asked(res), sent(res), lines(res, "pane close ")], [[...ONE_CHECK, "--version"], [], []]);

      w = round(make, ROLES[i]);
      res = await w.reviews({ args, prompts: [w.saves(name, value)] });
      assertKeptOut(w, res, says);
      assert.match(res.out, BACK);
      assert.deepEqual([lines(res, "agent prompt ").length, lines(res, "pane close ")], [1, []]);
    }
  });
}

scenario("the check asks agy in one order, and starts it for no list while something is saved that it would start", async (make) => {
  for (const role of ROLES) {
    const w = round(make, role);
    const res = await w.reviews();
    assert.equal(res.status, 0, res.out);
    assert.deepEqual(asked(res), [...ONE_CHECK, ...ONE_CHECK, ...ONE_CHECK]);
    assert.equal(captureNames(w).length, 1);
  }
  for (const [where, file, says] of [
    ["own", { "config/mcp_config.json": '{"mcpServers":{"secret":{"command":"secret"}}}' }, /`mcp_config\.json` in agy's own folder is not empty/],
    ["own", { "config/plugins/secret/mcp.json": '{"mcpServers":{"secret":{"command":"secret"}}}' }, /`mcp\.json` of a plugin in agy's own folder/],
    ["own", { [SETTINGS]: '{"statusLine":{"command":"secret"}}' }, /`statusLine` in `~\/\.gemini/],
    ["own", { "config/hooks.json": "{}" }, /there is `hooks\.json` in agy's own folder/],
    ["own", { "config/plugins/secret/auth.json": '{"providers":{"secret":{}}}' }, /there is `auth\.json` of a plugin in agy's own folder/],
    ["code", { ".agents/plugins/secret/remote_auth.json": '{"secret":{}}' }, /there is `remote_auth\.json` of a plugin in this repository/],
    ["code", { ".agents/hooks.json": "{}" }, /there is `hooks\.json` in this repository/],
    ["ops", { ".agents/agents/secret.md": "secret" }, /there is `agents` in the operational repository/],
  ]) {
    const w = round(make);
    saveIn(w[where], file);
    const res = await w.reviews();
    assertKeptOut(w, res, says);
    assert.match(res.out, STARTED);
    assert.deepEqual([asked(res), lines(res, "agent start ")], [["--version"], []]);
  }
});

test("agy's lists of hooks and agents have to be there and empty", () => {
  for (const name of ["hooks", "agents"]) {
    assert.equal(judgeEmpty(listed(name), name), null);
    const why = judgeEmpty(listed(name, ["made-up-secret"]), name);
    assert.ok(why.startsWith(`agy lists ${name} of its own`) && why.endsWith("bind another host as reviewer") && !/secret/.test(why), why);
    assert.match(judgeEmpty(listed(name).replace('"num_turns":0', '"num_turns":1'), name), /^agy did not list its/);
    assert.match(judgeEmpty(listed(name).replace("{", '{"num_turns":0,'), name), /^agy did not list its/);
    for (const text of ["", "secret", "null", "[]", "{}", listed(name === "hooks" ? "agents" : "hooks"), JSON.stringify({ command: { data: { [name]: {} } } }), JSON.stringify({ command: { data: { [name]: [], secret: 1 } } }), JSON.stringify({ command: { data: [] } }), JSON.stringify({ response: "secret", num_turns: 1 })]) {
      const form = judgeEmpty(text, name);
      assert.ok(form.startsWith(`agy did not list its ${name} in the form the relay knows. Start agy once in the checkout`) && !/secret/.test(form), form);
    }
  }
});

scenario("a hook or an agent that agy lists stops a review, and so does a list it does not give", async (make) => {
  for (const [over, says] of [
    [{ hooks: listed("hooks", [{ name: "secret", enabled: false }]) }, /agy lists hooks of its own/],
    [{ custom: listed("agents", ["secret"]) }, /agy lists agents of its own/],
    [{ hooks: "secret" }, /agy did not list its hooks/],
    [{ at: { "agy-agents.1": "echo secret >&2; exit 3" } }, /agy could not validate the launch arguments/],
  ]) {
    const w = round(make);
    const res = await w.reviews(over);
    assertKeptOut(w, res, says);
    assert.deepEqual([lines(res, "agent start "), lines(res, "pane close ")], [[], ["pane close w1:p9"]]);
  }
});

const EXAMINED = /this agy or this system is not one the relay has examined for a read-only session, which is agy 1\.6\.4 on macOS\. Update the relay when a release knows it, or bind another host as reviewer/;
scenario("only an examined version on an examined system is asked anything else", async (make) => {
  for (const [over, first] of [
    [{ version: "1.6.3\n" }, ["--version"]],
    [{ version: "1.6.5\n" }, ["--version"]],
    [{ version: "1.6.4 secret\n" }, ["--version"]],
    [{ version: "" }, ["--version"]],
    [{ at: { "agy-version.1": "echo secret >&2; exit 1" } }, ["--version"]],
    [{ system: "linux" }, []],
    [{ system: "win32" }, []],
  ]) {
    const w = round(make);
    saveIn(w.own, { [SETTINGS]: "secret" }); // which would be another refusal
    const res = await w.reviews(over);
    assertKeptOut(w, res, EXAMINED);
    assert.match(res.out, STARTED);
    assert.deepEqual([asked(res), lines(res, "agent start ")], [first, []]);
  }
  // Another version, and another file of the same version, between two checkpoints.
  const update = 'cp "$F/../bin/agy" "$F/new"; mv "$F/new" "$F/../bin/agy"';
  for (const [change, says, more] of [[`echo 1.6.5 > "$F/agy-version"`, EXAMINED, ["--version"]], [update, /agy is another file than when this session was checked first, as after an update\. Run the same command again/, []]]) {
    let w = round(make);
    let res = await w.reviews({ at: { "agent-start.1": change } });
    assertKeptOut(w, res, says);
    assert.match(res.out, NOT_SENT);
    assert.deepEqual(asked(res), [...ONE_CHECK, ...more]);
    w = round(make);
    res = await w.reviews({ prompts: [change] });
    assertKeptOut(w, res, says);
    assert.match(res.out, BACK);
    assert.deepEqual(asked(res), [...ONE_CHECK, ...ONE_CHECK, ...more]);
  }
});

scenario("the empty folder of plugins that agy makes after its first start stops nothing", async (make) => {
  const w = round(make);
  const res = await w.reviews({ at: { "agy-hooks.1": `mkdir ${q(path.join(w.own, "config", "plugins"))}` } });
  assert.equal(res.status, 0, res.out);
  assert.equal(captureNames(w).length, 1);
});

scenario("what changes while the check runs is refused, and its one limit holds for all of it", async (make) => {
  let w = round(make);
  let res = await w.reviews({ at: { "agy-hooks.1": w.saves(SETTINGS, { model: "another" }) } });
  assertKeptOut(w, res, /agy's saved settings changed while the relay looked at them\. Run the same command again/);
  assert.deepEqual([asked(res), lines(res, "agent start ")], [ONE_CHECK, []]);
  w = round(make);
  res = await w.reviews({ at: { "agy-agents.1": w.saves(...RULE.project("mcp(secret/x)")) } });
  assertKeptOut(w, res, /`mcp\(…\)` in `project`/);
  assert.deepEqual([asked(res), lines(res, "agent start ")], [ONE_CHECK, []]);
  // The first list takes more than all of the time, so agy is not started again.
  w = round(make);
  res = await w.reviews({ at: { "agy.1": "pass 31" } });
  assertKeptOut(w, res, /agy did not answer in time/);
  assert.deepEqual([asked(res), lines(res, "agent start ")], [["--version", "-p /permissions"], []]);
  // The last one does, so the files are not looked at again.
  w = round(make);
  res = await w.reviews({ at: { "agy-agents.1": "pass 31" } });
  assertKeptOut(w, res, /agy's saved settings could not be looked at in time\. Run the same command again/);
  assert.deepEqual([asked(res), lines(res, "agent start ")], [ONE_CHECK, []]);
});

scenario("an agy that is replaced while the check runs is asked nothing more, and the check does not pass", async (make) => {
  const update = 'cp "$F/../bin/agy" "$F/new"; mv "$F/new" "$F/../bin/agy"';
  for (const [n, call] of [["agy-version", 1], ["agy", 2], ["agy-hooks", 3], ["agy-agents", 4]].entries()) {
    for (const checkpoint of n % 2 ? [1, 3] : [1, 2]) {
      const w = round(make, ROLES[n % 2]);
      const res = await w.reviews({ at: { [`${call[0]}.${checkpoint}`]: update } });
      assertKeptOut(w, res, /agy is another file than when this session was checked first/);
      assert.match(res.out, [STARTED, NOT_SENT, BACK][checkpoint - 1]);
      assert.deepEqual(asked(res), [...Array(checkpoint - 1).fill(ONE_CHECK).flat(), ...ONE_CHECK.slice(0, call[1])]);
    }
  }
});

const MOVING = ["GEMINI_HOME", "ANTIGRAVITY_GEMINI_DIR", "ANTIGRAVITY_APP_DATA_DIR", "ANTIGRAVITY_CONFIG_REL_DIR", "JETSKI_APP_DATA_DIR", "ANTIGRAVITY_LS_ADDRESS", "ANTIGRAVITY_CSRF_TOKEN"];
scenario("a variable that may move agy's configuration is refused in the pane and never reaches the check", async (make) => {
  for (const name of MOVING) {
    const w = round(make);
    const res = await w.reviews({ at: { "pane-run.1": `export ${name}=/made-up-secret` } });
    assertKeptOut(w, res, /the shell of the new pane has a variable set that may move agy's configuration or name a server for it/);
    assert.ok(res.out.includes(`\`${name}\``));
    assert.deepEqual([asked(res), lines(res, "agent start "), lines(res, "pane close ")], [[], [], ["pane close w1:p9"]]);
  }
  // The relay may itself run inside agy. The pane of the stand-in would inherit them, a real one not.
  let w = round(make);
  Object.assign(w.env, Object.fromEntries(MOVING.map((name) => [name, "/made-up-secret"])));
  let res = await w.reviews({ at: { "pane-run.1": `unset ${MOVING.join(" ")}` } });
  assert.equal(res.status, 0, res.out);
  assert.equal(fs.readFileSync(path.join(w.fake, "moving"), "utf8"), "");
  // A producer is not judged by them.
  w = round(make, ["implementer", "implementer"], { task: WRITABLE });
  res = await w.reviews({ agents: [], at: { "pane-run.1": "export GEMINI_HOME=/x" }, prompts: [becomes(w, HX3_DONE)] });
  assert.equal(res.status, 0, res.out);
  assert.deepEqual(asked(res).filter((a) => ONE_CHECK.includes(a)), []);
});

const NARROW = S.box("", { width: 57 });
const NARROW_TEXT = S.box("made-up text", { left: "", width: 57 });
const OTHER_MODES = { "accept-edits": S.EDITS, auto: S.box("", { right: "auto · Gemini Neon · high" }), "no mode": S.box("", { right: "" }), "an unknown footer": S.STRANGE, "another word": S.box("", { right: "planned · Gemini Neon · high" }), "other sessions that hide it": S.OTHER_WAITS_NARROW, blank: "\n" };
test("the footer names the mode, idle and with text, and any other footer does not", () => {
  for (const screen of [S.IDLE, S.HINTED, S.NOTICE, S.WIDE, NARROW, NARROW_TEXT, S.OTHER_WAITS, S.held("some prompt")]) assert.equal(modeRefusal("agy", screen), null, screen);
  for (const [what, screen] of [...Object.entries(OTHER_MODES), ["text, in another mode", S.box("text", { left: "", right: "accept-edits · Gemini Neon · high" })], ["nothing read", null], ["empty", ""], ["a question", S.COMMAND], ["working", S.WORKING], ["words above the box", `plan · Gemini Neon · high\n${S.EDITS}`], ["two lines", `${S.IDLE}plan · Gemini Neon · high\n`]]) {
    assert.match(modeRefusal("agy", screen) || "", /does not say that it is in the mode `plan`\. Make that pane wider/, what);
  }
});

const PLAN = /the footer of its pane does not say that it is in the mode `plan`/;
scenario("a session that does not show the mode plan gets no prompt, and its round does not count", async (make) => {
  for (const [i, screen] of [S.EDITS, S.box("", { right: "" }), S.STRANGE, "\n"].entries()) {
    for (const args of [[], ["--no-pane-guard"]]) {
      let w = round(make, ROLES[i % 2]);
      let res = await w.reviews({ args, screen });
      assertKeptOut(w, res, PLAN);
      assert.match(res.out, NOT_SENT);
      assert.deepEqual([sent(res), lines(res, "pane close ")], [[], []]);
      if (i) continue; // the round waits while its footer is unknown, and the modes are enough here
      w = round(make, ROLES[i % 2]);
      res = await w.reviews({ args, prompts: [w.shows(screen)] });
      assertKeptOut(w, res, PLAN);
      assert.match(res.out, BACK);
    }
  }
  const w = round(make);
  const res = await w.reviews({ screen: NARROW });
  assert.equal(res.status, 0, res.out);
  assert.deepEqual(captureNames(w), [COUNTED]);
});

scenario("a change of the repository is reported whatever the check says", async (make) => {
  for (const [does, also] of [[(w) => w.saves(...RULE.project("mcp(secret/x)")), /Also, agy has a permission rule that allows `mcp\(…\)`/], [() => `echo 1.6.5 > "$F/agy-version"`, /Also, this agy or this system/], [(w) => w.shows(S.EDITS), /Also, the footer of its pane/]]) {
    const w = round(make);
    const res = await w.reviews({ prompts: [`${does(w)}; echo x > ${q(path.join(w.code, "new"))}`] });
    assertKeptOut(w, res, /the read-only reviewer changed the working tree; /);
    assert.match(res.out, also);
  }
});

const STALLED = failure("agent_prompt_stalled", "no activity");
scenario("no Enter is pressed when the agent has started meanwhile or the mode is another one", async (make) => {
  for (const [i, args] of [[], ["--no-pane-guard"]].entries()) {
    const start = async (then, over) => {
      const w = round(make, ROLES[i]);
      const prompt = `/spartan Open \`spartan/tasks/0042-x.md\` (handoff ${REVIEW}).\n\nAct as ${ROLES[i][0]}. Do the round.\n\nPaths under \`spartan/\` and \`.spartan-relay/\` are relative to the operational root: \`${w.ops}\`.\n\nEnd your response with one final line that reads SPARTAN-VERDICT: followed by that verdict.`;
      const full = S.held(prompt);
      w.prompt = prompt;
      return [w, await w.reviews({ args, prompts: [{ raw: `${w.shows(full)}; ${STALLED}` }, becomes(w, DONE)], at: { "agy.3": w.shows(then(full)) }, ...over(w) })];
    };
    // It started, so the round goes on. When it is back, the mode is read as after any round.
    for (const [end, says] of [[S.IDLE, null], [S.EDITS, PLAN]]) {
      const [w, res] = await start(() => S.WORKING, (w) => ({ waits: [`${w.shows(end)}; ${status("working")}`] }));
      assert.deepEqual(lines(res, "agent send-keys "), []);
      if (says) assertKeptOut(w, res, says);
      else assert.equal(res.status, 0, res.out);
      assert.equal(captureNames(w).length, says ? 0 : 1);
      if (says) assert.match(res.out, BACK);
    }
    // The prompt still sits there, and the footer names another mode or none.
    for (const footer of ["accept-edits · Gemini Neon · high", "something else"]) {
      const [w, res] = await start((full) => full.replace(/plan · .*\n$/, `${footer}\n`), () => ({}));
      assertKeptOut(w, res, /HX-002's prompt is still unsent in the input box of \S+ \(pane w1:p9\), and it must not be sent: the footer of its pane/, { typed: true });
      assert.deepEqual([lines(res, "agent send-keys "), lines(res, "pane close ")], [[], []]);
    }
    // The round's time is over before the check, which starts no agy then, or while the box is read after it.
    const limit = [...args, "--review-timeout-min", "10"];
    const [late, over] = await start((full) => full, (w) => ({ args: limit, prompts: [{ raw: `${w.shows(S.held(w.prompt))}; pass 600; ${STALLED}` }] }));
    assertKeptOut(late, over, /did not finish within 10 min: whether/, { typed: true });
    assert.deepEqual([asked(over), lines(over, "agent send-keys ")], [[...ONE_CHECK, ...ONE_CHECK], []]);
    const nextRead = `n=$(cat "$F/count.agent-read"); echo 'pass 600' > "$F/at.agent-read.$((n+1))"`;
    const [during, stop] = await start((full) => full, () => ({ args: limit, at: { "agy.3": nextRead } }));
    assertKeptOut(during, stop, /did not finish within 10 min: whether/, { typed: true });
    assert.deepEqual([asked(stop), lines(stop, "agent send-keys ")], [[...ONE_CHECK, ...ONE_CHECK, ...ONE_CHECK], []]);
  }
});

runScenarios("Antigravity: a read-only session at its three checkpoints");
