# Security Policy

## Supported versions

Agent Spartan Protocol Relay is experimental. There is no long-term support commitment yet. Report issues against the current default branch and include the affected commit or version.

## Reporting a vulnerability

Use [GitHub private vulnerability reporting](https://github.com/angelopublio/agent-spartan-protocol-relay/security/advisories/new). Do not include credentials, auth files, private prompts, private repository content, or live exploit data in a public issue.

Please include, when safe: the affected version or commit, the affected component (core, herdr adapter, plugin action, or skill), a concise impact description, redacted reproduction steps, and whether credentials, working-tree writes, or cross-repository data are involved.

## What the relay does and does not touch

- It never authenticates a user or provider and never invokes login, logout, or account selection. Each coding-agent CLI owns its own sign-in.
- It looks for no credential store and passes no credential to an agent. A file it reads can be a link; then it reads the file the link leads to, whatever that is. `hosts.json` holds launch flags and an invocation token such as `/spartan`, never a secret.
- `spartan-relay doctor` reads four files in which hosts record the folders you trust: Claude Code's `.claude.json`, Grok's `trusted_folders.toml`, Codex's `config.toml` and Antigravity's `settings.json`. The first one also holds account data, and the last one your other Antigravity settings. `doctor` uses only whether the folders in question are trusted, and prints that answer and the file's path. It keeps, prints and logs no other value, and never quotes an error that could. It never writes these files.
- `spartan-relay doctor` also reads the Git state of the project's task files: whether they are committed, ignored, and pushed as far as your copy knows. It uses no network and writes nothing, not even Git's index.
- It never answers a host's question about trusting a folder, passes no trust flag, and writes no host's configuration. Trust lets a folder's hooks, plugins and instructions run, so that decision stays with you.
- It starts reviewers with each CLI's read-only flags and stops the run if the working tree, the current commit, the task file or the task's captures change during a review.
- A read-only Antigravity session is only as safe as what Antigravity has saved on your machine and what your repositories hold for it. One "always allow" for a command, in any project, lets a reviewer's command leave the sandbox, and Antigravity starts hooks, MCP servers and a status line by itself. So the relay checks the session before it starts it, before it submits anything to it, and when the round is back. It refuses the session unless all of this holds:
  - agy is version 1.6.4 on macOS, the one whose files and sandbox were examined, and the `agy` that is run stays the same file from the first check on. The relay looks at that before each call of `agy` in a check and once more before the check passes; a replacement in the moment between such a look and the start is not seen. When `agy` is a script that starts the program, as Homebrew installs it, the file is that script, and of the program only the version is asked, once in each check.
  - The files in which agy saves permission rules, for all projects and for each project, have the form that is known and allow nothing but reading files.
  - There is no hook, custom agent, configured MCP server, `statusLine` or `title`, and no file that names more folders of them: in the checkout, in the operational root and the folders above it up to its repository root, in agy's own folder, or in a plugin of one of these.
  - No plugin in one of these places brings its own sign-in, an `auth.json` or a `remote_auth.json`. By Antigravity's documentation, commands of a plugin with an `auth.json` run in a sandbox of their own, with the network and that sign-in, and some may read without asking. Antigravity's changelog names `remote_auth.json` with it as a sign-in of a plugin, and says no more about it. What either does in a session was not tried. The relay goes by the file's presence. It looks for these files in all the places before it opens any file, so it does not read one through a link either.
  - agy's own lists show the reviewer's deny rules in force, no other allowed action, no hook and no custom agent.
  - The session's footer names the mode `plan`, when a prompt is about to be sent and when the round is back.
- For that check the relay reads agy's `settings.json`, `config.json` and project files. An `mcp_config.json` or `mcp.json` can hold tokens, so its size is looked at first: one of 32 bytes or more, which is enough to name a server, counts as configured and is not opened. A smaller one is opened, and refused unread when it is another file or has another size by then. Whatever is written into it after that, the relay reads 32 bytes of it at the most. Only a file that is put or linked there while the relay looks can be opened against these rules. A refusal names the scope and the kind of a rule, or the name of a file, and never a rule's text, an unknown key, a value or a path. The relay keeps nothing of what it reads there and never changes it.
- It is a check of known states, not a guarantee that a review is read-only. It relies on files whose form Antigravity does not document. It does not see:
  - A change that is undone between two checks, or one saved in the moment before a submission. That one is detected when the round is back, if it is still there then.
  - What an organization sets: its hooks, MCP servers and policies.
  - A wrapper that chooses another configuration, unless it does so with the home folder or one of the variables the relay knows.
  - What acts on every program you run: your shell's start files, `PATH`, proxy settings, and Git with its own configuration.
- An Antigravity reviewer can search the web without asking, and no rule that stops it is documented. A search can carry text of a private repository out. If you cannot accept that, bind another host as reviewer. A `sandboxProxy` in your Antigravity settings also decides what network its sandboxed commands reach.
- Before the relay starts a writable Antigravity session, it runs `agy` once with that session's arguments and no prompt, to see whether `agy` accepts them. It judges no permission rule there, and shows and keeps nothing that `agy` prints. While you are signed out, either check can open Antigravity's sign-in page in your browser.
- An Antigravity reviewer can ask you to let a command run outside the sandbox. If you say yes, that command can write, also in places the comparison after the round does not cover, and "always allow in this conversation" says yes to the ones after it. So answer No. The same goes for a workflow: its script runs outside the sandbox once you say yes. `/tmp` stays writable for a reviewer in any case.
- It does not limit what a reviewer may read. A reviewer can read files outside the project, and on macOS a Grok reviewer's network is limited through proxy settings but not blocked. In a repository shared by several projects, folders keep tasks organized, not isolated. If one client's files must stay out of reach while you work for another, use a separate user account or machine for each.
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
