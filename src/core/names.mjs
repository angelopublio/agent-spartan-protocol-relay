// How the relay names the agent sessions it starts and finds, and titles their panes.
//
// The multiplexer's agent-name registry is global to the machine, not scoped to a
// workspace, while Spartan task numbering restarts at 0001 in every repository. A name
// built from the task number alone therefore belongs to no repository in particular, and
// two checkouts working on the same task number at the same time compete for one set of
// names. Being refused with `agent_name_taken` before the run is the lucky outcome; the
// same collision on a reviewer's or an implementer's name lands mid-run, after a phase has
// already been approved, and the run fails with the work half done.
//
// So every name carries a short digest of the repository as well: `sp-<hash>-<taskNo>-<role>`.
import crypto from "node:crypto";
import path from "node:path";
import { Stop } from "./errors.mjs";

// Four characters of base 36 is 36^4 identities, short enough to keep the whole name
// readable and wide enough for the checkouts one machine holds. Two checkouts that did
// land on the same four characters would only notice while both run the same task number
// at the same time, and then they are back to today's refusal rather than anything worse.
export const REPO_HASH_LENGTH = 4;

// The roles the relay names a session for, as `## Agent hosts` binds them.
export const NAME_ROLES = ["planner", "reviewer-plan", "arbiter-plan", "implementer", "reviewer-implementation", "arbiter-implementation"];

// The digest is taken from the repository's absolute path, because the same checkout keeps
// that path across restarts of the multiplexer, while its workspace id does not: a name
// derived from the workspace id would stop matching the session it is meant to find. It is
// a truncated SHA-256 rendered in base 36, so it identifies the path without carrying
// anything else about it — the name says that two runs are in the same checkout, never
// which checkout that is, and the path cannot be read back out of it.
export function repoHash(repo, length = REPO_HASH_LENGTH) {
  const digest = crypto.createHash("sha256").update(repo).digest("hex");
  return BigInt(`0x${digest.slice(0, 16)}`).toString(36).padStart(length, "0").slice(0, length);
}

// The four-digit number a Spartan task file carries, given either the number itself or the
// file's name or path. The relay and `agent-name` read it the same way, so the command
// cannot answer for one task while the run looks for another.
export function taskNumber(task) {
  return path.basename(String(task)).match(/^(\d{4})(?:-|$)/)?.[1] ?? null;
}

const sessionName = (prefix, hash, taskNo, end) => `${prefix}-${hash}-${taskNo}-${end}`;
const AUX = "aux";

// Every name for one repository and one task. `for` builds the current name; it writes
// `implementation` as `impl`, because herdr accepts at most 32 characters. A role outside
// NAME_ROLES, a writable round of a verifier for example, is named `aux`: its session is for that
// one round, and no run looks for it to continue in. `isAux` knows such a name by its form,
// whatever repository and task it is from. `old` and `legacy` build the names earlier versions
// gave, with the hash and without it, from the words they used: `owner`, `producer`, `reviewer`
// and `arbiter`. A session of such a name is still found.
export function agentNames(prefix, repo, taskNo) {
  const hash = repoHash(repo);
  const anyAux = new RegExp(`^${sessionName(prefix, `[0-9a-z]{${REPO_HASH_LENGTH}}`, "\\d{4}", AUX)}$`);
  return {
    hash,
    for: (role) => sessionName(prefix, hash, taskNo, NAME_ROLES.includes(role) ? role.replace(/-implementation$/, "-impl") : AUX),
    isAux: (name) => anyAux.test(name || ""),
    old: (word) => sessionName(prefix, hash, taskNo, word),
    legacy: (word) => `${prefix}-${taskNo}-${word}`,
  };
}

// Who wrote the work a review of this kind is about.
export function authorRole(reviewKind) {
  return reviewKind === "plan" ? "planner" : "implementer";
}

// The two roles whose session goes on from round to round. Every other one has a fresh session.
export const isAuthor = (role) => role === "planner" || role === "implementer";

// The role of the session that takes an action. A writable round keeps its own role, so that work
// is not checked by the session that did it.
export function sessionRole({ role, readOnly, reviewKind }) {
  return readOnly ? `${role === "arbiter" ? "arbiter" : "reviewer"}-${reviewKind}` : role;
}

// Words of a model identifier that a title leaves out: vendors the host already says, and
// efforts and modes. Parts that start with a digit are versions, and go as well.
const NOT_IN_TITLE = new Set(["claude", "gpt", "low", "medium", "high", "xhigh", "max", "fast", "thinking"]);
export const MAX_TITLE = 80; // herdr cuts a pane token there, and the title is kept in one

// The title of a pane: the role first, then the host and a short form of the model, such as
// `reviewer implementation (claude sonnet)`. A model that would lose every part stays whole.
export function paneTitle({ role, kind, model = null }) {
  const whole = model || "";
  const parts = whole.split("-").filter((p) => p !== kind && !NOT_IN_TITLE.has(p) && !/^\d/.test(p));
  const short = parts.join("-") || (whole.startsWith(`${kind}-`) ? whole.slice(kind.length + 1) : whole);
  return `${role.replaceAll("-", " ")} (${[kind, short].filter(Boolean).join(" ")})`.slice(0, MAX_TITLE).trim();
}

// How a message speaks of a planner's or implementer's session. `found` marks one whose name does
// not say who started it.
export function whose(session) {
  if (session.owned) return "the relay's";
  return session.found ? "the live" : "your";
}

// What the words of earlier versions are called now.
const RENAMED = {
  owner: "planner, or implementer for a session that implements",
  producer: "planner or implementer",
  reviewer: "reviewer-plan or reviewer-implementation",
  arbiter: "arbiter-plan or arbiter-implementation",
};

export function requireRole(role) {
  if (NAME_ROLES.includes(role)) return role;
  if (Object.hasOwn(RENAMED, role)) throw new Stop(`${role} is not an agent role any more; use ${RENAMED[role]}`);
  throw new Stop(`${role} is not an agent role; use one of ${NAME_ROLES.join(", ")}`);
}
