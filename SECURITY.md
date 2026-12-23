# Security Policy

## Supported versions

Agent Spartan Protocol Relay is experimental. There is no long-term support commitment yet. Report issues against the current default branch and include the affected commit or version.

## Reporting a vulnerability

Use [GitHub private vulnerability reporting](https://github.com/angelopublio/agent-spartan-protocol-relay/security/advisories/new). Do not include credentials, auth files, private prompts, private repository content, or live exploit data in a public issue.

Please include, when safe: the affected version or commit, the affected component (core, herdr adapter, plugin action, or skill), a concise impact description, redacted reproduction steps, and whether credentials, working-tree writes, or cross-repository data are involved.

## What the relay does and does not touch

- It never authenticates a user or provider and never invokes login, logout, or account selection. Each coding-agent CLI owns its own sign-in.
- It reads no credential store and passes no credential to an agent. `hosts.json` holds launch flags and an invocation token such as `/spartan`, never a secret.
- `spartan-relay doctor` reads three files in which hosts record the folders you trust: Claude Code's `.claude.json`, Grok's `trusted_folders.toml` and Codex's `config.toml`. The first one also holds account data. `doctor` uses only whether the folders in question are trusted, and prints that answer and the file's path. It keeps, prints and logs no other value, and never quotes an error that could. It never writes these files.
- `spartan-relay doctor` also reads the Git state of the project's task files: whether they are committed, ignored, and pushed as far as your copy knows. It uses no network and writes nothing, not even Git's index.
- It never answers a host's question about trusting a folder, passes no trust flag, and writes no host's configuration. Trust lets a folder's hooks, plugins and instructions run, so that decision stays with you.
- It starts reviewers with each CLI's read-only flags and stops the run if the working tree, the current commit, the task file or the task's captures change during a review.
- It does not limit what a reviewer may read. A reviewer can read files outside the project, and on macOS a Grok reviewer's network is limited through proxy settings but not blocked, so keeping tasks in a repository shared by several projects is not yet suitable for confidential client work.
- With `spartan.opsRoot` set, it writes a lock file in the Git directory of the repository that holds the tasks, under `spartan-relay/locks/`. The file holds folder paths, a process id, a start time, and the handoff, agent name and pane of the round in progress. It is never versioned and holds no credential.
- It never writes the task file; producer sessions do, under the Spartan protocol.
- It never commits, pushes, opens a pull request or merges, in any repository. From the `## Spartan tasks` section of `AGENTS.md` it reads only `Storage` and `Review cycles`.
- The herdr plugin actions run local commands with your user's permissions, like any herdr plugin. herdr does not review or sandbox plugin code; read the actions in `adapters/herdr/actions/` before installing.

## What the cockpit does with your Git access

The cockpit is an agent session that follows the `spartan-relay-cockpit` skill. It is an agent following instructions, not a program that enforces them.

- It commits, pushes, opens a pull request or merges with your own Git access, where the `## Spartan tasks` table in the project's `AGENTS.md` says `always` or you agree. A release is always yours.
- Before it commits task files kept in another repository, it asks that repository's host whether the repository is public, for GitHub with `gh`. It stops when it is, or when that cannot be told.
- A push also carries the earlier commits of that repository that were never pushed, another project's included. It names them first. It commits only this project's folder.
- When you answer "always" for task files, it edits `AGENTS.md` to say so.
- It keeps the review limit a task started with when the task's own changes raise it, unless you asked for it. That is the cockpit's behaviour, not something the relay enforces: the relay follows the `AGENTS.md` it finds when a run starts.
- Anyone who can change `AGENTS.md` can change what your cockpit does without asking. Review the `## Spartan tasks` section like code.

## Sensitive data

Never submit real API keys, tokens, cookies, auth files, keychain records, or account identifiers. Replace them with obvious placeholders and remove private filesystem paths from diagnostics.
