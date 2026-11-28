// How the relay names the agent sessions it starts and the one it adopts.
//
// The multiplexer's agent-name registry is global to the machine, not scoped to a
// workspace, while Spartan task numbering restarts at 0001 in every repository. A name
// built from the task number alone therefore belongs to no repository in particular, and
// two checkouts working on the same task number at the same time compete for one set of
// names. Being refused with `agent_name_taken` before the run is the lucky outcome; the
// same collision on a reviewer or producer name lands mid-run, after a phase has already
// been approved, and the run fails with the work half done.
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

// The roles the relay names a session for. `owner` is the session a human or a cockpit
// starts for the task and the relay adopts; the other three the relay starts itself.
export const NAME_ROLES = ["owner", "producer", "reviewer", "arbiter"];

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

// Every name for one repository and one task. `for` builds the current name; `legacy`
// builds the name this relay used before the hash existed, which adoption still falls
// back to so a session started before the upgrade is adopted rather than replaced.
export function agentNames(prefix, repo, taskNo) {
  const hash = repoHash(repo);
  return {
    hash,
    for: (role) => `${prefix}-${hash}-${taskNo}-${role}`,
    legacy: (role) => `${prefix}-${taskNo}-${role}`,
  };
}

export function requireRole(role) {
  if (!NAME_ROLES.includes(role)) throw new Stop(`${role} is not an agent role; use one of ${NAME_ROLES.join(", ")}`);
  return role;
}
