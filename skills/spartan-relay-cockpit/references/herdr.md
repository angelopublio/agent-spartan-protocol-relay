# herdr reference for the cockpit

The commands below are herdr CLI calls the cockpit runs through its shell. Every call prints JSON; read `result`.

Every herdr `--timeout` is in milliseconds.

## Layout

One workspace per repository, with two panes the human keeps:

- `cockpit`: this session.
- `relay`: a plain shell where `spartan-relay` runs. The human also runs credential commands there.

`spartan-relay workspace`, run from the repository, focuses this workspace or recreates it with both panes; nothing about the workspace is stored in the repository. The relay opens agent panes in the same tab, at least 60 columns wide, and never splits panes labelled `cockpit` or `relay` while another pane fits. It labels each one `sp-<host>` and reuses a pane of that label whose agent has gone and whose shell is back at its prompt, so rounds do not add panes. Leave those panes alone: closing one only makes the next round split a new one.

## Starting the planner

The workspace keeps one `planner` pane across every task. Reuse it; split a new pane only when the workspace has none.

```sh
P=$(herdr pane list | jq -r --arg w "$HERDR_WORKSPACE_ID" \
  '.result.panes[] | select(.workspace_id == $w and .label == "planner") | .pane_id' | head -1)
if [ -z "$P" ]; then
  P=$(herdr pane split <relay-pane> --direction right --ratio 0.6 --cwd <repo> --no-focus | jq -r .result.pane.pane_id)
  herdr pane rename "$P" planner
fi
A=$(cd <repo> && spartan-relay agent-name NNNN owner)
herdr agent start "$A" --kind claude --pane "$P" --timeout 60000 -- --model <model> --effort <effort>
herdr agent read "$A" --source recent --lines 40; sleep 10; herdr agent read "$A" --source recent --lines 40
```

Read both screens before you prompt. herdr can report `idle` while the host asks a question, and a prompt typed over it is lost or answers it. Claude Code asks `Trust this folder?`, and with `--add-dir` also `Adding a new directory:`; Grok asks `Do you trust the contents of this directory?`. `agent_not_ready` from `herdr agent start` usually means the same. If a question is open, send nothing to that pane, name the pane and the question to the human, and read the screen twice again once they have answered. When neither screen shows one:

```sh
herdr agent prompt "$A" "/spartan Act as planner. Create spartan/tasks/NNNN-slug.md ..."
```

When `spartan-relay ops-root` prints a folder other than the checkout, the planner still starts in the checkout, but it needs access to that folder and has to be told about it. Only Claude Code can be the producer then:

```sh
OPS=$(cd <repo> && spartan-relay ops-root)
herdr agent start "$A" --kind claude --pane "$P" --timeout 60000 -- --add-dir "$OPS" --model <model> --effort <effort>
# read the screen twice, as above, before the prompt
herdr agent prompt "$A" "/spartan Act as planner. Create spartan/tasks/NNNN-slug.md ...

Paths under \`spartan/\` and \`.spartan-relay/\` are relative to the operational root: \`$OPS\`."
```

The relay refuses to adopt a session that works in another checkout, and it cannot see whether a session has the flag: one without it stops at its own permission prompt when it first touches the task.

Take the name from `spartan-relay agent-name NNNN owner`, run in the repository, and never build it yourself. It prints one line, such as `sp-9kq2-0008-owner`: the prefix, a short hash of the repository, the task number, and the role. The relay adopts a session of exactly that name as the task's producer. The hash is in the name because herdr's agent-name registry is global to the machine while Spartan task numbers restart at 0001 in every repository, so two checkouts at the same task number would otherwise compete for one set of names. The command resolves the repository the way a run does, so its answer is the name the run looks for; a name assembled by hand is not.

A session still carrying the older `sp-NNNN-owner` name is adopted as well, but only when its pane is working inside the repository. That name says nothing about which repository it belongs to and `herdr agent list` covers the whole machine, so before adopting under it the relay checks the session's own working directory; a session that reports none is not adopted under it. Starting the planner with the name the command prints avoids the question.

`herdr agent start` refuses a pane that is not at its interactive shell prompt, so a reused pane needs the previous task's agent ended first:

```sh
herdr pane send-text <planner-pane> "/exit"
herdr pane send-keys <planner-pane> Enter
```

`send-keys` takes key names only and rejects literal text with `unsupported key /exit`, so the slash command goes through `send-text` and only the Enter through `send-keys`.

Clearing the previous agent's context is not enough. The relay adopts a producer by session name, so the pane must carry a session named for the new task, not an emptied session named for the old one. A reused pane still satisfies the fresh-execution-context rule: the session is new, only the pane is not.

## Running and watching the relay

```sh
herdr pane run <relay-pane> "cd <repo> && { spartan-relay spartan/tasks/NNNN-slug.md } always { echo RELAYNNNN-<run>-EXIT-\$? }"
herdr pane wait-output <relay-pane> --regex '(RELAYNNNN-<run>-EXIT-[0-9]+|⏸|⏹)' --source recent-unwrapped --lines 300 --timeout 3600000
herdr pane read <relay-pane> --source recent-unwrapped --lines 300
```

The sentinel is in a zsh `always` block, not after a `;`, because the relay has to be stoppable. An interactive zsh that takes SIGINT abandons the rest of a `;` list, so `spartan-relay …; echo …` prints no sentinel after a `C-c` and a wait on that sentinel alone never ends. An `always` block runs anyway: `{ sleep 30 } always { echo "ALWAYS-EXIT-$?" }` prints `^CALWAYS-EXIT-130`. Verify this in an interactive pane only; a non-interactive zsh handles SIGINT differently, so a script proves nothing about it either way.

When the operational root is not the checkout, keep `cd <repo>` and give the task's absolute path, `<ops-root>/spartan/tasks/NNNN-slug.md`.

`⏸` means that an agent waits for the human. When it names a session that `asks` something or `waits for your answer` while it opens, tell the human the pane and the question. The relay continues on its own after the answer, so do not rerun it. That `⏸` stays in the scrollback and would match at once, so make the next wait look for `has no question open any more`, the sentinel or `⏹` instead.

Use a fresh sentinel each run: an old one stays in the scrollback and would match at once. Run the wait in the background so the cockpit stays responsive.

Give the wait a `--timeout` rather than letting it block forever, and treat a timeout as "read the pane and wait again", never as the run having failed: one wait covers many rounds, so a task can outlast any timeout you pick. An hour is long enough that a timeout means something is wrong, and short enough that the cockpit does not hang on an end that prints nothing at all — the process killed outright, or the pane losing the sentinel. Both ordinary ends do print: the relay bounds every round, and it announces its own stop (`⏹`, exit 130).

Stop a running relay with `herdr pane send-keys <relay-pane> C-c`. The relay prints one `⏹` line naming the handoff still outstanding and the pane the dispatched agent is still working in, and exits 130. That agent is not signalled and keeps working: let its round finish before you do anything with its pane. Settle the review limit again before you rerun: the command may need another `--max-cycles` or none. The rerun resumes from the task file, unless the `⏹` line names a captured verdict or a run lock; then it checks that first and may stop there.

## Agent state

```sh
herdr agent list
herdr agent get <name>        # agent_status: working, idle, done, blocked
herdr agent explain <name>    # which detection rule matched, and why
herdr agent wait <name> --until done --until idle --until blocked --timeout <milliseconds>
```

herdr reads some hosts, Cursor among them, from the bottom lines of their pane, so a status can flicker. Before acting on `idle` or `done`, check it again after about 15 seconds, and trust the task file over the status.

Cursor shows a `1 task` line while it waits on a background shell, which pushes its working hint out of herdr's detection region. Install the fix once per machine with the plugin action *Spartan: install Cursor detection fix*.

## Closing a task

The relay closes each reviewer when its round is captured, and the producer's pane when the task completes; it leaves the producer open on any other end, and never closes a session you started. So a completed task usually leaves nothing to tidy: check with `herdr pane list` and close what a stopped run left behind (`herdr pane close <pane>`), keeping `cockpit`, `relay`, and the `planner` pane the next task reuses.

When the host denies `herdr pane close`, report it and reuse panes rather than letting one accumulate per task. An allow rule for that command belongs in the cockpit's own permission settings, not in a repository's task.
