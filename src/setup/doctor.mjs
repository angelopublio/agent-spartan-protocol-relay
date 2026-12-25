// `spartan-relay doctor`: reports what is ready and what is missing, and changes nothing.
import fs from "node:fs";
import path from "node:path";
import { readBindings } from "../core/bindings.mjs";
import { accessArgs, loadHosts, resolveHost } from "../core/hosts.mjs";
import { lockPath } from "../core/lock.mjs";
import { OPS_SETTING, canonical, insideCode, operationalRoot, repoRoot, sameRepository } from "../core/roots.mjs";
import { describeLimit, reviewLimit } from "../core/tasks-section.mjs";
import {
  AGENTS, MIN_HERDR, MIN_NODE_MAJOR, PLUGIN_ID, agentCommands, antigravitySkill, cursorOverride, herdrPlugin, herdrVersion, output, skillDirs, skillInstalled, skillMissing, versionAtLeast, which, withoutHardLinks,
} from "./environment.mjs";
import { taskFileRows } from "./task-files.mjs";
import { NOT_TRUSTED, TRUSTED, folderTrust, recordsTrust, trustCommand } from "./trust.mjs";

const SKILL_HINTS = {
  spartan: "run setup, or install the Agent Spartan Protocol skill",
  "spartan-relay-cockpit": "run setup, or npx skills add angelopublio/agent-spartan-protocol-relay --skill spartan-relay-cockpit -g",
};

// One doctor row for a skill under a host's skill folder. A single usable installation passes.
// A copy whose SKILL.md names files that are not beside it fails, and so does a second
// installation of the same name: the row says which copy is incomplete.
export function skillCheck(dir, name, hosts) {
  const who = hosts.join(", ");
  const report = skillInstalled(dir, name);
  if (!report.installations.length) {
    return { ok: false, label: `skill ${name} in ${dir} (${who})`, hint: SKILL_HINTS[name] || "run setup" };
  }
  if (report.installations.length === 1) {
    const one = report.installations[0];
    const where = one.dir === path.join(dir, name) ? dir : one.dir;
    if (one.usable) return { ok: true, label: `skill ${name} in ${where} (${who})`, hint: "" };
    return {
      ok: false,
      label: `skill ${name} in ${where} (${who}) is not usable`,
      hint: `missing ${one.missing.join(", ")}; reinstall the skill so the files SKILL.md references are beside it`,
    };
  }
  const parts = report.installations.map((install) =>
    install.usable ? `${install.dir} is usable` : `${install.dir} is incomplete, missing ${install.missing.join(", ")}`,
  );
  const mixed = report.installations.some((install) => install.symlink) && report.installations.some((install) => !install.symlink);
  const note = mixed ? " A search that does not follow symlinks finds a real directory and misses a symlinked one." : "";
  const incomplete = report.installations.filter((install) => !install.usable);
  const action = incomplete.length
    ? ` Remove the incomplete installation${incomplete.length > 1 ? "s" : ""}.`
    : " Keep a single installation.";
  return {
    ok: false,
    label: `skill ${name} is installed ${report.installations.length} times under ${dir} (${who})`,
    hint: `${parts.join("; ")}.${note}${action}`,
  };
}

// The same row for Antigravity, about the one copy it would load. A copy nested deeper does not
// count, and neither does a complete one that a folder higher in its order hides.
export function antigravitySkillCheck(name, cwd) {
  const { folders, dir, both } = antigravitySkill(name, cwd);
  if (both) return { ok: false, label: `skill ${name} is in two folders (Antigravity)`, hint: `${both.join(" and ")}: it is not known which one agy loads, so a run stops. Keep one of them` };
  if (!dir) return { ok: false, label: `skill ${name} (Antigravity)`, hint: `not directly in ${folders.join(", ")}; ${SKILL_HINTS[name] || "run setup"}` };
  const missing = skillMissing(dir) || ["SKILL.md"];
  if (!missing.length) return { ok: true, label: `skill ${name} in ${path.dirname(dir)} (Antigravity)`, hint: "" };
  return { ok: false, label: `skill ${name} in ${dir} (Antigravity) is not usable`, hint: `missing ${missing.join(", ")}; agy loads this copy before any other, so reinstall or remove it` };
}

// One doctor row for a folder a bound host works in. Trusting it is the human's decision, so
// the row gives the command and nothing runs it. A record that cannot be read is no failure: a
// run reads the host's own question off its pane in any case.
export function trustRow({ host, kind, folder, cwd, env }) {
  const { state, file } = folderTrust({ kind, folder, cwd, env });
  if (state === TRUSTED) return { ok: true, label: `${host} trusts ${folder} (${file})`, hint: "" };
  const settle = `to settle it, run \`${trustCommand({ kind, folder, env })}\` and answer there`;
  const grok = kind === "grok" ? "; start it without a sandbox, which would keep it from saving the answer, and if it opens without asking, nothing is needed there" : "";
  if (state === NOT_TRUSTED) return { ok: false, label: `${host} does not trust ${folder} yet (${file})`, hint: `${settle}${grok}` };
  return { ok: null, label: `Could not check whether ${host} trusts ${folder}`, hint: `looked at ${file}; ${settle}${grok}` };
}

function repositoryOf(cwd) {
  try {
    return repoRoot(cwd);
  } catch {
    return null;
  }
}

// Returns a list of { ok, label, hint } checks. `ok` is true, false, or null for information.
export function checks({ cwd = process.cwd() } = {}) {
  const out = [];
  const add = (ok, label, hint = "") => out.push({ ok, label, hint });

  const nodeMajor = Number(process.versions.node.split(".")[0]);
  add(nodeMajor >= MIN_NODE_MAJOR, `Node.js ${process.versions.node}`, `Node.js ${MIN_NODE_MAJOR} or newer is required`);
  add(Boolean(which("git")), "Git", "install Git");
  const hv = herdrVersion();
  add(Boolean(hv) && versionAtLeast(hv, MIN_HERDR), hv ? `herdr ${hv}` : "herdr", `install herdr ${MIN_HERDR} or newer: https://herdr.dev`);
  add(Boolean(which("spartan-relay")), "spartan-relay command on PATH", "run setup, or npm install -g github:angelopublio/agent-spartan-protocol-relay");
  const plugin = hv ? herdrPlugin() : null;
  add(Boolean(plugin), `herdr plugin ${PLUGIN_ID}${plugin ? ` ${plugin.version} (${plugin.source?.kind || "installed"})` : ""}`, "run setup, or herdr plugin install angelopublio/agent-spartan-protocol-relay/adapters/herdr");

  const agents = AGENTS.filter((a) => which(a.command));
  add(agents.length ? true : false, `Agent CLIs: ${agents.map((a) => a.host).join(", ") || "none found"}`, `install at least one of ${agentCommands(", ")}`);
  for (const { dir, hosts } of skillDirs(agents)) {
    for (const skill of ["spartan", "spartan-relay-cockpit"]) {
      const skillRow = skillCheck(dir, skill, hosts);
      add(skillRow.ok, skillRow.label, skillRow.hint);
    }
  }
  if (agents.some((a) => a.host === "Antigravity")) {
    for (const skill of ["spartan", "spartan-relay-cockpit"]) {
      const skillRow = antigravitySkillCheck(skill, cwd);
      add(skillRow.ok, skillRow.label, skillRow.hint);
    }
  }
  if (agents.some((a) => a.host === "Cursor")) {
    const c = cursorOverride();
    add(c.state === "current" ? true : c.state === "missing" ? false : null, `Cursor detection fix: ${c.state}`, c.state === "missing" ? "run setup, or the herdr plugin action Spartan: install Cursor detection fix" : c.state === "different" ? `${c.target} differs from the shipped fix; review it` : "");
  }

  const repo = repositoryOf(cwd);
  if (repo) {
    add(null, `Repository ${path.basename(repo)}`);
    // `ops` is null when a run would stop over where the tasks are: nothing is then checked
    // against the checkout in its place, because a run would not use it either.
    const codeReal = canonical(repo);
    let ops = null;
    let configured = false;
    try {
      const root = operationalRoot(repo);
      // Only for another repository: with a folder of this one, that value would stop the next run.
      const suggest = root.configured && !root.storage && !sameRepository(repo, root.ops);
      ({ ops, configured } = root);
      add(true, `Operational root: ${configured ? `${ops} (${OPS_SETTING})` : "this checkout"}`);
      if (suggest) add(null, "AGENTS.md does not say where the tasks are", "add Storage: external under ## Spartan tasks");
    } catch (e) {
      add(false, `Operational root (${OPS_SETTING})`, e.message);
    }
    try {
      add(true, `Review limit: ${describeLimit(reviewLimit(repo))}`);
    } catch (e) {
      add(false, "Review limit", e.message);
    }
    const external = Boolean(ops) && ops !== codeReal;
    if (configured) {
      try {
        const locks = path.dirname(lockPath(ops, "0000"));
        const type = withoutHardLinks(locks);
        if (type) add(false, `The run lock's folder ${locks} is on a file system without hard links (${type})`, "a run stops before any agent opens; keep the repository that holds the operational root on a disk that has them");
      } catch {
        /* it cannot be told, and a run says so itself */
      }
    }
    let bindings = null;
    try {
      bindings = readBindings(repo);
      add(Boolean(bindings), "AGENTS.md has an ## Agent hosts table", "add one; see the README");
    } catch (e) {
      add(false, "AGENTS.md ## Agent hosts table", e.message);
    }
    if (bindings) {
      const hosts = loadHosts(repo);
      const bound = new Set();
      for (const b of Object.values(bindings)) {
        let host = null;
        try {
          host = resolveHost(hosts, b.host);
        } catch {
          /* reported below */
        }
        if (host) bound.add(host);
        const cli = AGENTS.find((a) => a.host === host)?.command;
        let refused = null;
        if (host && external) {
          try {
            accessArgs({ host, kind: hosts[host].kind, mode: /^(reviewer|arbiter)\./.test(b.binding) ? "reviewer" : "producer", opsRoot: ops });
          } catch (e) {
            refused = e.message;
          }
        }
        add(!refused && Boolean(cli && which(cli)), `${b.binding}: ${b.host}, ${b.model} ${b.effort}`, refused || (host ? `${cli} is not on PATH` : `unknown host ${b.host}`));
      }
      for (const host of bound) {
        const { kind, env } = hosts[host];
        if (!recordsTrust(kind)) continue;
        // Claude Code asks about the operational root too. Antigravity is also given that folder, but was
        // not seen to ask about it.
        for (const folder of [repo, ...(external && kind === "claude" ? [ops] : [])]) {
          const row = trustRow({ host, kind, folder, cwd: repo, env });
          add(row.ok, row.label, row.hint);
        }
      }
    }
    // Captures have to be ignored only where they would enter the tree a reviewer is checked
    // against, which an operational root outside the checkout never does.
    const captures = ops && insideCode({ codeReal, ops }, ".spartan-relay");
    if (captures) add(output("git", ["-C", codeReal, "check-ignore", "-q", `${captures}/x`]) !== null, `${captures}/ is git-ignored`, `add ${captures}/ to .gitignore`);
    if (ops) add(fs.existsSync(path.join(ops, "spartan", "tasks")) ? true : null, `spartan/tasks/ exists${external ? " in the operational root" : ""}`, "created by the first Spartan round");
    if (ops) for (const row of taskFileRows(ops)) add(row.ok, row.label, row.hint);
  }
  if (process.env.HERDR_ENV !== "1") add(null, "Not inside a herdr pane: run the relay from one");
  return out;
}

export function doctor(opts) {
  const results = checks(opts);
  for (const r of results) {
    const mark = r.ok === true ? "✔" : r.ok === false ? "✖" : "•";
    process.stdout.write(`${mark} ${r.label}${r.ok === false && r.hint ? `\n    → ${r.hint}` : r.ok === null && r.hint ? ` (${r.hint})` : ""}\n`);
  }
  const failed = results.filter((r) => r.ok === false).length;
  process.stdout.write(failed ? `\n${failed} item(s) need attention.\n` : "\nReady.\n");
  return failed === 0;
}
