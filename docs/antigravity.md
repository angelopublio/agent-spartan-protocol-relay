# Antigravity with the relay

Antigravity CLI (`agy`) can be planner, implementer, reviewer or arbiter. This page has what is different for it; the [README](../README.md) has everything else. If your run has stopped, go to [When the relay stops](#when-the-relay-stops).

## Antigravity as a reviewer

As planner or implementer, Antigravity only has to do without a custom `statusLine`; see [When a round is finished](#when-a-round-is-finished). Bind another host as reviewer and arbiter when one of these is true:

- You use MCP servers with Antigravity: for all projects, in a repository, or through a plugin. A remote server and one that is switched off count too.
- You use hooks, custom agents, a `statusLine` or a `title` with it.
- You use a plugin with its own sign-in, an `auth.json` or a `remote_auth.json`. Its commands might reach that service during a review; this was not tested, so the relay refuses it.
- You want to keep an "always allow" for anything but reading files, or you use settings or projects of the Antigravity app that the relay does not know.
- You do not have agy 1.6.4 on macOS, the only version and system examined for reviews.

The reason is that Antigravity combines a session with what is saved on your machine. A saved "always allow" lets a reviewer's command out of the sandbox, and Antigravity starts MCP servers, hooks and a status line by itself, before the reviewer does anything. No argument of a session switches these off.

### What the relay checks

An Antigravity reviewer runs in `plan` mode, inside agy's sandbox, with rules that deny writing files, MCP tools, reading web pages, the browser and downloads. The relay checks that nothing saved on your machine weakens that.

The relay looks at agy's own files and lists. It goes on only when nothing of this is there and the reviewer's deny rules are in force. This sends no prompt to a model and takes some seconds each time.

| When | If the check fails |
| --- | --- |
| Before the session is opened | No session is opened. |
| Before each submission: the prompt, a second try, and an Enter the host dropped | Nothing is submitted, and the pane stays open. |
| When the round is back | Nothing is captured, the round does not count, and the pane stays open. A permission saved during the round may have applied to it, so its result is not used. |

At the last two points the session's footer also has to name the mode `plan`. No option turns the check off.

- **What a message says.** It names the kind of a permission rule and its scope, or a file and where it is, and what to do. It never shows the rule itself, a value, an unknown key or the name of a plugin. The relay changes nothing in your Antigravity configuration.
- **MCP files can hold tokens, so the relay avoids opening them.** It looks at the size first, and does not open one that is large enough to name a server.
- **The same agy.** The relay asks the shell of every new Antigravity pane, a planner's or an implementer's too, for its home folder, its working folder and the `agy` it runs, and stops unless they are the relay's own. An alias, a function, fish, and a wrapper that chooses another configuration in any other way are not supported.

### While it reviews

- **Answer No when it asks to run a command outside the sandbox, or a workflow.** A yes lets that command write. An "always allow" can also save a rule, and the round is then refused.
- **It can search the web without asking.** What it searches for can include text of your repository. If you cannot accept that, bind another host.

### Limits of the check

- Something saved and removed between two checks, and what an organization sets for you. [SECURITY.md](../SECURITY.md) has the complete list.
- The check compares what is saved with states that were examined, in files whose form Antigravity does not document. So it lowers the risk and does not guarantee a read-only session. Antigravity's sandbox leaves `/tmp` writable, and a command that you let out of the sandbox can write anywhere you can.

## Skill and trust

`spartan-relay doctor` and `setup` look at the [skill](../README.md#install) of each host. For Antigravity, which reads several folders, `doctor` checks the one copy that would be loaded.

Its row about [trust](../README.md#trust-the-folders-beforehand) also says `Could not check` when only a folder above the checkout is trusted, because a repository below a trusted one was seen to ask again.

## Model and effort

Antigravity opens on another model when it is started with a model or an effort it does not have. So before the relay opens a new session, it asks `agy` whether it accepts the arguments, and opens none when it does not. For a reviewer this is part of [its check](#what-the-relay-checks). It sends no prompt to a model, and no option turns it off.

The relay does not check the model of a live session that it adopts, and it does not notice a model that changes later. Close a session that is on the wrong model before you start a run.

## When a round is finished

Antigravity is at its prompt while its own subagents and background tasks still run, so the relay also reads the list of them below the input box. The round is finished when two readings in a row, 10 seconds apart, show none. While one is listed, or the screen cannot be read, the relay says so once and waits. A [run lock](../README.md#the-run-lock) is judged the same way: an agent with something listed counts as working, and one whose screen cannot be read as unknown.

A custom `statusLine` can replace the footer the relay recognises an idle session by, so do not use one with the relay, in any role.

`--producer-timeout-min` and `--review-timeout-min` limit one whole Antigravity round: the time it works, from the prompt to the last reading. Time in which a question waits for you does not count. For the other hosts each wait has that limit of its own.

## Reading its pane

The relay names a question of Antigravity by a fixed text instead of quoting it. It presses a dropped Enter only when the input box shows the whole prompt; one that Antigravity collapsed stops the run instead.

Two checks stay on with [`--no-pane-guard`](../README.md#reading-the-pane-before-typing-into-it): whether [a round is finished](#when-a-round-is-finished), and [the check of a reviewer](#what-the-relay-checks).

## Launch flags

The [defaults](../README.md#hostsjson) are in the README. A `reviewer` field is refused for a host of kind `agy`, because the check of a reviewer knows only the relay's own list. A `producer` list may not hold a prompt, such as `-p` or `-i`. `--dry-run` prints the complete arguments.

## When the relay stops

Find the message below, settle it, and run the same command again. Messages that are not here are in the [README](../README.md#when-the-relay-stops).

- **You can keep your Antigravity configuration.** When a reviewer is refused, bind another host for that role in `AGENTS.md`.
- **Do not submit a refused prompt by hand.** Clear it from the input box.
- **When a review was refused after it ran,** look at its pane and at `git status` before you rerun. The relay refused the result, but it does not undo changes.

| Message | What to do |
| --- | --- |
| `agy has a permission rule that allows …` | Bind another host to keep the rule. Otherwise remove it with `/permissions` in agy, or in the project's settings in the Antigravity app. |
| `an MCP server may be configured there` | Bind another host to keep your MCP servers. Otherwise empty the `mcp_config.json` or `mcp.json` the message names; switching the server off is not enough. |
| ``there is `hooks.json` …``, or `agents`, `agents.json`, `plugins.json`, `.gemini/config.json`, or `auth.json` or `remote_auth.json` of a plugin | Bind another host to keep it. Otherwise remove the file, or the plugin. |
| ``agy lists hooks of its own``, or agents | The same. |
| ``runs a command by itself, also while a review runs`` | Take `statusLine` or `title` out of `~/.gemini/antigravity-cli/settings.json`, or bind another host. |
| `holds something else than …` | A setting or a project of the Antigravity app, or a key the relay does not know. Bind another host to keep it, or look in the file or folder the message names for a key that is not in its list. |
| `is not one the relay has examined` | Bind another host, or update the relay once a release knows your agy. |
| `could not be read in a form the relay knows` | Start agy once in the checkout and settle what it asks. |
| ``does not say that it is in the mode `plan` `` | Make the pane wider, and answer what waits in other agy sessions. If the session was switched to another mode, close it. |
| `changed while the relay looked at them` / `agy is another file than …` / `could not be looked at in time` | Another agy session saved something, agy was updated, or looking at the files took too long. Only rerun. |
| `agy could not validate the launch arguments …` | Compare the row in `AGENTS.md` with `agy models`, where `max` stands for `xhigh`, and look at your `producer` flags in `hosts.json`. If both are right, start agy once in the checkout to see the error. |
| `agy did not answer in time` | Agy may be signed out, and then each try can open its sign-in page in your browser. Start agy once and sign in. |
| `agy could not be started` | Look at its installation. |
| `agy did not list its permission rules …`, or its hooks or agents | Start agy once in the checkout and settle what it asks. |
| `the shell of the new pane …` | The pane would run another `agy`, or with another configuration, than the relay looks at. Settle that in your shell's start files. |
| `is still unsent in the input box … and it must not be sent` | The check refused the session while the prompt sat in the box. Clear the box, and settle what the message names. |
| `Antigravity has no spartan skill` / `the spartan skill is in both …` | Install the skill, or keep one of the two copies. |
| `may not set "reviewer"` / `may not have a prompt in "producer"` | Remove that field or argument from the `hosts.json` the message names. |

In `did not finish within N min`, the message for Antigravity also says whether something was still running in the background.

## Limits

- An Antigravity producer cannot run `git add` or commit, because `.git` is read-only in its sandbox, and a test that reads files in your home folder can fail there.
- Tested with agy 1.6.3 and 1.6.4 and herdr 0.9.3 on macOS. A reviewer needs 1.6.4.
- Not tested: Antigravity as a producer on Linux, where its sandbox may not be available; the screen at its usage limit; and whether an open session uses a rule that another session saves. The relay does not depend on the last one.
