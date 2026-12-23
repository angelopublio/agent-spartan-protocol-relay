// What the relay reads from the `## Spartan tasks` section of AGENTS.md: the lines `Storage`,
// for roots.mjs, and `Review cycles`, here. The rest of the section is for the cockpit.
//
// The two are asked for apart: only a run and `doctor` need the review limit, so a line that is
// not valid there never stops a command that only asks where the tasks are.
import fs from "node:fs";
import path from "node:path";
import { Stop } from "./errors.mjs";

export const DEFAULT_REVIEW_LIMIT = 3;

const EMPHASIS = /[*_`]+/g;
// All of it but a run between two digits: dropping that one would read `1_0` as 10.
const EMPHASIS_AROUND_NUMBERS = /(?<![\d*_`])[*_`]+|[*_`]+(?![\d*_`])/g;

// Every line of the section that gives `name`, as the value it gives. A line that begins with
// the name and gives no value after a colon counts as well, with the text it has: read as
// absent, a slip in a setting would silently become its default.
// `emphasis` is the Markdown to leave out of the line.
export function sectionValues(code, name, emphasis = EMPHASIS) {
  const file = path.join(code, "AGENTS.md");
  if (!fs.existsSync(file)) return [];
  const named = new RegExp(`^${name.replace(/ /g, "\\s+")}(?=[\\s:=|]|$)\\s*(:?)\\s*(.*)$`, "i");
  const values = [];
  let inside = false;
  for (const line of fs.readFileSync(file, "utf8").split(/\r\n|\r|\n/)) {
    if (/^ {0,3}##?\s/.test(line)) {
      inside = /^ {0,3}##\s+Spartan tasks[\s#]*$/i.test(line);
      continue;
    }
    if (!inside) continue;
    const plain = line.replace(emphasis, "").replace(/^\s*(?:[-+]\s)?\s*/, "").trim();
    const found = plain.match(named);
    if (found) values.push({ value: found[1] ? found[2] : "", text: plain });
  }
  return values;
}

// What a stop quotes of those lines.
export const quoted = (values) => values.map((v) => `"${v.text}"`).join(" and ");

// How many reviews each phase may take, and what says so. `option` is the number the command
// line gave, or null. It replaces the number in AGENTS.md for this run; it does not excuse a
// line there that needs correcting.
export function reviewLimit(code, option = null) {
  const values = sectionValues(code, "Review cycles", EMPHASIS_AROUND_NUMBERS);
  const limit = values.length ? Number(values[0].value) : DEFAULT_REVIEW_LIMIT;
  if (values.length > 1 || (values.length && !(/^[1-9][0-9]*$/.test(values[0].value) && Number.isSafeInteger(limit)))) {
    throw new Stop(
      `AGENTS.md says ${quoted(values)} under ## Spartan tasks, and the review limit needs one line with one whole number, 1 or more, in digits only. Write one line such as "Review cycles: ${DEFAULT_REVIEW_LIMIT}", or no such line for the default, ${DEFAULT_REVIEW_LIMIT}`,
    );
  }
  if (option !== null) return { limit: option, origin: "--max-cycles" };
  return { limit, origin: values.length ? "AGENTS.md" : "default" };
}

// The limit as a run and `doctor` print it.
export const describeLimit = ({ limit, origin }) => `${limit} per phase (${origin})`;
