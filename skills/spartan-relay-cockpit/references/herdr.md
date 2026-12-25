# herdr reference for the cockpit

The commands below are herdr CLI calls the cockpit runs through its shell. Every call prints JSON; read `result`.

Every herdr `--timeout` is in milliseconds.

## Layout

One workspace per repository, with two panes the human keeps:

- `cockpit`: this session. The relay leaves the pane of that title alone, so check it, and give it that title whenever it is not `cockpit`, also when it has another one:

  ```sh
  herdr pane list | jq -r --arg p "$HERDR_PANE_ID" '.result.panes[] | select(.pane_id == $p) | .label'
  herdr pane rename "$HERDR_PANE_ID" cockpit
  ```

  Then name this session, so that `herdr agent list` shows `cockpit` and not only the host. Agent names are unique on the machine, so when another live session has that one, the repository's folder name goes with it, cut to the 32 characters herdr accepts:

  ```sh
  N=cockpit
  if herdr agent list | jq -e --arg p "$HERDR_PANE_ID" '.result.agents[] | select(.name == "cockpit" and .pane_id != $p)' >/dev/null; then
    N=$(basename "$(git rev-parse --show-toplevel)" | tr '[:upper:]' '[:lower:]' | LC_ALL=C tr -c 'a-z0-9\n' '-' | sed 's/^/cockpit-/' | cut -c1-32)
  fi
  herdr agent rename "$HERDR_PANE_ID" "$N"
  ```

  It replaces whatever name the session had, and goes when the session ends. If herdr answers `agent_name_taken`, another cockpit has that name too: keep the name you have. The relay looks for neither name.

- `relay`: a plain shell where `spartan-relay` runs. The human also runs credential commands there.

`spartan-relay workspace`, run from the repository, focuses this workspace or recreates it with both panes; nothing about the workspace is stored in the repository. The relay opens agent panes in the same tab, at least 60 columns wide, and never splits panes titled `cockpit` or `relay` while another pane fits. It titles each one with the role, the host and the model, such as `reviewer implementation (claude sonnet)`, and marks it with two pane tokens, `spartan-relay-host` and `spartan-relay-title`, which `herdr pane list` shows. It uses a pane again when the host is the same, the title is still the one in the mark, the agent has gone and the shell is back at its prompt, so rounds do not add panes. Leave those panes alone: closing one only makes the next round split a new one, and a new title takes it out of use.

## Starting the planner

The workspace keeps one planner pane of yours across every task. Reuse it; split a new pane only when the workspace has none. Its title has the form the relay uses, the role and then the host and a short model name, such as `planner (claude opus)`; give it the title of the session you are about to start, also when you reuse it. A pane with a `spartan-relay-host` token is the relay's, whatever its title says: never take it for yours. The relay takes no pane without its tokens.

```sh
P=$(herdr pane list | jq -r --arg w "$HERDR_WORKSPACE_ID" \
  '.result.panes[] | select(.workspace_id == $w and ((.label // "") | . == "planner" or startswith("planner ("))
    and (.tokens["spartan-relay-host"]? // "") == "") | .pane_id' | head -1)
if [ -z "$P" ]; then
  P=$(herdr pane split <relay-pane> --direction right --ratio 0.6 --cwd <repo> --no-focus | jq -r .result.pane.pane_id)
fi
herdr pane rename "$P" "planner (claude opus)"   # the host and the model you start below
A=$(cd <repo> && spartan-relay agent-name NNNN planner)
herdr agent start "$A" --kind claude --pane "$P" --timeout 60000 -- --model <model> --effort <effort>
herdr agent read "$A" --source recent --lines 40; sleep 10; herdr agent read "$A" --source recent --lines 40
```

Read both screens before you prompt. herdr can report `idle` while the host asks a question, and a prompt typed over it is lost or answers it. Claude Code asks `Trust this folder?`, and with `--add-dir` also `Adding a new directory:`; Grok asks `Do you trust the contents of this directory?`, and Antigravity `Do you trust the contents of this project?`. `agent_not_ready` from `herdr agent start` usually means the same. If a question is open, send nothing to that pane, name the pane and the question to the human, and read the screen twice again once they have answered. When neither screen shows one:

```sh
herdr agent prompt "$A" "/spartan Act as planner. Create spartan/tasks/NNNN-slug.md ..."
```

When `spartan-relay ops-root` prints a folder other than the checkout, the planner still starts in the checkout, but it needs access to that folder and has to be told about it. Only Claude Code and Antigravity can be the producer then:

```sh
OPS=$(cd <repo> && spartan-relay ops-root)
herdr agent start "$A" --kind claude --pane "$P" --timeout 60000 -- --add-dir "$OPS" --model <model> --effort <effort>
# read the screen twice, as above, before the prompt
herdr agent prompt "$A" "/spartan Act as planner. Create spartan/tasks/NNNN-slug.md ...

Paths under \`spartan/\` and \`.spartan-relay/\` are relative to the operational root: \`$OPS\`."
```

An Antigravity planner starts the same way, with `--kind agy` and its own arguments: `--mode accept-edits --sandbox`, the settings that let it read its skill without asking and keep its list of running tasks in view, `--add-dir` only when the operational root is another folder, and `--model` and `--effort`, where `max` is written `xhigh`. The relay does not check the model of a session you start: with a model or an effort it does not have, agy shows a warning and opens on another model, so read the model in its footer before you go on. The relay checks the model and the effort only for a session that it starts itself, not for one it continues with, so a planner on the wrong model has to be closed. Its pane is titled `planner (agy gemini-neon)` for `gemini-4-neon`. `SKILL` is the real folder of the copy it loads, which `spartan-relay doctor` names in its `skill spartan … (Antigravity)` row:

```sh
SKILL=$(cd <skill-folder>/spartan && pwd -P)
herdr agent start "$A" --kind agy --pane "$P" --timeout 60000 -- --mode accept-edits --sandbox \
  --settings "{\"toolPermission\":\"proceed-in-sandbox\",\"showFeedbackSurvey\":false,\"hideActiveItems\":false,\"permissions\":{\"allow\":[\"read_file($SKILL)\"]}}" \
  --add-dir "$OPS" --model <model> --effort <effort>
```

The relay refuses to adopt a session that works in another checkout, and it cannot see whether a session has the flag: one without it stops at its own permission prompt when it first touches the task.

Take the name from `spartan-relay agent-name NNNN planner`, run in the repository, and never build it yourself. It prints one line, such as `sp-9kq2-0008-planner`: the prefix, a short hash of the repository, the task number, and the role. The relay adopts a session of exactly that name as the task's planner, and one that `spartan-relay agent-name NNNN implementer` prints as its implementer. It adopts no session without such a name, unless `--producer` names it. The hash is in the name because herdr's agent-name registry is global to the machine while Spartan task numbers restart at 0001 in every repository, so two checkouts at the same task number would otherwise compete for one set of names. The command resolves the repository the way a run does, so its answer is the name the run looks for; a name assembled by hand is not.

A session that still has a name from an earlier version, `sp-<repository>-NNNN-owner` or `sp-NNNN-owner`, is adopted as well. The second form says nothing about which repository it belongs to and `herdr agent list` covers the whole machine, so before adopting under it the relay checks that the session's own working directory is inside the repository; a session that reports none is not adopted under it. Starting the planner with the name the command prints avoids the question. `agent-name` refuses the old words `owner`, `producer`, `reviewer` and `arbiter`, and says which roles replace them.

`herdr agent start` refuses a pane that is not at its interactive shell prompt, so a reused pane needs the previous task's agent ended first:

```sh
herdr pane send-text <planner-pane> "/exit"
herdr pane send-keys <planner-pane> Enter
```

`send-keys` takes key names only and rejects literal text with `unsupported key /exit`, so the slash command goes through `send-text` and only the Enter through `send-keys`.

Clearing the previous agent's context is not enough. The relay adopts a planner by session name, so the pane must carry a session named for the new task, not an emptied session named for the old one. A reused pane still satisfies the fresh-execution-context rule: the session is new, only the pane is not.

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

Antigravity is at its prompt, and `idle` or `done` for herdr, while a subagent or a background task of its own goes on. It then lists them between its input box and its footer, one line each that starts with `●`. That round is not finished: read the pane, and wait until the list is gone. The relay does the same before it counts a round, and says that it waits.

Antigravity's questions end in a row of keys. `tab Amend` or `f full diff` is a permission, `enter Select · esc Skip` a question of the agent's own, and `enter Confirm` the trust question. Never answer one for the human. A permission has several "always allow" choices. The one that says `Persist to settings.json` saves a rule for every later session on the machine, and the relay then refuses Antigravity as a reviewer until the rule is removed with `/permissions` in agy. When a run stops for that, tell the human the scope and the kind of rule the message names. For a reviewer the safe answer is No, also to a workflow, whose script would run outside the sandbox; say so when you name such a question to the human.

The relay opens an Antigravity reviewer or arbiter only when nothing on the machine or in the repositories could make it writable, as far as agy's files and lists say. It also refuses one for any of these. Each message says what to do, so pass it on, and change nothing yourself: these are the human's settings.

| The message names | What it means |
| --- | --- |
| `mcp_config.json` or `mcp.json` | An MCP server is configured for Antigravity. Whoever wants to keep it binds another host as reviewer. |
| `hooks.json`, `agents`, `agents.json`, `plugins.json` or `.gemini/config.json` | It is there, even if empty or switched off. |
| `auth.json` or `remote_auth.json` of a plugin | The plugin brings its own sign-in, which its commands could use during a review, by Antigravity's documentation. Its changelog names the second file with the first. What either does in a session was not tried. Whoever wants to keep the plugin binds another host as reviewer. |
| `statusLine` or `title` | Agy runs their command by itself. |
| `config.json` or a project | It holds something the relay does not know, such as a setting of the Antigravity app. |
| A version, a system, or another file | Only agy 1.6.4 on macOS was examined. After an update, the reviewer needs another host until a release of the relay knows the new version. |
| The mode `plan` | The footer does not show it: the pane is too narrow, another agy session waits for an answer, or the mode was changed. |

None of this stops Antigravity as planner or implementer, but a custom `statusLine` can hide the footer the relay reads, so it should not be used there either. When a reviewer is refused, the human can bind another host as reviewer in `AGENTS.md` and keep Antigravity as producer.

Before it starts any Antigravity session, the relay also asks `agy` whether it accepts the arguments. `agy could not validate the launch arguments` means that no session was started, and the relay does not know why: compare the row in `AGENTS.md` with `agy models` first, where `max` stands for `xhigh`. `agy did not answer in time` often means that it is signed out, and a sign-in page may be open in the browser. Signing in belongs to the human.

Cursor shows a `1 task` line while it waits on a background shell, which pushes its working hint out of herdr's detection region. Install the fix once per machine with the plugin action *Spartan: install Cursor detection fix*.

## Closing a task

The relay closes each reviewer when its round is captured, the session of a writable round of another role, such as a verifier's, when that round has advanced the task, and the planner or implementer it opened when that role ends or the task completes. It leaves its own open on any other end, and never closes a session you started. A rerun cannot tell a planner or implementer that an earlier run opened from one of yours: it goes on in that session and leaves it open, also when the task completes. So after a task that a stop interrupted, check with `herdr pane list` and `herdr agent list`, and close what is left (`herdr pane close <pane>`), keeping `cockpit`, `relay`, and your own planner pane, which the next task reuses.

When the host denies `herdr pane close`, report it and reuse panes rather than letting one accumulate per task. An allow rule for that command belongs in the cockpit's own permission settings, not in a repository's task.
