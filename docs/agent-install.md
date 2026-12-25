# Installing agent-spartan-protocol-relay (for coding agents)

You are a coding agent asked to install Agent Spartan Protocol Relay for your user. Follow these steps in order. Ask your user before any step that installs software, and stop to ask if anything here does not match what you find.

## 1. Check the prerequisites

Run these and report what you find:

```sh
node --version        # 20 or newer
git --version
herdr --version       # 0.9.0 or newer
command -v claude codex cursor-agent grok agy
```

If Node.js, Git or herdr is missing or too old, stop and tell your user what to install: Node.js from https://nodejs.org or their version manager, herdr from https://herdr.dev. At least one agent CLI must be present. Never sign in to an agent CLI for the user and never read credential files.

## 2. Run setup

```sh
npx github:angelopublio/agent-spartan-protocol-relay setup
```

`setup` asks before each step. Relay each question to your user and answer only with their consent. If you cannot answer prompts interactively, show your user the plan below and, once they approve, run `setup --yes`.

What setup installs when it is missing, and never replaces when present:

1. the `spartan-relay` command, with `npm install -g`;
2. the `spartan` skill of the Agent Spartan Protocol, for the agents found;
3. the `spartan-relay` herdr plugin (herdr previews what it installs);
4. the `spartan-relay-cockpit` skill;
5. the Cursor detection fix, a local herdr manifest, only when Cursor is present.

## 3. Verify

```sh
spartan-relay doctor
```

Report every line marked `✖` with its suggested fix. A skill line fails when `SKILL.md` is missing, when a file it references beside itself is missing, or when the same skill is installed more than once under that host's skill folder. For Antigravity, which reads several folders, the line is about the one copy it would load, and it also fails when two folders of equal standing have the skill. Run `doctor` from inside a repository to also check that repository's `AGENTS.md` bindings and `.gitignore`, and whether each bound host trusts its folders. Trusting a folder is your user's decision, so report the command such a row gives and do not run it. Rows about task files that start with `•` are information, not something to fix: mention them, and commit nothing.

## 4. Prepare a repository, if your user asks

Read [Configure a project](configure-a-project.md) and follow "Set up a repository" in the README. Ask your user first, and choose none of these for them:

1. **Where do the tasks go?** In this repository (`Storage: repository`), or in another one, usually private (`Storage: external`). For another one, ask for the folder that will hold this project's `spartan/`, and set it with `git config --local spartan.opsRoot <absolute path>`. Never write that folder in `AGENTS.md`.
2. **Which host, model and effort does each role use**, and which alias goes in `Client context`? The alias is visible to anyone who can read the repository.
3. **How many reviews may each phase take?** Propose 3, which is also the limit without the line. Write their number as `Review cycles: <number>` in `## Spartan tasks`, and nowhere else.
4. **What may the cockpit do?** Propose `ask` for every action. Say that `always` exists, and what it means, but never choose it for them.

Then add `.spartan-relay/` to `.gitignore`, add `## Agent hosts` and `## Spartan tasks` to `AGENTS.md` with their answers, state the relay's authority in their words, without the number of reviews, and run `spartan-relay doctor` in the repository. Show them the changes and commit only if they ask you to.

## 5. Tell your user how to start

Explain the README's "Run a task" section: a herdr workspace per repository with a `cockpit` pane and a `relay` pane, a planner round that writes the first handoff, then `spartan-relay <task>` in the `relay` pane, or the cockpit skill to conduct it.
