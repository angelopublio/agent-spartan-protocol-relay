# Agent Spartan Protocol Relay

Run an [Agent Spartan Protocol](https://github.com/angelopublio/agent-spartan-protocol) task across Claude Code, Codex, Cursor, Grok and Google's Antigravity CLI (`agy`) without carrying handoffs between them by hand. The relay reads each task's next handoff, opens the bound agent in a terminal-multiplexer pane, sends the prompt, and carries every read-only review back to the producer that records it. You watch every session and answer any of them.

The relay replaces the [Agent Spartan Protocol Bridge](https://github.com/angelopublio/agent-spartan-protocol-bridge), which is retired. A repository's `## Agent hosts` table carries over unchanged; see [Coming from the Bridge](#coming-from-the-bridge).

Supported backend: [herdr](https://herdr.dev).

## What is in this repository

| Path | What it is |
| --- | --- |
| `bin/spartan-relay.mjs` | The `spartan-relay` command. |
| `src/core/` | Protocol logic: task envelopes, `AGENTS.md` bindings, the code and operational roots, the run lock, agent-session names, review cycles, arbitration, persistence prompts. |
| `src/adapters/herdr/` | Every herdr call: panes, agents, prompts, waits, output. |
| `adapters/herdr/` | The herdr plugin: actions to open a repository's workspace, run the relay, open a cockpit pane, and install the Cursor detection fix. |
| `skills/spartan-relay-cockpit/` | An agent skill for the cockpit: the assistant session that conducts tasks with the relay and calls you only for decisions. |
| `docs/configure-a-project.md` | How to configure a project: hosts, accounts, where its tasks are, how many reviews a phase may take, and what the cockpit may do. |
| `docs/antigravity.md` | What is different with Antigravity CLI: who can have it as a reviewer, its limits, and its messages. |
| `examples/hosts.example.json` | Optional launch flags and Spartan invocation token per host. |
| `examples/agent-profiles/` | Optional wrappers that pick a different account per repository. |

The relay is a separate tool, not something an agent calls. Spartan forbids a round from invoking another agent, so the hand that moves work between hosts sits outside every agent.

## Install

Requirements: Node.js 20 or newer, Git, [herdr](https://herdr.dev) 0.9 or newer, and the coding-agent CLIs you bind, each already signed in through its own supported flow.

```sh
npx github:angelopublio/agent-spartan-protocol-relay setup
```

Or ask your coding agent: *"Install agent-spartan-protocol-relay following https://github.com/angelopublio/agent-spartan-protocol-relay/blob/main/docs/agent-install.md"*

`setup` checks the prerequisites and installs what is missing, asking before each step: the `spartan-relay` command, the [Agent Spartan Protocol](https://github.com/angelopublio/agent-spartan-protocol) skill, the herdr plugin, the cockpit skill, and, if you use Cursor, its detection fix. It never replaces something already installed. It ends with `spartan-relay doctor`, which you can run any time to see what is ready and what is missing. For each skill, doctor checks that the files `SKILL.md` references by a relative path are beside it, and it reports a second installation of the same skill under that host's skill folder, including one nested below the folder, and which copy is incomplete. Inside a repository it also shows which bound hosts do not [trust its folders](#trust-the-folders-beforehand) yet, whether `AGENTS.md` and your settings agree about where the tasks are, the [review limit](docs/configure-a-project.md#review-cycles) in use, and which task files are not committed, not pushed, ignored by Git, or in a repository without a remote. Those last rows are information: they start with `•` and do not change the exit code. For them `doctor` does not contact the remote, so "not pushed" is as your copy last knew it.

### Manual installation

```sh
npm install -g github:angelopublio/agent-spartan-protocol-relay
npx skills add angelopublio/agent-spartan-protocol --skill spartan -g
herdr plugin install angelopublio/agent-spartan-protocol-relay/adapters/herdr
npx skills add angelopublio/agent-spartan-protocol-relay --skill spartan-relay-cockpit -g
spartan-relay doctor
```

If you bind Cursor, run the plugin action **Spartan: install Cursor detection fix** once per machine (see [Agent state detection](#agent-state-detection)). With nvm or another Node version manager, the command belongs to the Node version that installed it; reinstall after switching versions.

If different repositories sign in with different accounts, see the optional [account wrappers](examples/agent-profiles/README.md); the relay works with them and does not need them. They cover neither Grok nor Antigravity.

## Set up a repository

[Configure a project](docs/configure-a-project.md) explains every value below, with examples, and how to set up a second machine.

1. Add `.spartan-relay/` to `.gitignore`. Review captures and the optional repository-local `hosts.json` live there. To keep tasks and captures out of this repository altogether, see [Keep the tasks in another folder](#keep-the-tasks-in-another-folder).

2. Add an `## Agent hosts` table to `AGENTS.md`. The relay reads the host, model and effort for each role from it.

   ```markdown
   ## Agent hosts

   | Binding | Host | Client context | Model | Effort |
   | --- | --- | --- | --- | --- |
   | planner | Claude Code | personal | claude-opus-5 | high |
   | reviewer.plan | Codex | personal | gpt-6.1-terra | medium |
   | arbiter.plan | Cursor | personal | cursor-grok-4.6-high-fast | none |
   | implementer | Cursor | personal | cursor-grok-4.6-high-fast | none |
   | reviewer.implementation | Codex | personal | gpt-6.1-terra | high |
   | arbiter.implementation | Claude Code | personal | claude-opus-5 | high |
   ```

   [`## Agent hosts`](docs/configure-a-project.md#the-agent-hosts-table) lists what each column takes, and what happens to a role without a row.

3. Add a `## Spartan tasks` section to `AGENTS.md`. It says whether the tasks are in this repository or in another one, how many reviews each phase may take, and what the [cockpit](#with-a-cockpit) may commit, push, open or merge without asking you. Without it, the limit is 3 reviews and the cockpit asks each time. [`## Spartan tasks`](docs/configure-a-project.md#the-spartan-tasks-section) has two examples ready to copy.

4. State the relay's authority in `AGENTS.md`, in your own words: which runs a human starts, and that reviews run in fresh read-only sessions. Leave the number of reviews to the `Review cycles` line, and commit, push, pull request and merge to the `## Spartan tasks` table, so that no two places can disagree. The relay itself does none of them.

5. Run `spartan-relay doctor` in the repository, and settle the folders a bound host does not trust yet. See the next section.

### Trust the folders beforehand

Claude Code, Grok, Codex and Antigravity ask whether you trust a folder the first time they open in it. Trust lets that folder's hooks, plugins and instructions run, so the answer is yours, once per host and folder. The relay never gives it: it passes no trust flag, presses no key, and writes no host's trust file. Settle it before the first run by starting each bound host once in the folder and answering there.

`spartan-relay doctor` has one row per bound host and folder: the checkout for Claude Code, Grok, Codex and Antigravity, and also the [operational root](#keep-the-tasks-in-another-folder) for Claude Code when it is another folder.

| Row | Meaning |
| --- | --- |
| `✔ … trusts …` | The host has recorded your trust. |
| `✖ … does not trust … yet` | It has not. The row gives the command to run, and counts as an item that needs attention. |
| `• Could not check whether …` | The host's file is missing, unreadable or in a form the relay does not know. It does not count. |

Each row names the file it looked at:

| Host | File | What counts |
| --- | --- | --- |
| Claude Code | `.claude.json` in `CLAUDE_CONFIG_DIR`, or in your home folder | The repository's main checkout, also for its linked worktrees. |
| Grok | `trusted_folders.toml` in `GROK_HOME`, or in `~/.grok` | The checkout itself. |
| Codex | `config.toml` in `CODEX_HOME`, or in `~/.codex` | The checkout itself. |
| Antigravity | `.gemini/antigravity-cli/settings.json` in your home folder | The checkout itself. |

- A repository nested inside a trusted one is not covered by it.
- In a linked worktree without an entry of its own, Grok, Codex and Antigravity rows say `Could not check` when the main checkout is trusted, because it is not known whether that covers the worktree.
- With the [account wrappers](examples/agent-profiles/README.md) and no configuration variable set, the wrapper chooses the folder when the host starts. The Claude Code and Codex rows then say `Could not check` and name the wrapper.
- Answer Grok's question in a Grok started without a sandbox. Under a read-only sandbox, which is how the relay starts it as a reviewer, Grok cannot save the answer and asks again in every new session. If it opens without asking, nothing is needed there, even while the row stays.

These files are not documented by their hosts, so a run does not rely on this check. It reads the screen of every session it opens; see [Questions a host asks while it opens](#questions-a-host-asks-while-it-opens).

### Model and effort

Model and effort become each CLI's own flags:

| Host | Arguments |
| --- | --- |
| Claude Code | `--model <model> --effort <effort>` |
| Codex | `-c model="<model>" -c model_reasoning_effort="<effort>"`, with `max` sent as `xhigh` |
| Cursor | `--model <model>[effort=<effort>]`, or the model alone when its name already ends in an effort |
| Grok | `-m <model> --reasoning-effort <effort>` |
| Antigravity | `--model <model> --effort <effort>`, with `max` sent as `xhigh` |

Effort `none` sends no effort argument.

### Antigravity as a reviewer

Antigravity can be planner or implementer like any other host, but without a custom `statusLine`. As reviewer or arbiter it needs all of this:

- agy 1.6.4 on macOS.
- No MCP servers, hooks, custom agents, `statusLine` or `title`, and no plugin with its own sign-in.
- No "always allow" saved for anything but reading files, and no settings or projects of the Antigravity app that the relay does not know.

If yours does not meet them, keep it as it is and bind another host for those two roles. The relay checks this before it opens the session, before it submits anything to it, and before it takes the result. It is a check of known states, not a guarantee that the session is read-only. [Antigravity with the relay](docs/antigravity.md) has the details, the limits, and everything else that is different.

## Run a task

1. Start herdr and open the repository's workspace:

   ```sh
   cd <repository> && spartan-relay workspace
   ```

   It focuses the repository's workspace when one exists, and otherwise creates it, named after the folder (or `--label <name>`), with a `cockpit` pane above a `relay` pane. Nothing is stored in the repository: everything the work needs is in `AGENTS.md` and `spartan/tasks/`, so a closed workspace, a new machine, or a cleared herdr session is one command away. herdr also restores its workspaces when it restarts. The plugin action **Spartan: open workspace for this repository** does the same from any pane.
2. Start the planner with the model and effort its row binds, in a session named for the task so the relay adopts it, and run the first Spartan round, for example `/spartan <request>` in Claude Code. The round writes the task file and its first handoff.

   ```sh
   spartan-relay agent-name 0008 planner   # sp-9kq2-0008-planner
   ```

   Take the name from that command rather than writing it out; see [Agent names](#agent-names).
3. In the `relay` pane, from the repository. The run works in the checkout it is started in, so an absolute task path from somewhere else is not enough:

   ```sh
   spartan-relay spartan/tasks/NNNN-slug.md --dry-run   # first time: prints the next round
   spartan-relay spartan/tasks/NNNN-slug.md
   ```

   Or use the plugin action **Spartan: run relay on the active task**, which refuses when the repository has no active task or more than one.

The relay then works on its own:

- It continues in your planner session, found by its name, and never closes it. When a review result has to be recorded and no planner or implementer is live, it opens a new one for the role that wrote the work, with the host, model and effort of that role's row. The task file holds all that session needs. Messages and this page call the planner or implementer that writes for a round its producer.
- Every review runs in a fresh read-only session with the bound model. The relay captures the verdict, closes the session, and hands the result to the planner or implementer whose work it is about, which records it in the task file.
- A reviewer's result is read off its pane, and that read can come back holding only the host's collapsed pane: the echoed prompt, the verdict line and the footer, with none of the response. The relay reads the pane once more, and if the response is still missing it refuses the capture rather than hand the producer a verdict with no findings behind it. The round does not count against the phase, what was read is kept as `HX-NNN-<phase>-<review|arbitration>.not-captured.txt`, and the reviewer's pane stays open with the response still on it.
- A review that returns `BLOCKED` stops the phase for you and did not review the work. The relay keeps that round as `HX-NNN-<phase>-<review|arbitration>.blocked-on-host.txt`, which the budget does not count, asks the producer to persist the verdict, and stops. Clearing the blocker leaves the phase with the budget it had.
- A planner's or an implementer's round continues in a live session only for the same host, role and model; otherwise the relay opens a new session.
- A writable round of any other role, such as `verifier` or `investigator`, always runs in a fresh session, so that work is not checked by the session that did it. The relay closes that session once the round has advanced the task, and leaves the author's session as it is.
- Each phase may take as many reviews as [`Review cycles`](docs/configure-a-project.md#review-cycles) in `AGENTS.md` says, or 3 without that line. `--max-cycles <n>` replaces the number for one run, and each run prints the limit and where it comes from: `review limit: 3 per phase (AGENTS.md)`. When the last review still asks for changes and `AGENTS.md` binds an arbiter for the phase, the arbiter rules once in a fresh read-only session: `APPROVED` advances the phase, `CHANGES_REQUESTED` names one change the producer applies without another review, `BLOCKED` stops for you and does not spend a cycle. Without an arbiter, the run stops at the limit.
- Both the cycle count and the record of an arbitrated phase are read from the captures on disk, not kept in the relay's memory, so a relay you restart mid-phase resumes the budget it had spent instead of granting it again, and a phase already arbitrated is never reviewed or arbitrated a second time. Each round reports where it stands: `plan phase: review 2 of 3; captured so far: HX-004`.
- When an agent stops for an approval or a question, herdr notifies you. Answer in that pane and the relay continues. That includes a question a new session asks while it opens, such as whether you trust the folder.
- A session the relay opens gets its prompt about ten seconds after it is ready, because a host can draw such a question a moment late.

When the task completes, review the diff and commit it yourself, together with the task file. When the tasks are in another repository, the task file is a commit of its own there, and it has no backup until you push it. With a cockpit, the cockpit does this as your `AGENTS.md` allows.

### With a cockpit

The `spartan-relay-cockpit` skill turns an agent session in the `cockpit` pane into your assistant for the whole task: it starts the planner, runs and watches the relay, verifies what the agents deliver, and calls you only for a blocked task, a step only you can take, or a decision. Before a task it looks for work that an earlier one left uncommitted, and at the end it commits and pushes what [`## Spartan tasks`](docs/configure-a-project.md#the-spartan-tasks-section) allows and asks about the rest. Ask it, for example: *"use spartan-relay-cockpit to take task 0005 to completion"*. One cockpit serves one workspace and one account context.

## Keep the tasks in another folder

A repository can keep its task files and review captures somewhere else, for example one private repository with a folder per project. Two roots are then in play:

- The **code root** is the checkout you run the command in. The agents work there, and `AGENTS.md`, `hosts.json` and the agent names come from it.
- The **operational root** is the folder that holds `spartan/` and `.spartan-relay/NNNN/`, with the same relative paths as always. The task, its captures and the review count come from it.

Set it in the code repository, write `Storage: external` in its `AGENTS.md` when the folder is in another repository, and check it. [Configure a project](docs/configure-a-project.md#spartanopsroot) has every combination of the two, and how to remove the setting.

```sh
git config --local spartan.opsRoot /path/to/private-repo/project-a
spartan-relay ops-root        # prints the operational root
spartan-relay "$(spartan-relay ops-root)/spartan/tasks/NNNN-slug.md"
```

The folder has to exist inside a Git repository; it does not have to be that repository's top level. `ops-root` prints the configured folder, or the checkout itself when nothing is configured and it has `spartan/tasks/`. Otherwise it prints why on stderr and exits 2. A run follows the same rules. A setting that is not valid, or that disagrees with `Storage`, stops it: the relay never falls back to the checkout.

- **Configure every repository that runs those tasks**, including the one that holds them if you ever start a run there. The setting is local to a repository, and the [run lock](#the-run-lock) applies only where it is set.
- **A task in a subfolder needs the setting too.** If a task sits under a subfolder's own `spartan/tasks/`, set `spartan.opsRoot` to that subfolder, even though it is in the same repository. Without it the run stops, because the task is not under the checkout's own `spartan/tasks/`.
- **Linked worktrees inherit the setting.** Start the run inside the worktree and its agents work there. A git-ignored `.spartan-relay/hosts.json` is not inherited: it belongs to one checkout, so copy it or use `~/.config/spartan-relay/hosts.json`.
- **Captures must be git-ignored only where they would lie inside the code root.** Elsewhere, version them or ignore them as you prefer. The relay never commits or pushes, in either repository.

When the two roots differ, these hosts are supported, and any other host or role stops the run by name:

| Host | Producer | Reviewer or arbiter |
| --- | --- | --- |
| Claude Code | yes, started with `--add-dir <operational root>` | yes, started with `--add-dir <operational root>` |
| Codex | no | yes, needs no extra flag |
| Grok | no | yes, needs no extra flag |
| Cursor | no | no |
| Antigravity | yes, started with `--add-dir <operational root>` | yes, [under conditions](#antigravity-as-a-reviewer), started with `--add-dir <operational root>` |

Each prompt also gains one line saying that paths under `spartan/` and `.spartan-relay/` are relative to the operational root. A session the relay adopts must report a working directory whose Git top level is the code root; one in another checkout, in a repository nested inside this one, or with no reported directory stops the run. The relay cannot see which folders that session was given, so start your planner with the flag yourself:

```sh
claude --add-dir "$(spartan-relay ops-root)"
```

For an Antigravity planner, use the whole command in the [cockpit's reference](skills/spartan-relay-cockpit/references/herdr.md#starting-the-planner), not this flag alone.

As observed with Claude Code 2.1.356, a session started with `--add-dir` for a folder it does not trust asks a second question, `Adding a new directory:`, after the one about the checkout:

- **"Your answer holds for this session"** means that the question returns in every new session, so in every review. Start `claude` once in the operational root and trust the folder there, and later sessions do not ask. That trust covers the whole repository, not only one project's folder.
- **`No, start without it`** does not end the session. It leaves the session without the task folder, and the relay cannot tell which answer you gave: the run goes on, and the round then stops at a permission prompt or cannot read the task.

**Folders keep tasks organized, not isolated.** Read-only modes limit what a reviewer writes, not what it reads: it can read files outside the project, including other projects' folders in the same private repository. The relay does not narrow that. If one client's files must stay out of reach while you work for another, use a separate user account or machine for each. A Grok reviewer can read files anywhere you can, and on macOS its network is limited through proxy settings, not blocked: a program that ignores those settings still connects.

### The run lock

With `spartan.opsRoot` set, one task has one run at a time, across every checkout and worktree. The lock is also taken when the setting names the checkout itself. It is a small file in the operational repository's Git directory, under `spartan-relay/locks/`, so it is never versioned. With nothing configured there is no lock.

The lock needs a file system with hard links, and ExFAT and FAT disks have none. There the run stops before any agent opens and says so. Keep the repository that holds the operational root on a disk that has them. `spartan-relay doctor` adds a `✖` row when it recognises such a disk from the output of `mount`.

A run removes its lock when it ends with no round out. If it ends while an agent may still be working, by a signal or an error, the lock stays and names the handoff, the agent and the pane, because a relay that died does not prove that its agent stopped. The next run decides from it:

| What the next run finds | What it does |
| --- | --- |
| The lock belongs to another checkout, or its process is still running | Stops and names the checkout. |
| The process is gone and no round was out | Takes the lock over. |
| The agent is working, blocked or unknown, or herdr cannot answer | Stops and names the agent and its pane. |
| The agent is gone, or stayed idle for 10 seconds, and its writable round advanced the task | Takes over and continues. |
| The same, but that round's handoff is still outstanding | Stops: the work may be half done. Read the pane and the diff. |
| The same, after a read-only round with no captured verdict | Takes over and repeats the round, without spending another review. |
| The same, but the task moved past a read-only round | Stops: a read-only round must not advance a task. |

To clear a lock by hand, make sure no relay and no agent is still working on the task, then delete the file the message names. That is your confirmation that the round may be sent again.

## Agent names

Every session the relay starts is named `sp-<repository>-<task>-<role>`, and it finds the planner and the implementer by the same name. `spartan-relay agent-name <task> <role>` prints that one name, taking either a task number or a task file path and resolving the repository the way a run does, from the current directory:

```sh
spartan-relay agent-name 0008 planner   # sp-9kq2-0008-planner
```

| Role | The name ends in | Session |
| --- | --- | --- |
| `planner` | `planner` | Writes the plan and records its reviews. You, a cockpit or the relay starts it. |
| `reviewer-plan` | `reviewer-plan` | Reviews the plan, read-only. |
| `arbiter-plan` | `arbiter-plan` | Rules on the plan, read-only. |
| `implementer` | `implementer` | Does the work and records its reviews. You, a cockpit or the relay starts it. |
| `reviewer-implementation` | `reviewer-impl` | Reviews the work, read-only. |
| `arbiter-implementation` | `arbiter-impl` | Rules on the work, read-only. |

A writable round of any other role runs in a session whose name ends in `aux`. Its pane title says the real role, such as `verifier (claude opus)`. No run continues in that session, also not with `--producer`, so `agent-name` does not print its name.

Two names are shortened because herdr accepts at most 32 characters. Take a name from that command rather than writing it out; a name assembled by hand is one the run will not look for.

`<repository>` is four characters of a digest of the repository's absolute path. It is part of the name because the multiplexer's agent-name registry is global to the machine, not scoped to a workspace, while Spartan task numbering restarts at 0001 in every repository. Without it, two checkouts working on task 0008 at the same time compete for one set of names: being refused with `agent_name_taken` before the run is the lucky outcome, and the same collision on a reviewer's or an implementer's name lands mid-run, after a phase has already been approved. The digest is taken from the path rather than the multiplexer's workspace id because a checkout keeps its path across restarts of the multiplexer and its workspace id does not. It carries the repository's identity and nothing else about it.

### Which session a round continues in

Before the relay opens a planner or an implementer, it looks for a live one of the role the round needs. For a review, that is the role that wrote the work. The first match wins:

1. the session `--producer <name|pane>` names, only the first time the run needs a planner or an implementer. It has the role the round needs, and if it has no name yet, the relay gives it that role's name;
2. the role's own name;
3. the names earlier versions gave: `…-producer`, then `…-owner`;
4. the same two without the digest, `sp-<task>-producer` and `sp-<task>-owner`.

- **No session is taken without one of these names.** An agent that is merely the only other one in the workspace is left alone.
- **The cockpit is left alone.** The relay never adopts, renames or closes the session in a pane titled `cockpit` or `relay`, or in the pane it runs in itself, unless `--producer` names it. A session the relay opened itself is not covered: it is closed when its role ends, whatever title its pane has by then. The title is the only mark herdr has for a cockpit. One without that title, with an old `…-owner` name, and with the relay in another pane cannot be told from a planner.
- **A name without the digest carries no repository,** so a session is adopted under it only when its own working directory is inside the repository the run resolved, and never when it reports none. The multiplexer lists every agent on the machine, and without that check a run could write this task's review results into another repository's task file.
- **A session that does not fit is set aside.** When it runs on another host, or has another role, it stays open and the relay opens its own beside it. If the new session needs the exact name of the one set aside, the relay takes the name off that one first and says so. It takes no other session's name, and none from a pane titled `cockpit` or `relay` by then, unless `--producer` named that session.

### Confirmed before anything is done to it

herdr finds a session by its name, and a name can move to another pane while a run goes on. So right before each prompt, each key, each renaming and each closing, the relay checks that the name is still live in the pane it knows. Before it renames, titles, marks, starts in or closes anything, the same answer from herdr also has to say that it may: it holds every pane, title, mark and session at one moment. The relay checks once more before a round counts as finished and before a reviewer's output counts as its verdict. `--no-pane-guard` does not turn this off, because it reads no screen.

- A planner or implementer that has gone before its round is replaced once: by another live session of the role, found as above, or by a new one.
- If the session goes later but before its prompt, the run stops and nothing was sent.
- If it goes after its prompt, the run stops, captures nothing, and keeps the round in the [run lock](#the-run-lock) where there is one. That run gives the round to nobody else, because nobody can tell whether the work had begun. The next run decides as the lock's table says, and there a read-only round that left no verdict is repeated in a new session.
- When herdr does not answer, the relay tries three more times, two seconds apart, and then treats it the same way: it sends nothing, closes nothing and renames nothing.

Three things it cannot see: a change in the moment between a check and what follows it; a session replaced by another one of the same name in the same pane; and a pane moved to another workspace, which gets a new id, so that its session counts as gone.

## Panes

Every pane the relay opens is titled with the role first, then the host and a short form of the model: `planner (claude opus)`, `reviewer implementation (codex terra)`, or `implementer (claude)` with no model bound. The title follows the session: a pane used again for another role gets the new title. The relay does not retitle the pane of a session it adopts.

Every agent the relay starts opens in the relay's own tab, so one view shows them all, and the tab does not gain a pane per round: before splitting, the relay looks for a pane it opened earlier for the same host and left free, and starts the next agent there. It recognises one by two marks it leaves on the pane as herdr pane tokens, `spartan-relay-host` and `spartan-relay-title`. The pane is used again only while its title is still the one in the mark, no agent runs in it, it is still in the repository, and its shell is back at its prompt. The relay looks again right before it takes the pane, and passes over one that is not free any more. So a pane you opened, or one you gave another title, is never used. Reuse is per host because a pane keeps the environment it was created with. The marks do not survive a restart of herdr, and neither does that environment.

When no pane is free it splits the widest one, preferring panes not titled `cockpit` or `relay`: side by side when both halves keep at least 60 columns, one above the other otherwise. When herdr does not say which panes there are, the run stops before it opens one. Only when no pane qualifies does the agent open in a tab of its own, named `sp-NNNN`.

A reviewer's pane is closed as soon as its round is captured, the pane of a writable round of [another role](#agent-names) as soon as that round has advanced the task, and the pane of a planner or implementer the relay opened when its role ends or the task completes. Any other end leaves that session open to be read.

- **A planner or implementer the relay did not open is never closed.** Neither its name nor its pane says who started it, so a rerun counts one that a stopped run left open as yours: it goes on in it and leaves it open at the end. Close it yourself once the task is done. A session with an old `…-producer` name at the start of a run is the exception: only the relay gave that name.
- **A reviewer or an arbiter that a stopped run left open is closed** before the next one opens, when its pane has the relay's marks and its title is unchanged, or when it has an old `…-reviewer` or `…-arbiter` name. The session of another role's round is treated the same way before the next one of those opens. Each one is judged again right before it is closed. One with a current name in any other pane may be yours, so the run stops and names the pane. A session you start yourself under a reviewer's name, in a pane the relay marked, is closed too.
- **A pane that holds another session by now stays open.** If you left the relay's agent and started your own in its pane, the relay says so and leaves it.
- **A pane opened for a session is started in, tried again or closed only while it is empty** and has the title the relay gave it, or the one it had before when herdr refused the new title. If a session is in it by then, whatever its name, or somebody retitled it, the run stops and leaves the pane as it is.

## Agent state detection

The relay waits on herdr's reading of each agent's state. herdr reads some hosts, Cursor among them, from the bottom lines of their pane, so the relay guards against misreadings:

- Agent panes stay at least 60 columns wide, so a host's footer does not wrap over the lines herdr reads.
- Before every prompt the relay reads the pane itself and refuses to type into a host that has a choice open, already holds unsent text or, for Codex, shows another model. See [Reading the pane before typing into it](#reading-the-pane-before-typing-into-it).
- After herdr reports a stalled prompt, the relay waits up to 120 seconds for the agent to start, and every 5 seconds of that wait it re-reads the agent's input box: a prompt still sitting there unsent, collapsed into Cursor's `[Pasted text …]` placeholder or shown in full, gets the Enter the host dropped, up to three times. For Antigravity only a prompt shown in full gets it; a collapsed one stops the run. It never sends a prompt twice: only the missing Enter.
- A round counts as finished only when the agent stays idle for 10 seconds, so a brief idle reading while the host redraws does not end it. For Antigravity its screen also has to show that [no subagent or background task](docs/antigravity.md#when-a-round-is-finished) is running. A custom `statusLine` can hide the footer this needs, so use none with Antigravity in any role.
- The task file, not the multiplexer's status, decides whether a round advanced.

While Cursor waits on a background shell, it shows a `1 task` line under its input box that pushes its working hint out of the six lines herdr's Cursor manifest reads. `adapters/herdr/agent-detection/cursor.toml` is that manifest with wider regions; the plugin action installs it as a local override. A local override shadows herdr's remote manifest updates, so remove it (`~/.config/herdr/agent-detection/cursor.toml`) once herdr ships a Cursor manifest that handles the line.

## Reading the pane before typing into it

A host can put a choice over its input box. Codex does it when a session nears its usage limit: it offers to switch to another model, with switching as its first option. A prompt typed into that choice is swallowed — the text goes nowhere and the Enter that should submit it answers the choice — so the round is either lost or run on a model the bindings did not choose.

So the relay reads the pane before it types, and refuses it when the screen shows any of three things:

- a choice drawn over the input box: numbered options with a caret, a host hint for answering, or a question above them; Codex's usage-limit wording even when it is redrawn in another shape; and the questions Claude Code, Grok and Antigravity ask about trusting a folder, whose options have no numbers;
- a status line naming a model other than the one `AGENTS.md` binds for that round, compared so that a shortened display name still matches and a different variant — a `-mini`, a `-max` — does not. A session you started yourself is checked for dialogs but not for its model: it runs the model you chose, which no binding was asked about;
- an input box that already holds unsent text, which a prompt typed now would be appended to.

The same reading runs at two more points: before the Enter the relay presses for a prompt a host left unsent, which is the one keystroke that could answer a dialog by itself, and once the round is back, because a round typed into a choice can come back looking finished. Each refusal prints one `⏸` line, sends one notification, and stops with `✋`: nothing is typed, the task file is untouched, and the same command resumes once you have answered the pane. The exception is a refusal while the producer was to record a verdict: that verdict is already captured, so [the next run stops at it](#a-recorded-verdict-is-never-overwritten).

Detection is per host, in `src/core/host-screen.mjs`, keyed by the same `kind` as the host table. Codex's dialog and model line are read, and so are the trust questions of Claude Code, Grok and Antigravity, on top of the numbered-choice and input-box shapes every host shares. Cursor's entry holds only those shared shapes. A trust question counts only when its own last lines are the last thing on the screen, so an agent that quotes one above its input box is not mistaken for it. An unrecognised screen reports nothing rather than guessing, so a host the relay cannot read costs a missed dialog, never a stopped run on a pane that was fine. The two checks of Antigravity below are the exception. Nothing read off a screen is kept or printed raw: addresses, handles and identifier-shaped strings are redacted before a line is quoted, and quotes are capped, so no account identifier reaches a log or a notification.

`--no-pane-guard` turns the whole reading off for a run, including the one below. It is the escape hatch for a pane the relay misreads — a transcript that ends in a numbered list can look like a choice — and every refusal that could be a misreading names it. A run with it can type over a question. Two checks of Antigravity stay on: whether [a round is finished](docs/antigravity.md#when-a-round-is-finished), and [the check of a reviewer](docs/antigravity.md#what-the-relay-checks).

### Questions a host asks while it opens

A host can ask a question before its first prompt, and herdr can report the session idle while that question fills the screen. So after opening a session the relay watches it, about once a second, until no question has been seen for ten seconds. Every new session takes that long to get its prompt.

While a question is open, the relay types nothing and presses no key. It prints one `⏸` line, sends one notification that names the pane and the question, and waits with no time limit. Answer in that pane and the run goes on by itself; there is nothing to rerun. A second question after the first is waited for in the same way, with a notification of its own.

- If you decline and the session ends, the run stops with `✋`. Nothing was sent and no run lock stays behind.
- `C-c` in the relay pane stops the wait like any other.
- The wait covers every choice the relay recognises, and any session herdr itself reports as blocked or not ready.
- It covers sessions the relay opens. A session you started and the relay adopts is not waited for: a question open there stops the run before anything is typed.
- A question drawn later than those ten seconds is still refused before typing, but as a stop you have to rerun. One drawn in the instant between the last reading and the prompt cannot be seen.
- With `--no-pane-guard` the relay reads no screen while a session opens. It then waits only when herdr answers that the session is not ready.

## When the relay stops

Messages about an Antigravity session are in [Antigravity with the relay](docs/antigravity.md#when-the-relay-stops). If a prompt was refused for an Antigravity reviewer, never submit it by hand: clear it from the input box.

The relay stops whenever a human decision is needed and leaves every pane open, so you can read what happened. Running the same command again continues from the task file, unless a verdict was captured and not yet recorded, or a [run lock](#the-run-lock) says a round may still be out. Both stop the next run with a message that says what to do.

Each end has its own first character and exit code, so a watcher can tell them apart without reading the message: `■` and 0 for a completed task, `✋` and 2 for a run that stopped on something you have to decide, `⏹` and 130 for a run you stopped yourself.

`C-c` in the relay pane, or closing that pane, stops the relay and nothing else. It prints one `⏹` line that names the handoff still outstanding and the pane the dispatched agent is still working in, and exits 130. The agent is never signalled: its round keeps running and is often worth keeping, so let it finish before you touch its pane. The relay never writes the task artifact, so the same command resumes from the handoff that file still holds. With `spartan.opsRoot` set, a round that was out leaves the run lock in place, and the next run checks that agent before it sends anything. If the stop came after a verdict was captured and before the producer recorded it, the `⏹` line names the capture, and the next run stops there. A second `C-c` while that line is being printed ends the process at once.

### A recorded verdict is never overwritten

Before every read-only round, with or without `spartan.opsRoot`, the relay looks for a capture that already counts for that handoff. If there is one, the run stops, keeps it and names it. This happens when a run ended between the capture and the producer recording it. Two ways on:

- Have the producer record that verdict in the task file, then run the same command again.
- Rename the capture, for example to `HX-NNN-set-aside.txt`, and run the same command again. The round then runs afresh in the same place of the budget.

Captures that do not count (`.not-captured.txt` and `.blocked-on-host.txt`) are not replaced either: a later one takes a number, such as `….blocked-on-host.2.txt`.

| Message | What to do |
| --- | --- |
| `task completed` | Review the diff and commit it, with the task file. When the tasks are in another repository, commit and push the task file there. |
| `task is blocked` / `next role is human-operator` | Read the task file's blockers and next action, and decide. |
| `handoff identifiers disagree` / `roles disagree` / `not a Spartan handoff identifier` | The last round wrote an inconsistent envelope, or an identifier outside the protocol's `HX-NNN` format. Ask that host to regenerate the whole `## Next Handoff`. |
| `no SPARTAN-VERDICT line found` | Read the reviewer's pane. Rerun if it simply forgot the final line. |
| `it returned … collapsed pane, not the … round's response` | The read lost the response the reviewer did produce. It is still on that pane: read it there, then rerun the same command. The round did not count, so the phase has the same budget it had. |
| `returned BLOCKED` | The round did not review the work and did not count. The capture is the `.blocked-on-host.txt` file the message names. Clear the blocker, then continue the task. The phase still has the budget that round found. |
| `the read-only reviewer changed …` | The message names what changed: the working tree, the commit `HEAD` points to, the task file, or the task's captures. Check them, undo anything the reviewer wrote, then rerun. |
| `still the outstanding handoff` | The producer finished without advancing the task, or is still working. Read its pane; rerun once it settles. |
| `did not adopt` | The producer finished without recording the verdict. Read its pane and have it record the capture the message names, then rerun. |
| `already has a captured verdict` | See [A recorded verdict is never overwritten](#a-recorded-verdict-is-never-overwritten). |
| `spartan.opsRoot is …` / `has N values` / `is not set` / `is not directly under` | The operational root is not valid, or the task is not in its `spartan/tasks/`. The message says how to set it. See [Keep the tasks in another folder](#keep-the-tasks-in-another-folder). |
| `AGENTS.md says "Storage: …"` | `Storage` has a value that is not valid, or it and `spartan.opsRoot` disagree about where the tasks are. The message names the ways to settle it. See [Configure a project](docs/configure-a-project.md#spartanopsroot). |
| `is not supported while the tasks are kept outside the checkout` | Bind a supported host for that role, or keep the tasks in the checkout. |
| `the producer session … works in …` / `reports no working directory` | The session belongs to another checkout. Start the planner or implementer in this one, or name another with `--producer`. |
| `this task is locked by …` / `by a run that ended before the round was back` | See [The run lock](#the-run-lock). |
| `AGENTS.md says "Review cycles…"` | The line is not one whole number of 1 or more, or there is more than one. Correct it as the message says; `--max-cycles` does not replace a line that is not valid. See [Configure a project](docs/configure-a-project.md#review-cycles). |
| `review limit (N) reached` | The phase has used its reviews. Either they keep asking for changes and no arbiter is bound, or the limit was lowered to the number of reviews already captured or below it, which stops the run also with an arbiter bound. Read the findings and decide. The number comes from `Review cycles` in `AGENTS.md`, or from `--max-cycles`; without either it is 3. |
| `was not sent: … has a choice open` | The host drew a choice over its input box, so nothing was typed. Answer it in the pane the message names and rerun. If that pane holds no choice, the screen was misread: rerun with `--no-pane-guard`. |
| `was not sent: … names model` | The session is on a model other than the round's binding. Put it back on the bound model, or change the binding, and rerun. |
| `was not sent: … already holds unsent text` | Someone or something left text in that input box. Submit or clear it in the pane and rerun. |
| `prompt went to … and that pane now has a choice open` / `whose status line now names model` | The round was sent and the pane has since shown a choice or changed model, so whether it ran, and on what, is unknown. Read the pane, answer the choice, and check the task file before rerunning. |
| `still sitting unsent in the input box` | The round never started. Submit or clear the box and rerun. |
| `never started working on the prompt` | Read the agent's pane. A question may be open there, or the prompt may still be unsent: answer or submit it. Only if the pane is idle and shows neither, the invocation token may be wrong for that host: set `token` in `hosts.json`. |
| `ended while it was opening` | The session ended after a question it asked, for example because you declined to trust the folder. Nothing was sent. To go on, start that host there once, trust the folder, and rerun. |
| `could not tell whether … is still opening` | herdr stopped answering while a question was open. Nothing was sent. Read the pane and rerun. |
| `its file system has no hard links` | The operational root is on a disk such as ExFAT or FAT. Move that repository to a disk with hard links. See [The run lock](#the-run-lock). |
| `did not finish within N min` | Look at the pane. Raise `--producer-timeout-min` or `--review-timeout-min` if the round was just long. If the message names a capture or a run lock, the next run checks that first. |
| `no live … session can record the result of …` | No planner or implementer is live to record the review, and `AGENTS.md` has no row for that role to open one with. Add the row, or name a live session with `--producer <agent-name-or-pane-id>`. If the message names a capture, the next run stops at it first. |
| `--producer … names …, which did a round of another role` | That session was opened for one round of a verifier or a similar role and never becomes the planner or implementer. Name another session, or rerun without `--producer`. |
| `has no name and needs …` | The session `--producer` names would get the role's name, but another session has it, or that pane has changed. The message names the panes. Close one of the two, or name the other one. |
| `pane … is yours and holds the name …` | A pane titled `cockpit` or `relay`, or the relay's own, has the name a new session needs. Take the name off with the command in the message, or, for a planner or implementer, pass `--producer` to use that session. |
| `could not take the name … from the session in pane …` | A new session needs the name of one that was set aside, and herdr did not take it off. Nothing was opened. Rerun once herdr answers. |
| `could not open a pane for …` | herdr failed while the relay looked for a pane or split one. No session was started. Rerun once herdr answers. If the message names a capture, the next run stops at it first. |
| `could not start … as …` | The host did not start. The message gives herdr's reason, if herdr was asked. If it says that the pane was left as it is, look at that pane: a session or a title there may be yours. |
| `a live session named … is in pane …, which the relay did not open` | It has the name of a reviewer, an arbiter or another role's round, and may be yours. Close it, or take its name off with the command in the message, and rerun. |
| `has the name the new … session needs` / `an agent named … is still live` | Another session has that name. Follow the message: take the name off or close the session, and rerun. |
| `was not sent: … is no longer in pane …` | The session went right before its prompt. Nothing was typed; rerun. |
| `prompt went to …, and … is no longer in pane …` / `could not follow …` | The session went, or herdr lost it, after its prompt. Read the pane and the task file: the work may be half done. |
| `could not list the …` / `could not say whether …` | herdr does not answer. The message says whether anything was sent. Rerun once it does. |
| `stopped by SIGINT` / `stopped by SIGTERM` | You stopped the relay. The agent it names keeps working; let its round finish, then rerun the same command. If the line names a capture, have the producer record it first. |

## `hosts.json`

`hosts.json` is optional. Without it, the relay uses these defaults:

| Host | herdr kind | Invocation | Producer flags | Reviewer flags |
| --- | --- | --- | --- | --- |
| Claude Code | `claude` | `/spartan` | `--permission-mode acceptEdits` | `--permission-mode dontAsk`, only `Read`, `Grep`, `Glob` and read-only `git` allowed, editing and web tools disallowed |
| Codex | `codex` | `$spartan` | `--sandbox workspace-write --ask-for-approval on-request` | `--sandbox read-only --ask-for-approval never` |
| Cursor | `cursor` | `/spartan` | `--sandbox enabled` | `--mode plan --sandbox enabled` |
| Grok | `grok` | `/spartan` | none | `--sandbox read-only` |
| Antigravity | `agy` | `/spartan` | `--mode accept-edits --sandbox` and settings that allow reading the skill | `--no-server --mode plan --sandbox` and settings that deny writing files, MCP tools, web reading, the browser and downloads, and allow reading the skill |

Create `~/.config/spartan-relay/hosts.json` (all repositories) or `<repository>/.spartan-relay/hosts.json` (that repository only; it wins) to change launch flags or the invocation token. See `examples/hosts.example.json`. Each field you set replaces that host's default field, so a reviewer override must keep its read-only flags. A host of kind `agy` is the exception: its `reviewer` field is refused, and its `producer` flags may not hold a prompt, such as `-p` or `-i`. When the tasks are [in another folder](#keep-the-tasks-in-another-folder), it must also leave the reviewer able to read the operational root, which Grok's `--sandbox strict` does not; the relay does not check this. Model and effort belong in `AGENTS.md`. Credentials belong nowhere in these files.

## Guarantees and limits

- The relay never edits a task file, never decides a verdict, and stops at every ambiguity.
- The relay never commits, pushes, opens a pull request or merges. The cockpit does, within what your `AGENTS.md` or you allow.
- The relay never answers a host's dialog. A choice drawn over an input box is the human's to answer, not least because the one Codex draws near its usage limit decides which model the next round runs on, and a question about trusting a folder decides what may run on your machine.
- Reviewers are started with each CLI's own read-only flags, and the relay compares the working tree, the commit `HEAD` points to, the task file and the task's captures before and after the round; a change stops the run. The comparison does not prevent a write, and it does not see one elsewhere or in a file Git ignores. What a reviewer may read is not limited.
- An Antigravity reviewer also has to pass [its own check](#antigravity-as-a-reviewer). It can search the web without asking, and what it searches for can include text of your repository. If you cannot accept that, bind another host.
- A captured verdict is never overwritten, and a handoff that has one is not reviewed again until you say so.
- The verdict is read from the reviewer's terminal output (`SPARTAN-VERDICT: …` on the last line), not forced through a schema.
- Producer writes are not confined to a declared scope. Review the diff before you commit.
- There is no event log. The task file and the panes are the record; review output is kept under `.spartan-relay/<NNNN>/` in the operational root, one capture per read-only round, named after the handoff it consumed and the phase it belongs to.
- Those captures are also what bounds the review loop, which has three consequences worth knowing. A review you ran by hand, outside the relay, leaves no capture and is not counted. Deleting `.spartan-relay/`, or continuing the task on another machine, returns the phase to zero reviews with no warning, because the folder is normally local and git-ignored. And a capture counts for its round whatever it says: the relay reads the verdict line and never judges the findings, so the cycle is spent on the verdict, not on whether you find the findings good. What the relay does check is that there is a response at all — a read that brought back nothing but a verdict is refused and counts for nothing — and that a `BLOCKED` verdict is not a review of the work. Both are kept under names the budget ignores (`….not-captured.txt` and `….blocked-on-host.txt`); the counter never opens them. It weighs names and volume, never substance. Removing or renaming a capture is how you correct that record, and every stop at the limit names the folder. Rename a `.blocked-on-host.txt` capture to the ordinary capture name when that round should count.
- A refused capture is contained, not recovered. herdr reads a host that draws on the alternate screen out of the host's own history rather than the pane's scrollback, and that recovery is best-effort, so the response can be on the reviewer's screen and out of the relay's reach. The relay reads the pane twice and then stops; the round is run again, by a fresh reviewer, and that reviewer's work is spent a second time.
- A capture written before the phase was part of its name, `HX-NNN-review.txt`, is counted against the phase the task is in when the relay reads it, and the relay says which files it charged there. That keeps a task already in flight from restarting its budget at zero, at the cost of charging an earlier phase's captures to the current one. Rename such a file to `HX-NNN-<plan|implementation>-<review|arbitration>.txt` to place it exactly.

## Coming from the Bridge

The relay reads the same `## Agent hosts` table, including `arbiter.*` rows, so bindings need no change. In each repository:

1. Replace the `.spartan-bridge/` line in `.gitignore` with `.spartan-relay/`.
2. In `AGENTS.md`, replace the Bridge's automation-authority section with the relay authority you grant and a `## Spartan tasks` section (see [Set up a repository](#set-up-a-repository)), and delete `spartan-bridge/config.yaml`.
3. Run `spartan-relay doctor` from the repository.

On each machine, run `spartan-relay setup`, then remove the Bridge runtime and its `spbridge` skill if you installed them.

## Development

```sh
npm test
```

The tests cover the protocol logic, pane placement, and whole runs in temporary repositories against a stand-in for herdr. None needs a multiplexer. Run `--dry-run` against a real task before a change that touches the adapter.

## License

MIT
