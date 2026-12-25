# Configure a project

A project says two things about itself in the `AGENTS.md` at the top of its repository: which coding agent takes each role, in `## Agent hosts`, and where its tasks are, how many reviews a phase may take and what the cockpit may do with the tasks, in `## Spartan tasks`. One more thing stays on your machine: the folder that holds the tasks, when they are outside the repository.

| What | Where | Who reads it |
| --- | --- | --- |
| Host, model and effort per role | `## Agent hosts` in `AGENTS.md` | The relay and the cockpit |
| Where the tasks are: `Storage` | `## Spartan tasks` in `AGENTS.md` | The relay and the cockpit |
| How many reviews each phase may take: `Review cycles` | `## Spartan tasks` in `AGENTS.md` | The relay and the cockpit |
| What the cockpit may do without asking | `## Spartan tasks` in `AGENTS.md` | The cockpit only |
| The folder of the tasks, when it is not the repository itself | `spartan.opsRoot`, in the repository's local Git configuration | The relay |

Both sections are optional. After any change, run `spartan-relay doctor` in the repository: it shows what a run would refuse.

The **cockpit** is the agent session that conducts a task with the `spartan-relay-cockpit` skill. It is what commits, pushes, opens a pull request or merges, when you allow it. The **relay** is the `spartan-relay` command, and it does none of that. A `/spartan` round you start yourself, without the cockpit, is not covered by `## Spartan tasks`: there, commit and push happen when you ask for them.

## The Agent hosts table

```markdown
## Agent hosts

| Binding | Host | Client context | Model | Effort |
| --- | --- | --- | --- | --- |
| planner | Claude Code | personal | claude-opus-5 | high |
| reviewer.plan | Codex | personal | gpt-6.1-terra | medium |
| arbiter.plan | Codex | personal | gpt-6.1-terra | high |
| implementer | Claude Code | personal | claude-opus-5 | high |
| reviewer.implementation | Codex | personal | gpt-6.1-terra | high |
| arbiter.implementation | Claude Code | personal | claude-opus-5 | high |
```

| Column | What to write |
| --- | --- |
| `Binding` | The role, as in the next table. |
| `Host` | `Claude Code`, `Codex`, `Cursor`, `Grok` or `Antigravity`. |
| `Client context` | An alias for the account, such as `personal`. See [below](#client-context). |
| `Model` | The model identifier that host's command accepts. |
| `Effort` | `low`, `medium`, `high`, `max` or `none`. `none` sends no effort. |

| Binding | Role |
| --- | --- |
| `planner` | Writes the plan and the task file. |
| `reviewer.plan` | Reviews the plan, in a new read-only session each time. |
| `arbiter.plan` | Rules once on the plan when its phase reaches its limit of reviews. Without the row, the run stops there and you decide. |
| `implementer` | Does the work. |
| `reviewer.implementation` | Reviews the work, in a new read-only session each time. |
| `arbiter.implementation` | Rules once on the work, in the same way. |

The order of the rows has no meaning for the relay.

**Antigravity as a reviewer or arbiter has conditions**; as planner or implementer it only has to do without a custom `statusLine`, which can hide the footer the relay reads. The relay refuses a reviewer's or an arbiter's session unless:

- agy is version 1.6.4 on macOS, the one that was examined.
- No MCP server is configured for Antigravity, for all projects, in the repository or in a plugin. **If you use MCP servers with Antigravity, bind another host as reviewer.** A remote server and one that is switched off count too.
- There are no hooks, custom agents, `statusLine` or `title`.
- No plugin brings its own sign-in, an `auth.json` or a `remote_auth.json`. By Antigravity's documentation its commands could reach that service during a review. Antigravity's changelog names the second file with the first. What either does in a session was not tried.
- No "always allow" is saved for anything but reading, and no settings or projects of the Antigravity app that the relay does not know.

[SECURITY.md](../SECURITY.md) has the complete list and what the check cannot see.

A role without a row follows the `- Host:` line of the task's handoff and that host's default model. Bind `planner` and `implementer` all the same: when a review result has to be recorded and that session is no longer live, the relay opens a new one from the row, and without the row it stops. When the table and the handoff name different hosts, the table wins and the relay says so. With the tasks in another folder, not every host can take every role: see [Keep the tasks in another folder](../README.md#keep-the-tasks-in-another-folder).

### Client context

`Client context` is an alias that you choose. The cockpit compares it with the profile it runs under, and stops when they differ. The [account wrappers](../examples/agent-profiles/README.md), which are optional, use it to choose an account. It is not an account, an address, a credential or a permission, and the relay does not read it.

**Two projects with different accounts.** With the wrappers installed, the alias decides which configuration folder the host opens with:

| Project | `Client context` in every row | `claude` started there opens with |
| --- | --- | --- |
| `my-site` | `personal` | `~/.agent-profiles/personal/claude` |
| `work-api` | `company` | `~/.agent-profiles/company/claude` |

You sign in once in each folder, and from then on each project uses its own account.

- Write the same alias in every row. With two aliases in one table, the wrapper ignores the table.
- Anyone who can read the repository sees the alias. When the name of a company or a client is confidential, use a generic one such as `company`.
- Grok and Antigravity are not wrapped, so the alias does not choose their account: one sign-in serves every folder.

## The Spartan tasks section

A personal project that keeps its tasks in another, private repository:

```markdown
## Spartan tasks

Storage: external
Review cycles: 3

| Action | Task files | Code |
| --- | --- | --- |
| Commit | always | ask |
| Push | always | ask |
| Pull request | - | ask |
| Merge | - | ask |
```

A project that keeps its tasks with its code, and where the cockpit asks every time:

```markdown
## Spartan tasks

Storage: repository
Review cycles: 3

| Action | Task files | Code |
| --- | --- | --- |
| Commit | ask | ask |
| Push | ask | ask |
| Pull request | - | ask |
| Merge | - | ask |
```

The "Task files" column is not used there, because the task file goes in the code's commit. It takes effect if you move the tasks to another repository later.

### `Storage`

- `external`: the tasks are in another repository. Each person says in which folder, on their own machine, with [`spartan.opsRoot`](#spartanopsroot).
- `repository`: the tasks are in `spartan/tasks/` of this repository.

Any other value, an empty one, or a second `Storage` line stops the relay. Without a `Storage` line, the relay follows the setting alone. `Storage` and `Review cycles` are the only things in this section that the relay reads.

### `Review cycles`

How many reviews each phase may take. It is one number for both: with 3, the plan phase has up to 3 reviews and the implementation phase has up to 3 of its own. When the last one still asks for changes, the phase's [arbiter](#the-agent-hosts-table) rules once, or, without one, the run stops and you decide.

- **Without the line, the limit is 3.** A line under another name, such as `Review cycle: 5`, is not this line.
- **`--max-cycles <n>` replaces the number for one run.** Each run prints the limit it uses and where it comes from, such as `review limit: 3 per phase (AGENTS.md)`. The origin is `AGENTS.md`, `--max-cycles` or `default`. `spartan-relay doctor` shows it too.
- **The value is a whole number, 1 or more, in digits only.** `0`, `2.5`, `03`, `three`, `3 reviews`, an empty value or a second line stops the run before any agent opens, also with `--max-cycles`.
- **A run reads the line once, when it starts.** An edit takes effect in the next run.
- **Lowering it to the number of reviews already captured, or below,** stops the run for you before another review, also with an arbiter bound, and keeps the record. An arbiter whose turn has already come still rules, because that is not another review.
- **A review that returns `BLOCKED` does not spend the limit,** so there can be more review sessions than the limit.
- **The cockpit never raises it by itself.** A higher number that the running task itself added does not count, unless you asked for it. A lower one counts at once.

Keep the number in this line only. The relay does not read a number written in prose elsewhere in `AGENTS.md`, and the cockpit asks you which one to use when the two differ.

### The table

| Value | What the cockpit does |
| --- | --- |
| `always` | It does it without asking, and tells you. |
| `ask` | It asks each time. |
| `-` | Does not apply. It neither does it nor offers it. |
| No section, no row, no cell, or any other value | The same as `ask`. |

- **Commit and push are separate.** `Commit: always` with `Push: ask` commits, and then asks about the push.
- **"Task files" counts only with the tasks in another repository.** In the code repository, the task file goes in the code's commit, under "Code".
- **The cockpit never offers `always` for code.** It is there only if you write it or ask for it. For task files, it asks at the end of a task: only this time, always, or no. On "always" it shows you the change and writes it in this section. That edit is code, so it is committed under "Code".
- **Deleting an `always` withdraws it.** So does changing it to `ask`.
- **An `always` that the running task itself added does not count,** unless you asked for it.
- **A line elsewhere in `AGENTS.md` counts only for what it is about.** A line about code never changes "Task files", and the other way round. A line that names neither is about code.
- **Without the section,** an authorization for code that `AGENTS.md` gives in other words still counts.
- **A merge without asking** also needs the pull request's checks to have passed and no conflict.
- **A release is always yours.** No value covers it.

### When the cockpit stops despite `always`

Before it commits task files in another repository, the cockpit stops and tells you when:

- that repository is public, or it cannot tell whether it is. For a repository on GitHub it asks with `gh`, so install and sign in to the GitHub CLI, or it will stop every time;
- there is no remote, no branch, no upstream branch, or the fetch fails;
- the remote has commits that your copy lacks;
- the project's folder has files of another task of the same project.

It never forces a push. It never forces in a task file that Git ignores: it tells you that the file has no backup.

When several projects keep their tasks in one repository:

- The cockpit commits only this project's folder. Another project's pending files do not stop it: it names them and leaves them as they are, staged ones included.
- A push also carries every earlier commit of that repository that was never pushed, another project's included. The cockpit names them before it pushes.

## `spartan.opsRoot`

This Git setting names the folder that holds the project's `spartan/`, when it is not the repository itself. The folder has to exist inside a Git repository, and the path has to be absolute. Run these in the code repository:

```sh
git config --local spartan.opsRoot /path/to/private-repo/project-a   # set it
spartan-relay ops-root                                               # see the folder in use
git config --local --get-all spartan.opsRoot                         # see the setting itself
git config --local --unset-all spartan.opsRoot                       # remove it
```

Choose the row that says where your tasks are, and make both columns agree with it:

| The tasks are in | `Storage` | `spartan.opsRoot` |
| --- | --- | --- |
| Another repository | `external` | that folder |
| `spartan/tasks/` of the code repository | `repository` | not set |
| Another folder of the code repository: a subfolder, or another worktree | no `Storage` line | that folder |

What the relay does with each combination:

| `AGENTS.md` says | `spartan.opsRoot` | Result |
| --- | --- | --- |
| `external` | set | The tasks are in that folder. When it belongs to the code repository, the relay stops. |
| `external` | not set, as on a new machine | It stops and shows the command that sets it. It never uses the code repository instead, because a task could be published by mistake. |
| `repository` | not set | The tasks are in `spartan/tasks/` of the code repository. |
| `repository` | set | It stops: the two disagree. The message shows the ways to settle it. |
| nothing | not set | The tasks are in `spartan/tasks/` of the code repository. |
| nothing | set | The tasks are in that folder. When it is in another repository, `doctor` suggests `Storage: external`. |

A stop never moves or deletes a task file. If you change where the tasks are, move the files yourself.

`AGENTS.md` is read in the worktree you run in, and the setting is shared by all of them. A worktree on a branch without the section therefore says nothing, and follows the setting alone.

## What others can see

| A reader of the repository sees | It stays on your machine |
| --- | --- |
| Hosts, models and efforts | The folder of the tasks, `spartan.opsRoot` |
| The `Client context` alias | Which account the alias opens, and its sign-in |
| `Storage`, `Review cycles` and the table | |

Git does not send its local configuration, so the folder reaches neither a clone nor a downloaded archive. With `Storage: repository`, the task files are in the repository, and its readers can read them.

## A new machine

1. [Install the relay](../README.md#install), and sign in to each host you bind.
2. Clone the code repository. With `Storage: external`, clone the repository that holds the tasks too.
3. With `Storage: external`, set the folder in the code repository:

   ```sh
   git config --local spartan.opsRoot /path/to/private-repo/project-a
   ```

4. Run `spartan-relay doctor` in the code repository and settle each `✖`. Rows about task files start with `•` when something is not committed, not pushed, ignored by Git or without a remote. They are information, and do not stop a run.
