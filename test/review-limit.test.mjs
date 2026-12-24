// How many reviews a phase may take: where the number comes from, which lines are refused, and
// the commands that never need it. What a run does with it is in external.test.mjs.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Stop } from "../src/core/errors.mjs";
import { describeLimit, reviewLimit } from "../src/core/tasks-section.mjs";

const BIN = fileURLToPath(new URL("../bin/spartan-relay.mjs", import.meta.url));
const DIR = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "spartan-relay-limit-")));
after(() => fs.rmSync(DIR, { recursive: true, force: true }));

const AGENTS = path.join(DIR, "AGENTS.md");
const says = (...lines) => fs.writeFileSync(AGENTS, ["# R", "", "## Spartan tasks", "", "Storage: repository", ...lines, "", "## Other", "", "Review cycles: 9", ""].join("\n"));
const limit = (option) => describeLimit(reviewLimit(DIR, option));

test("the limit comes from the option, then the line, then the default", () => {
  says("Review cycles: 5");
  assert.deepEqual(reviewLimit(DIR), { limit: 5, origin: "AGENTS.md" });
  assert.equal(limit(), "5 per phase (AGENTS.md)");
  assert.equal(limit(3), "3 per phase (--max-cycles)"); // the default's number, and still the option's
  assert.equal(limit(7), "7 per phase (--max-cycles)");

  const absent = [
    () => says(),
    () => says("Review cycle: 5"), // another name is another line
    () => fs.writeFileSync(AGENTS, "# R\n\nReview cycles: 5\n"),
    () => fs.rmSync(AGENTS),
  ];
  for (const change of absent) {
    change();
    assert.equal(limit(), "3 per phase (default)");
    assert.equal(limit(2), "2 per phase (--max-cycles)");
  }
});

test("the line is read in the spellings Markdown gives it", () => {
  for (const line of ["Review cycles: 12", "review cycles:12", "- Review Cycles: 12", "* **Review cycles:** 12", "+ **Review cycles**: `12`", "- **Review cycles: 12**", "Review cycles: **12**", "Review cycles: _12_", "Review cycles: **`12`**", "`Review cycles: 12`", "  Review cycles : 12  ", "Review cycles: 12\r"]) {
    says(line);
    assert.equal(limit(), "12 per phase (AGENTS.md)", line);
  }
  says(`Review cycles: ${Number.MAX_SAFE_INTEGER}`);
  assert.equal(reviewLimit(DIR).limit, Number.MAX_SAFE_INTEGER);
});

test("every line that is not one whole number stops, with or without the option, and says how to correct it", () => {
  for (const value of [": 0", ": -1", ": 2.5", ": 03", ": 1e1", ": three", ": 3 reviews", ": 9007199254740992", ": 1_0", ": 1*0", ": 1`0", ": 1**0", ": 1_0_0", ":", "", " 3", " = 3", ": 3\nReview cycles: 3", ": 3\n- Review cycles: 5"]) {
    const line = `Review cycles${value}`;
    says(line);
    for (const option of [null, 2]) {
      assert.throws(
        () => reviewLimit(DIR, option),
        (e) => {
          assert.ok(e instanceof Stop, line);
          for (const text of line.split("\n")) assert.ok(e.message.includes(`"${text.replace(/^- /, "")}"`), e.message);
          assert.match(e.message, /Write one line such as "Review cycles: 3", or no such line for the default, 3$/);
          return true;
        },
        line,
      );
    }
  }
  says("- **Review cycles:** **1**0"); // what is left of the emphasis shows what is wrong
  assert.throws(() => reviewLimit(DIR), /AGENTS\.md says "Review cycles: 1\*\*0" under/);
  says("Review cycles: 3");
  assert.equal(limit(), "3 per phase (AGENTS.md)");
});

test("ops-root and agent-name answer the same with a line that is not valid", () => {
  execFileSync("git", ["-C", DIR, "init"], { stdio: "ignore" });
  fs.mkdirSync(path.join(DIR, "spartan", "tasks"), { recursive: true });
  const answers = () => [["ops-root"], ["agent-name", "0042", "planner"]].map((args) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [BIN, ...args], { cwd: DIR, encoding: "utf8" });
    return [status, stdout, stderr];
  });
  says();
  const without = answers();
  assert.deepEqual(without.map(([status]) => status), [0, 0]);
  says("Review cycles: three");
  assert.deepEqual(answers(), without);
});
